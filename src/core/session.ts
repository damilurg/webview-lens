// The life of one session with a page on a phone: find the phone, find the page, attach, and do it
// again when either goes away. The states are a pure function; createSession runs the steps it is
// given, one round at a time, and every round has a scope that releases what the round opened.

import { answerInTime, createScope, pause, type Scope, untilAborted } from './scope.ts';

export type SessionStatus =
    /** Nothing has been asked for yet. */
    | 'discovered'
    /** The phone is being reached. */
    | 'pairing'
    /** The phone is there; its page is awaited and attached to. */
    | 'connected'
    /** Attached to the page. */
    | 'active'
    /** The page or the phone went away, or attaching failed: the same phone is being reached. */
    | 'reconnecting'
    /** Ended on request. */
    | 'closed'
    /** Ended by an error that trying again cannot fix. */
    | 'failed';

export interface SessionState {
    readonly status: SessionStatus;
    /** The phone this session works with. Once known, it stays the same to the end. */
    readonly device?: string;
    /** Attaches that failed in a row. */
    readonly failures: number;
}

export type SessionEvent =
    | { type: 'start' }
    | { type: 'paired'; device?: string | undefined }
    | { type: 'found'; device?: string | undefined }
    | { type: 'attached' }
    /** `failed`: before the page was attached to. */
    | { type: 'lost'; failed?: boolean }
    | { type: 'close' }
    | { type: 'fail' };

export const NEW_SESSION: SessionState = { status: 'discovered', failures: 0 };

const NEXT: Readonly<Record<SessionStatus, Partial<Record<SessionEvent['type'], SessionStatus>>>> =
    {
        discovered: { start: 'pairing', close: 'closed', fail: 'failed' },
        pairing: { paired: 'connected', close: 'closed', fail: 'failed' },
        connected: {
            found: 'connected',
            attached: 'active',
            lost: 'reconnecting',
            close: 'closed',
            fail: 'failed',
        },
        active: { lost: 'reconnecting', close: 'closed', fail: 'failed' },
        reconnecting: { paired: 'connected', close: 'closed', fail: 'failed' },
        closed: {},
        failed: {},
    };

/** The state after `event`; undefined when it has no place there, or brings another phone. */
export const nextSession = (state: SessionState, event: SessionEvent): SessionState | undefined => {
    const status = NEXT[state.status][event.type];

    if (!status) return undefined;
    if (event.type === 'attached') return { ...state, status, failures: 0 };
    if (event.type === 'lost') {
        return { ...state, status, failures: state.failures + (event.failed ? 1 : 0) };
    }
    if (event.type !== 'paired' && event.type !== 'found') return { ...state, status };
    if (event.device === undefined) return { ...state, status };
    if (state.device !== undefined && state.device !== event.device) return undefined;

    return { ...state, status, device: event.device };
};

const FIRST_RETRY_MS = 2000;
const LAST_RETRY_MS = 8000;

/**
 * How long to wait after `failures` attaches in a row: twice as long each time up to 8 s, and a
 * random part of it (half at least), so that two sessions do not keep meeting at one phone.
 */
export const retryDelayMs = (failures: number, random: () => number = Math.random): number => {
    const longest = Math.min(LAST_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.max(0, failures - 1));

    return Math.round((longest / 2) * (1 + random()));
};

export interface SessionDevice {
    /** Which phone it is, when that is known yet. */
    readonly id?: string | undefined;
    /** Aborted once the phone is gone. */
    readonly lost?: AbortSignal | undefined;
}

export interface FoundPage<Page> {
    page: Page;
    /** The phone the page is on, when finding the page told it. */
    readonly device?: string | undefined;
}

/**
 * Each step gets the scope of its round: it hands over what it opens, and stops at `signal`.
 * A phone or a page may take as long as the person needs; only attaching has a time limit.
 */
export interface SessionOptions<Device extends SessionDevice, Page> {
    /** The phone. After the first round it has to be the same one. An error ends the session. */
    findDevice(scope: Scope): Promise<Device>;
    /** The page to attach to. An error ends the session. */
    findPage(device: Device, scope: Scope): Promise<FoundPage<Page>>;
    /** Attaches; `ended` settles when the page is left. An error is tried again. */
    attach(page: Page, scope: Scope): Promise<{ ended: Promise<unknown> }>;
    /** Why attaching failed: it will be tried again. */
    onAttachError?: (error: unknown) => void;
    onChange?: (state: SessionState) => void;
    /** A release that failed (see createScope). */
    onReleaseError?: (error: unknown) => void;
    /** For attaching. Default: no limit. */
    attachTimeoutMs?: number;
    retryMs?: (failures: number) => number;
}

export interface Session {
    readonly state: SessionState;
    /** Starts the session. Settles once a page is attached; calls meanwhile share one attempt. */
    connect(): Promise<void>;
    /** Ends it from any state and releases everything. Later calls change nothing. */
    close(reason?: unknown): Promise<void>;
    /** Settles when the session is over: rejects with the error that ended it. */
    readonly finished: Promise<void>;
}

interface Waiting {
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
}

const createWaiting = (): Waiting => {
    let resolve = () => {};
    let reject: (error: unknown) => void = () => {};
    const promise = new Promise<void>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });

    // Nobody has to listen: the caller may look at `finished` only.
    promise.catch(() => undefined);

    return { promise, resolve, reject };
};

export const createSession = <Device extends SessionDevice, Page>({
    findDevice,
    findPage,
    attach,
    onAttachError = () => undefined,
    onChange = () => undefined,
    onReleaseError = () => undefined,
    attachTimeoutMs,
    retryMs = retryDelayMs,
}: SessionOptions<Device, Page>): Session => {
    const scope = createScope(onReleaseError);
    const finished = createWaiting();
    let state = NEW_SESSION;
    let connecting: Waiting | undefined;

    const dispatch = (event: SessionEvent): boolean => {
        const next = nextSession(state, event);

        if (!next) return false;
        state = next;
        onChange(state);

        return true;
    };
    const accept = (event: SessionEvent) => {
        if (!dispatch(event)) throw new Error('Another phone answered: this session keeps its own');
    };
    const end = (event: SessionEvent, error: unknown) => {
        if (!dispatch(event)) return;
        connecting?.reject(error);
        void scope.close(error).then(() => {
            if (event.type === 'fail') finished.reject(error);
            finished.resolve();
        });
    };

    const attachInTime = (page: Page, round: Scope) => {
        const attaching = untilAborted(
            attach(page, round).then(({ ended }) => {
                // The round may be over by now, and then nobody looks at how the page ended.
                ended.catch(() => undefined);

                return { ended };
            }),
            round.signal,
        );

        return attachTimeoutMs === undefined ? attaching : answerInTime(attaching, attachTimeoutMs);
    };

    /** From the phone to the end of its page. */
    const play = async (round: Scope): Promise<void> => {
        const { signal } = round;
        const device = await untilAborted(findDevice(round), signal);
        const { lost } = device;
        const onLost = () => void round.close(lost?.reason);

        accept({ type: 'paired', device: device.id });
        lost?.addEventListener('abort', onLost, { once: true });
        round.own(() => lost?.removeEventListener('abort', onLost));
        if (lost?.aborted) onLost();
        signal.throwIfAborted();

        const { page, device: phone } = await untilAborted(findPage(device, round), signal);

        accept({ type: 'found', device: phone });
        try {
            const { ended } = await attachInTime(page, round);

            dispatch({ type: 'attached' });
            connecting?.resolve();
            connecting = undefined;
            await untilAborted(ended, signal);
        } catch (error) {
            if (signal.aborted) throw error;
            dispatch({ type: 'lost', failed: true });
            onAttachError(error);
        }
    };

    const run = async () => {
        for (;;) {
            const round = scope.child();

            try {
                await play(round);
            } catch (error) {
                // A round that was closed under way ended because of that, and not by an error.
                if (!round.signal.aborted) throw error;
            } finally {
                await round.close();
            }
            scope.signal.throwIfAborted();

            const isRetry = state.status === 'reconnecting';

            dispatch({ type: 'lost' });
            if (isRetry) await pause(retryMs(state.failures), scope.signal);
        }
    };

    return {
        get state() {
            return state;
        },
        connect: () => {
            if (state.status === 'active') return Promise.resolve();
            if (scope.signal.aborted) return Promise.reject(scope.signal.reason);
            connecting ??= createWaiting();

            const { promise } = connecting;

            if (dispatch({ type: 'start' })) run().catch((error) => end({ type: 'fail' }, error));

            return promise;
        },
        close: (reason = new Error('The session is closed')) => {
            end({ type: 'close' }, reason);

            return scope.closed;
        },
        finished: finished.promise,
    };
};
