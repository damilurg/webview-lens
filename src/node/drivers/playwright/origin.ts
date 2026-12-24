// A page of the WebKit lab at the origin of a stand (`emulate ios --remote`): every request to that
// origin is answered from the local server, and its WebSockets go there too. Playwright routes them
// inside the browser's context, so there is no proxy, no certificate and no port to listen on, and the
// stand is not asked for anything.
//
// WebKit cannot be given a redirect as an answer (Playwright: "Cannot fulfill with redirect status"),
// and what the network redirects is not routed again. So a redirect of a page is answered with a page
// that goes there, which is routed like any other, and one of a fetch or an image is followed here.

import { pause } from '../../../core/scope.ts';
import { bestEffort, errorMessage, isHttpUrl, toWebSocketUrl } from '../../../shared/utils.ts';
import { createLogger } from '../../logger.ts';
import {
    createUrlMapper,
    DROP_RESPONSE_HEADERS,
    forwardedHeadersFor,
    isEventStream,
    type OverrideLogger,
    resolveHmrTarget,
    toLocalHeaders,
} from '../../override.ts';
import { isServerUp } from '../../server-process.ts';
import { createLabCookies } from './cookies.ts';
import { type LabNetwork, wireSize } from './network.ts';
import type {
    PlaywrightContext,
    PlaywrightRequest,
    PlaywrightRoute,
    PlaywrightSocket,
} from './load.ts';
import { redirectPage } from './redirect-page.ts';

const originLog = createLogger('lab-origin');

/** As browsers do. */
const MAX_REDIRECTS = 20;
/** Vite ends its sockets before it listens again. */
const RESTART_PAUSE_MS = 500;
/** The page may be compiled first. */
const RELOAD_TIMEOUT_MS = 120_000;

/** Ours ask for the whole answer: 304 cannot be handed to WebKit either. */
const CONDITIONAL = new Set(['if-none-match', 'if-modified-since']);

export interface LabOriginOptions {
    /** The origin the page is shown at, such as https://stand.example.com. */
    remote: string;
    /** The local server, such as http://localhost:5173. */
    local: string;
    /** As in `dev`: the part of the stand that is local, and where it is on the local server. */
    remoteBase?: string;
    localBase?: string;
    /** Separate local ports of hot reload. The port of `local` is always one of them. */
    hmrPorts?: readonly number[];
    /** Paths whose requests are not shown. */
    quietPrefixes?: readonly string[];
    /** X-Forwarded-* of the stand for a server that builds addresses, as `dev --forwarded`. */
    forwardedHeaders?: boolean;
    logger: OverrideLogger;
}

export interface ServeOriginOptions extends LabOriginOptions {
    /** How long an answer takes to the page, and whether there is any. */
    network: Pick<LabNetwork, 'hold' | 'isLost'>;
}

interface Ask {
    url: string;
    method: string;
    body: Buffer | null;
}

/** A redirect to follow, or why it is not followed. */
type Redirect = { to: string; method: string } | { refused: string };

const pathOf = (url: string): string => new URL(url).pathname;

/** Why the local server gave no answer: the code of the socket's error where there is one. */
const reasonOf = (error: unknown): string => {
    const cause = error instanceof Error ? error.cause : undefined;

    return typeof cause === 'object' && cause !== null && 'code' in cause
        ? String(cause.code)
        : errorMessage(error);
};

/**
 * Sets the routes up, before the context has a page. Ends with `signal`, which closes the sockets to
 * the local server and drops its answers.
 */
export const serveOrigin = async (
    context: PlaywrightContext,
    signal: AbortSignal,
    {
        remote,
        local,
        remoteBase = '',
        localBase = '',
        hmrPorts = [],
        quietPrefixes = [],
        forwardedHeaders = false,
        logger,
        network,
    }: ServeOriginOptions,
): Promise<void> => {
    const mapper = createUrlMapper({ remote, local, remoteBase, localBase });
    const forwarded = forwardedHeaders ? forwardedHeadersFor(mapper) : undefined;
    const { host: localHost, protocol: localProtocol, port: localPort } = new URL(local);
    const socketPorts = [...hmrPorts, Number(localPort)];
    const cookies = createLabCookies(context);
    let isLocalDownReported = false;
    let pageRedirects = 0;

    const askLocal = async (request: PlaywrightRequest, { url, method, body }: Ask) => {
        const given = Object.entries(request.headers()).filter(
            ([name]) => !CONDITIONAL.has(name) && (body !== null || name !== 'content-type'),
        );
        const target = mapper.toLocal(url);
        const response = await fetch(target, {
            method,
            headers: toLocalHeaders(
                Object.fromEntries(given),
                await cookies.read(url),
                mapper.localOrigin,
                mapper.toLocal,
                forwarded,
            ),
            ...(body ? { body: new Uint8Array(body) } : {}),
            redirect: 'manual',
            signal,
        });

        isLocalDownReported = false;
        await cookies.store(response.headers.getSetCookie(), url, (reason) =>
            logger.error(`${method} ${pathOf(url)}: a cookie was refused, ${reason}`),
        );
        if (!quietPrefixes.some((prefix) => pathOf(target).startsWith(prefix))) {
            logger.request(`${response.status} ${method} ${pathOf(target)}`);
        }

        return response;
    };

    const redirectOf = (
        { status, headers }: Response,
        { url, method }: Ask,
        isPage: boolean,
    ): Redirect => {
        const location = headers.get('location');

        if (!location) return { refused: `answered ${status} without a Location` };

        const target = new URL(mapper.toRemote(location), url);

        // Next.js with X-Forwarded-Proto names its own host with the scheme of the stand.
        if (target.host === localHost) target.protocol = localProtocol;

        const to = mapper.toRemote(target.href);

        if (!isHttpUrl(to)) {
            return {
                refused: `redirects to an address of an app (${new URL(to).protocol}), and there is no app here`,
            };
        }

        const keepsMethod = status > 306 || method === 'GET' || method === 'HEAD';

        if (isPage && method !== 'GET' && keepsMethod) {
            return { refused: `answered ${status}: this window cannot send a form again` };
        }
        if (!isPage && !mapper.matchesRemote(to)) {
            return {
                refused: `redirects to another origin (${new URL(to).origin}): only a page can go there in this window`,
            };
        }

        return { to, method: keepsMethod ? method : 'GET' };
    };

    const answer = async (route: PlaywrightRoute) => {
        if (network.isLost()) return route.abort('internetdisconnected');

        const request = route.request();
        const isPage = request.isNavigationRequest();
        const sent = request.postDataBuffer()?.length ?? 0;
        const refuse = async ({ method, url }: Ask, why: string) => {
            logger.error(`FAIL ${method} ${pathOf(url)} ${why}`);
            await route.abort('failed');
        };
        let ask: Ask = {
            url: request.url(),
            method: request.method(),
            body: request.postDataBuffer(),
        };

        if (ask.body === null && request.headers()['content-type'] !== undefined) {
            logger.error(
                `${ask.method} ${pathOf(ask.url)}: the browser did not hand over what the page sends (a file?), the local server gets an empty request`,
            );
        }
        for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
            const response = await askLocal(request, ask);

            if (response.status > 299 && response.status < 400) {
                // Its text is of no use, and an unread one keeps the connection.
                await bestEffort(response.body?.cancel());

                const redirect = redirectOf(response, ask, isPage);

                if ('refused' in redirect) return refuse(ask, redirect.refused);
                if (isPage) {
                    pageRedirects += 1;
                    if (pageRedirects > MAX_REDIRECTS) break;
                    await network.hold({ sent, received: 0 });

                    return route.fulfill({
                        status: 200,
                        headers: { 'content-type': 'text/html; charset=utf-8' },
                        body: redirectPage(redirect.to),
                    });
                }
                ask = {
                    url: redirect.to,
                    method: redirect.method,
                    body: redirect.method === ask.method ? ask.body : null,
                };
                continue;
            }
            if (isPage) pageRedirects = 0;
            if (isEventStream(response.headers.get('content-type'))) {
                // Endless: closed already is as good.
                await bestEffort(response.body?.cancel());

                return refuse(
                    ask,
                    'is an endless text/event-stream, which cannot be handed to this window: open the local address without --remote',
                );
            }

            const answered = Buffer.from(await response.arrayBuffer());

            await network.hold({
                sent,
                received: wireSize(Object.fromEntries(response.headers), answered),
            });
            // It went away while the answer was on its way.
            if (network.isLost()) return route.abort('internetdisconnected');

            return route.fulfill({
                status: response.status,
                headers: Object.fromEntries(
                    [...response.headers].filter(([name]) => !DROP_RESPONSE_HEADERS.has(name)),
                ),
                body: answered,
            });
        }
        pageRedirects = 0;

        return refuse(ask, `more than ${MAX_REDIRECTS} redirects`);
    };

    /** Where a socket of the page goes: the stand's origin and local hot reload, nothing else. */
    const socketTarget = (url: string) => {
        const hmr = resolveHmrTarget(url, socketPorts);

        // A port of its own has no cookies of the stand.
        if (hmr) return { ...hmr, asked: undefined };

        const { href, protocol } = new URL(url);
        const asked = href.replace(protocol, protocol === 'wss:' ? 'https:' : 'http:');

        return mapper.matchesRemote(asked)
            ? { wsUrl: toWebSocketUrl(mapper.toLocal(asked)), origin: mapper.localOrigin, asked }
            : undefined;
    };

    let isWaitingForServer = false;
    /**
     * Vite's page waits for a server that was started again in a SharedWorker, which is not routed: it
     * would ask the stand. So the wait is here.
     */
    const reloadWhenBack = async () => {
        if (isWaitingForServer) return;
        isWaitingForServer = true;
        try {
            do await pause(RESTART_PAUSE_MS, signal);
            while (!(await isServerUp(mapper.localOrigin)));
            signal.throwIfAborted();
            logger.request('The local server was started again, loading the page');
            for (const page of context.pages()) {
                if (!mapper.matchesRemote(page.url())) continue;
                // What did not load is said by the requests themselves.
                await bestEffort(page.reload({ timeout: RELOAD_TIMEOUT_MS, waitUntil: 'commit' }));
            }
        } finally {
            isWaitingForServer = false;
        }
    };

    const relaySocket = async (page: PlaywrightSocket) => {
        const target = socketTarget(page.url());

        if (!target) return;

        const protocols = page.protocols();
        const sent = target.asked === undefined ? [] : await cookies.read(target.asked);
        // Node's WebSocket (undici) takes headers in its second argument, unlike the DOM one.
        const socket = new WebSocket(target.wsUrl, {
            ...(protocols.length > 0 ? { protocols } : {}),
            headers: {
                origin: target.origin,
                ...(sent.length > 0
                    ? { cookie: sent.map(({ name, value }) => `${name}=${value}`).join('; ') }
                    : {}),
            },
        });
        const end = () => socket.close();
        let isLeft = false;
        let isOpened = false;

        signal.addEventListener('abort', end, { once: true });
        page.onClose(() => {
            isLeft = true;
            end();
        });
        page.onMessage((message) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(message);
        });
        socket.binaryType = 'arraybuffer';
        socket.onmessage = ({ data }) =>
            page.send(typeof data === 'string' ? data : Buffer.from(data));

        // The page's socket opens when this returns, so not before the local one has.
        await new Promise<void>((resolve) => {
            socket.onopen = () => {
                isOpened = true;
                resolve();
            };
            socket.onclose = ({ code, reason }) => {
                signal.removeEventListener('abort', end);
                if (!isLeft && !signal.aborted) {
                    void bestEffort(page.close({ code, reason }));
                    if (isOpened && protocols.includes('vite-hmr')) {
                        // It only ends early together with the page.
                        void bestEffort(reloadWhenBack());
                    }
                }
                resolve();
            };
        });
    };

    context.on('request', (request) => {
        const from = request.redirectedFrom();

        if (!from || !mapper.matchesRemote(request.url())) return;
        logger.error(
            `A redirect from ${new URL(from.url()).origin} went to ${mapper.remoteOrigin} itself, not to the local server: Playwright cannot route what another site redirects`,
        );
    });
    await context.routeWebSocket(
        ({ href }) => socketTarget(href) !== undefined,
        async (page) => {
            try {
                await relaySocket(page);
            } catch (error) {
                // The page asked for something no socket can have, or is gone.
                originLog.debug(`socket: ${errorMessage(error)}`);
                await bestEffort(page.close({ code: 1006, reason: '' }));
            }
        },
    );
    await context.route(
        ({ href }) => mapper.matchesRemote(href),
        async (route) => {
            try {
                await answer(route);
            } catch (error) {
                if (signal.aborted) return;

                const reason = reasonOf(error);
                const { pathname } = new URL(route.request().url());

                originLog.debug(`${route.request().method()} ${pathname}: ${errorMessage(error)}`);
                if (reason !== 'ECONNREFUSED') {
                    logger.error(`FAIL ${route.request().method()} ${pathname}: ${reason}`);
                }
                if (reason === 'ECONNREFUSED' && !isLocalDownReported) {
                    isLocalDownReported = true;
                    logger.error(`Local server ${mapper.localOrigin} does not respond`);
                }
                // Answered already, or gone with the page: the line above is what matters.
                await bestEffort(route.abort('connectionrefused'));
            }
        },
    );
};
