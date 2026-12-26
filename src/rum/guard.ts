// What a handler asks before it reads a body: which site sent it, how often, and what the app itself says.
// Opt-in, each on its own: a handler without these options takes what it always took.
//
// None of it makes the numbers true. A script can write any `Origin`, so these keep out other sites,
// floods and strangers, and keep a slow storage from holding requests.

import { withTimeout } from '../shared/utils.ts';

/**
 * Origins of pages: an exact one, a list, a predicate, or `*` for any. For `allowOrigin` (CORS: which
 * other site may read the answer) and for `onlyFrom` (whose events are taken at all).
 */
export type AllowOrigin = string | readonly string[] | ((origin: string) => boolean);

export const isOriginAllowed = (
    allowOrigin: AllowOrigin | undefined,
    origin: string | null,
): boolean => {
    if (!allowOrigin || !origin) return false;
    if (typeof allowOrigin === 'function') return allowOrigin(origin);
    if (typeof allowOrigin === 'string') return allowOrigin === '*' || allowOrigin === origin;

    return allowOrigin.includes(origin);
};

/** Seconds until the sender may come again; 0 lets the request through. */
export type RateLimiter = (request: Request) => number | Promise<number>;

export interface RateLimiterOptions {
    /** Requests one sender may make at once, and in one window after that. A batch is one request. */
    max: number;
    /** Default 60 000 ms. What was used comes back evenly over it. */
    windowMs?: number;
    /**
     * Who sends: an address from a header that your proxy sets, a session. Those without a key share
     * one limit. Default: everyone together.
     */
    key?: (request: Request) => string | null | undefined;
    /** Senders to remember; the one not seen for the longest time is forgotten first. Default 10 000. */
    maxKeys?: number;
}

/** A longer key is not an address or an id, and headers of a stranger must not fill the memory. */
const MAX_KEY_LENGTH = 1000;

/** Sums of parts of a millisecond are not exact: whoever waited as told must not be refused again. */
const TOLERANCE_MS = 1;

/**
 * A limit in the memory of this process, for `rateLimit`. Give one limiter to several handlers and they
 * share it. With several instances each counts its own: use your own function over a shared storage.
 *
 * @example `createRateLimiter({ max: 60, key: (request) => request.headers.get('x-real-ip') })`
 */
export const createRateLimiter = ({
    max,
    windowMs = 60_000,
    key = () => null,
    maxKeys = 10_000,
}: RateLimiterOptions): RateLimiter => {
    if (!Number.isFinite(max) || !Number.isFinite(windowMs) || max < 1 || windowMs <= 0) {
        throw new Error('createRateLimiter: `max` must be at least 1 and `windowMs` above 0');
    }

    const intervalMs = windowMs / max;
    /** When all that a sender has used is back. */
    const fullAt = new Map<string, number>();

    return (request) => {
        const given = key(request) ?? '';
        const sender = given.length <= MAX_KEY_LENGTH ? given : '';
        const now = Date.now();
        // Never further than one window: a clock that was set back must not lock anyone out.
        const usedUntil = Math.min(Math.max(now, fullAt.get(sender) ?? 0), now + windowMs);
        const waitMs = usedUntil + intervalMs - now - windowMs;
        const isAllowed = waitMs < TOLERANCE_MS;

        // Taken out and put back, so that the map stays in the order of the last visit.
        fullAt.delete(sender);
        fullAt.set(sender, isAllowed ? usedUntil + intervalMs : usedUntil);
        for (const oldest of fullAt.keys()) {
            if (fullAt.size <= Math.max(1, maxKeys)) break;
            fullAt.delete(oldest);
        }

        return isAllowed ? 0 : Math.ceil(waitMs / 1000);
    };
};

/**
 * Why a request was turned away whatever its body says: `origin` (403, not from `onlyFrom`),
 * `rate-limit` (429), `unauthorized` (403, `authorize` said no), `timeout` (503, your callbacks took
 * longer than `timeout`).
 */
export type RefusedReason = 'origin' | 'rate-limit' | 'unauthorized' | 'timeout';

export interface GuardOptions {
    /**
     * Takes events only from pages of these origins, your own one included; others, and requests that
     * name no origin, get 403. Independent of `allowOrigin`, which only says who may read the answer.
     * Default: from anywhere.
     */
    onlyFrom?: AllowOrigin;
    /** See `createRateLimiter`. Too many requests get 429 with `Retry-After`. Default: no limit. */
    rateLimit?: RateLimiter;
    /**
     * Your own check, by a session cookie for one: anything but `true` gives 403. It must not read the
     * body. `sendBeacon` cannot set headers, so a page has only cookies and the address to show.
     */
    authorize?: (request: Request) => boolean | Promise<boolean>;
    /**
     * Milliseconds one request may wait for your callbacks in all, `authorize` and `rateLimit` too; then
     * it gets 503. The callback is not stopped. Default: no limit.
     */
    timeout?: number;
    /** Requests turned away by the options above. Broken bodies go to `onReject`. */
    onRefused?: (reason: RefusedReason, request: Request) => void;
}

/** The result of the work, or that the time was over first; the work goes on. */
export type WithinBudget = <T>(
    work: Promise<T>,
) => Promise<{ timedOut: false; value: T } | { timedOut: true }>;

/** Timers take no longer time. */
export const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** Time for all the waits of one request together. */
export const createBudget = (timeout: number | undefined): WithinBudget => {
    let leftMs = Math.min(timeout ?? 0, LONGEST_TIMER_MS);

    return async (work) => {
        if (timeout === undefined) return { timedOut: false, value: await work };

        const startedAt = Date.now();
        const result = await withTimeout(work, leftMs);

        leftMs = Math.max(0, leftMs - Math.max(0, Date.now() - startedAt));

        return result;
    };
};

export interface Refusal {
    reason: RefusedReason;
    /** Seconds, for `Retry-After`. */
    retryAfter?: number;
}

/** Asks the cheapest first. What another site sends does not use up the limit, and a flood does not reach `authorize`. */
export const findRefusal = async (
    request: Request,
    { onlyFrom, rateLimit, authorize }: GuardOptions,
    within: WithinBudget,
): Promise<Refusal | undefined> => {
    if (onlyFrom !== undefined && !isOriginAllowed(onlyFrom, request.headers.get('origin'))) {
        return { reason: 'origin' };
    }
    if (rateLimit) {
        const limit = await within((async () => rateLimit(request))());

        if (limit.timedOut) return { reason: 'timeout' };
        if (limit.value > 0) return { reason: 'rate-limit', retryAfter: Math.ceil(limit.value) };
    }
    if (authorize) {
        const answer = await within((async () => authorize(request))());

        if (answer.timedOut) return { reason: 'timeout' };
        if (answer.value !== true) return { reason: 'unauthorized' };
    }

    return undefined;
};
