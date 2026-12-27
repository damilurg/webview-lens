// Who closes what: a scope owns the sockets, timers, processes and ports opened for one piece of
// work and releases all of them when that work ends, however it ends.

import { withTimeout } from '../shared/utils.ts';

export interface Scope {
    /** Aborted as the scope closes, before anything is released: what is under way ends first. */
    readonly signal: AbortSignal;
    /**
     * Hands over how to release something. In a scope that is closed already it is released at once,
     * so a connection that opens too late is not left behind. Returns how to forget it, for what
     * ended by itself.
     */
    own(release: () => unknown): () => void;
    /** A scope that closes with this one, or before it. */
    child(): Scope;
    /**
     * Releases everything once, the newest first. Each release is called before close() returns:
     * nothing can be awaited while the process exits. Later calls change nothing and give the same
     * promise, which settles when the last release has finished.
     */
    close(reason?: unknown): Promise<void>;
    readonly closed: Promise<void>;
}

/** `onError`: a release that failed. The others still run, and close() does not reject. */
export const createScope = (onError: (error: unknown) => void = () => undefined): Scope => {
    const controller = new AbortController();
    const { signal } = controller;
    const owned = new Set<() => unknown>();
    let settle = () => {};
    const closed = new Promise<void>((resolve) => {
        settle = resolve;
    });

    const run = async (release: () => unknown) => {
        try {
            await release();
        } catch (error) {
            onError(error);
        }
    };
    const own = (release: () => unknown) => {
        // Its own entry: the same function may be handed over twice.
        const entry = () => release();

        if (signal.aborted) {
            void run(entry);

            return () => undefined;
        }
        owned.add(entry);

        return () => void owned.delete(entry);
    };

    return {
        signal,
        own,
        child: () => {
            const child = createScope(onError);
            const forget = own(() => child.close(signal.reason));

            void child.closed.then(forget);

            return child;
        },
        close: (reason) => {
            if (signal.aborted) return closed;
            controller.abort(reason);

            const releases = [...owned].reverse();

            owned.clear();
            void Promise.all(releases.map(run)).then(settle);

            return closed;
        },
        closed,
    };
};

/**
 * The promise's value, or a rejection with the signal's reason as soon as it is aborted. The work
 * behind the promise goes on: what it opens has to be owned by a scope.
 */
export const untilAborted = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
    new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason);

        if (signal.aborted) stop();
        signal.addEventListener('abort', stop, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });

/** The promise's value, or an error with what to do when the phone is silent for `timeoutMs`. */
export const answerInTime = async <T>(
    promise: Promise<T>,
    timeoutMs: number,
    who = 'The page',
): Promise<T> => {
    const answer = await withTimeout(promise, timeoutMs);

    if (!answer.timedOut) return answer.value;

    throw new Error(
        `${who} did not answer in ${timeoutMs / 1000} s: bring the app to the front and unlock the phone`,
    );
};

/** A delay that ends early, with the signal's reason, and leaves no timer behind. */
export const pause = (ms: number, signal: AbortSignal): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const over = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
    });

    return untilAborted(over, signal).finally(() => clearTimeout(timer));
};
