// A minimal Chrome DevTools Protocol client over the global WebSocket (Node 22.4+).

import { parseJson, rec } from '../shared/decode.ts';
import { answerInTime, untilAborted } from '../core/scope.ts';
import { errorMessage, isRecord } from '../shared/utils.ts';
import { createLogger } from './logger.ts';
import { decodeRpcMessage } from './protocol.ts';

const log = createLogger('cdp');

export interface DevtoolsPage {
    id: string;
    type: string;
    url: string;
    title: string;
    webSocketDebuggerUrl: string;
    devtoolsFrontendUrl?: string;
    /** Android WebView: JSON with `attached` (on screen), `visible`, size and position. */
    description?: string;
}

export type PagePredicate = (page: DevtoolsPage) => boolean;

/** Whether an Android WebView page is the one on screen (`"attached": true` in its description). */
export const isPageOnScreen = (page: Pick<DevtoolsPage, 'description'>): boolean => {
    const info = rec(parseJson(page.description ?? ''));

    return info?.attached === true;
};

/**
 * The page to work with among those matching `predicate`: the one on screen first. An app keeps
 * WebViews of screens below the current one alive (and debuggable), all on the same URL.
 */
export const pickPage = (
    pages: readonly DevtoolsPage[] | null | undefined,
    predicate: PagePredicate,
): DevtoolsPage | undefined => {
    const matching = (pages ?? []).filter(predicate);

    return matching.find(isPageOnScreen) ?? matching[0];
};

const isDevtoolsPage = (value: unknown): value is DevtoolsPage =>
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.type === 'string' &&
    typeof value.url === 'string' &&
    typeof value.webSocketDebuggerUrl === 'string';

/** A half-open forward (socket accepted, nothing answers) must not stall polling loops forever. */
const HTTP_TIMEOUT_MS = 5000;

/** Pages on the DevTools port; null when the port does not answer (no forward, or a stale socket). */
export const listPages = async (port: string | number): Promise<DevtoolsPage[] | null> => {
    try {
        const response = await fetch(`http://localhost:${port}/json/list`, {
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });

        if (!response.ok) return null;

        const data = parseJson(await response.text());

        return Array.isArray(data) ? data.filter(isDevtoolsPage) : null;
    } catch {
        return null;
    }
};

/** `/json/version`: browser, User-Agent, WebKit-Version. Empty object when unavailable. */
export const getVersion = async (port: string | number): Promise<Record<string, unknown>> => {
    try {
        const response = await fetch(`http://localhost:${port}/json/version`, {
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
        return rec(parseJson(await response.text())) ?? {};
    } catch {
        return {};
    }
};

/** `once` for any `on`: resolves with the first event's params, then unsubscribes. */
export const onceVia =
    (on: Cdp['on']): Cdp['once'] =>
    (method) =>
        new Promise((resolve) => {
            const off = on(method, (params) => {
                off();
                resolve(params);
            });
        });

export interface Cdp {
    /**
     * Resolves with the command result, rejects with the protocol error. The result is `unknown`:
     * decode the fields you read (see `sendDecoded` and the decoders in `protocol.ts`).
     */
    send(method: string, params?: object): Promise<unknown>;
    /** Subscribes to an event; returns the unsubscribe function. Params are `unknown`, see `subscribe`. */
    on(method: string, listener: (params: unknown) => void): () => void;
    once(method: string): Promise<unknown>;
    close(): void;
    /** Settles when the socket closes (page closed, app restarted), 2 s after close() at the latest. */
    closed: Promise<void>;
}

/**
 * A message-level adapter between the client and the socket, for protocols that wrap CDP-shaped
 * messages (WebKit's target routing on iOS). It sends frames with `sendUpstream` and hands plain
 * messages back through `deliver`.
 */
export interface TransportAdapter {
    onUpstream(raw: string): void;
    send(raw: string): void;
    dispose(): void;
}

export type TransportAdapterFactory = (io: {
    sendUpstream: (raw: string) => void;
    deliver: (raw: string) => void;
}) => TransportAdapter;

export interface ConnectCdpOptions {
    /** Wraps the socket (see `TransportAdapter`). Default: plain CDP frames. */
    adapter?: TransportAdapterFactory;
}

/** A forwarded port accepts a connection also when the app behind it is frozen, and says no more. */
const OPEN_TIMEOUT_MS = 10_000;
/** How long the other side may take to answer a close. Node's WebSocket waits for it forever. */
const CLOSE_TIMEOUT_MS = 2000;

export interface OpenCdpOptions extends ConnectCdpOptions {
    /** Ends the attempt, or the connection once it is open. */
    signal?: AbortSignal;
    /** For the connection to open. */
    timeoutMs?: number;
}

/** connectCdp for the commands, which can cancel it. */
export const openCdp = async (
    webSocketDebuggerUrl: string,
    { adapter, signal, timeoutMs = OPEN_TIMEOUT_MS }: OpenCdpOptions = {},
): Promise<Cdp> => {
    signal?.throwIfAborted();

    const ws = new WebSocket(webSocketDebuggerUrl);
    const pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    const listeners = new Map<string, Set<(params: unknown) => void>>();
    let nextId = 0;

    const opening = new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () =>
            reject(
                new Error(
                    'Cannot connect to DevTools: another debugger may hold the page (close chrome://inspect for it)',
                ),
            );
    });

    try {
        await answerInTime(
            signal ? untilAborted(opening, signal) : opening,
            timeoutMs,
            'DevTools of the page',
        );
    } catch (error) {
        ws.close();
        throw error;
    }

    const handleMessage = (raw: string) => {
        // A malformed frame must not crash the process (listener errors surface as uncaught).
        const message = decodeRpcMessage(parseJson(raw));

        if (!message) return;

        if (message.id !== undefined) {
            const call = pending.get(message.id);

            pending.delete(message.id);
            if (message.error) {
                call?.reject(new Error(message.error.message));

                return;
            }
            call?.resolve(message.result);

            return;
        }
        if (!message.method) return;
        for (const listener of listeners.get(message.method) ?? []) {
            try {
                listener(message.params);
            } catch (error) {
                // A bug in a caller's listener must not stop the others, nor vanish: a Node warning
                // (stderr unless the process handles 'warning' events) plus the library log.
                log.error(`listener for ${message.method} failed`, { error: errorMessage(error) });
                process.emitWarning(
                    `CDP listener for ${message.method} failed: ${errorMessage(error)}`,
                );
            }
        }
    };

    log.debug(`socket open ${webSocketDebuggerUrl}`, { adapter: Boolean(adapter) });

    const wrapped = adapter?.({ sendUpstream: (raw) => ws.send(raw), deliver: handleMessage });
    const receive = wrapped ? (raw: string) => wrapped.onUpstream(raw) : handleMessage;
    const transmit = wrapped ? (raw: string) => wrapped.send(raw) : (raw: string) => ws.send(raw);

    ws.onmessage = ({ data }) => receive(String(data));

    const failPending = () => {
        wrapped?.dispose();
        for (const { reject } of pending.values()) reject(new Error('DevTools connection closed'));
        pending.clear();
    };
    let settle = () => {};
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const closed = new Promise<void>((resolve) => {
        settle = resolve;
    });

    ws.onclose = () => {
        log.debug(`socket closed ${webSocketDebuggerUrl}`, { pending: pending.size });
        clearTimeout(closeTimer);
        failPending();
        settle();
    };

    const close = () => {
        if (closeTimer !== undefined || ws.readyState === WebSocket.CLOSED) return;
        closeTimer = setTimeout(settle, CLOSE_TIMEOUT_MS);
        ws.close();
        // Nobody reads the answers any more, and they may never come.
        failPending();
    };

    if (signal?.aborted) close();
    signal?.addEventListener('abort', close, { once: true });
    void closed.then(() => signal?.removeEventListener('abort', close));

    const on = (method: string, listener: (params: unknown) => void) => {
        const set = listeners.get(method) ?? new Set();

        set.add(listener);
        listeners.set(method, set);

        return () => set.delete(listener);
    };

    return {
        send: (method: string, params: object = {}) =>
            new Promise<unknown>((resolve, reject) => {
                if (ws.readyState !== WebSocket.OPEN) {
                    reject(new Error('DevTools connection closed'));

                    return;
                }
                nextId += 1;
                pending.set(nextId, { resolve, reject });
                transmit(JSON.stringify({ id: nextId, method, params }));
            }),
        on,
        once: onceVia(on),
        close,
        closed,
    };
};

export const connectCdp = (
    webSocketDebuggerUrl: string,
    options: ConnectCdpOptions = {},
): Promise<Cdp> => openCdp(webSocketDebuggerUrl, options);
