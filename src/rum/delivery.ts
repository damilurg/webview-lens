// The queue between the reporters and the network: one sampling decision for the page, batches, an
// attempt again with growing pauses, and a count of what was given up. Opt-in: a reporter without it
// sends each event at once, as before.
//
// Nothing is written to the browser, but for the mark of `rememberSampling` where it is asked for: the queue
// and the decision live as long as the page does.
// While the page is on screen a batch goes with `fetch`, whose answer says that it arrived. When the page
// is left there is no one to read an answer: sendBeacon only says that the browser took the body.

import { MAX_ATTEMPTS, pauseAfter } from './backoff.ts';
import { addDropped, type DroppedCounts, type DropReason, encodeBatch } from './batch.ts';
import { isServerRuntime, postKeepalive, sendAsBeacon, type Transport } from './beacon.ts';
import { createRandomId } from './envelope.ts';

export interface DeliveryOptions {
    /**
     * Share of page loads that report, 0..1, decided once for every reporter that uses this delivery,
     * errors too. Default 1. Leave the reporters' own `sampleRate` at 1, or the shares multiply.
     */
    sampleRate?: number;
    /**
     * Decides once for the session of the tab or WebView and not for each page load, so that all pages of a
     * visit report or none does. The decision is kept in `sessionStorage`: one mark, `1` or `0`, nothing about
     * the user. Where there is no such storage each page load decides. Default false: nothing is stored.
     */
    rememberSampling?: boolean;
    /** Events that may wait for one endpoint; the oldest gives way to a new one. Default 100. */
    maxQueue?: number;
    /** Events in one batch. Default 20; the server takes 50 by default. */
    maxBatch?: number;
    /** Size of one batch, at most 60 KiB (browsers take 64 KiB from a closing page). Default 16 KiB. */
    maxBatchBytes?: number;
    /** How long an event waits for others, in milliseconds. Default 5000. */
    flushInterval?: number;
}

/** Counts of events since the page was loaded. */
export interface DeliveryStats {
    /** In the queue or on the way. */
    waiting: number;
    /** The server answered 2xx. */
    delivered: number;
    /** Given to sendBeacon when the page was left: whether they arrived is not known. */
    unconfirmed: number;
    /** Given up, by reason. */
    dropped: Record<DropReason, number>;
}

export interface Delivery {
    /** For the `transport` option of the reporters. */
    transport: Transport;
    /** Whether this page load reports at all. Always false on the server. */
    isSampled: boolean;
    /** Gives all that waits to the browser now, for a native app about to close the WebView. */
    flush: () => void;
    stats: () => DeliveryStats;
    /** Gives away what waits, stops listening and takes no more events. */
    stop: () => void;
}

/** What the queue reads of an answer. */
export interface Answer {
    status: number;
    /** From `Retry-After`, when the server gave a number. */
    retryAfterMs?: number;
}

/** What the queue needs of a page; tests put their own in its place. */
export interface DeliveryPage {
    isHidden: () => boolean;
    isOffline: () => boolean;
    /** Whether the browser took the body. */
    beacon: (endpoint: string, body: string) => boolean;
    /** Rejects when there is no answer. */
    post: (endpoint: string, body: string) => Promise<Answer>;
    /** Returns a function that stops it. */
    listen: (handlers: { onLeave: () => void; onOnline: () => void }) => () => void;
}

const KIB = 1024;

/** Browsers take 64 KiB in all from requests that outlive the page. */
const MAX_BODY_BYTES = 60 * KIB;

/** Room for the header of a batch. */
const HEADER_BYTES = 256;

/** A request without an answer for so long counts as failed: a dead mobile network says nothing. */
const ANSWER_TIMEOUT_MS = 15_000;

/** In place of a status when there was no answer. */
const NO_ANSWER = 0;

/** A page does not wait longer than that for a server that asks for more. */
const LONGEST_HOLD_MS = 60 * 60_000;

/** `Retry-After: 30`. A date is left out: the clock of a phone may be wrong. */
const holdOf = ({ headers }: Response): Pick<Answer, 'retryAfterMs'> => {
    const seconds = headers.get('retry-after') ?? '';

    return /^\d+$/.test(seconds) ? { retryAfterMs: Number(seconds) * 1000 } : {};
};

/** An answer after which the same body may pass later. */
const isTemporary = (status: number): boolean =>
    status === NO_ANSWER || status === 408 || status === 429 || status >= 500;

/** The share is in the name of the mark: another one, of a new version of the app too, decides anew. */
const MARK_PREFIX = 'webview-lens-sampled-';

/** The one decision for everything this page sends. It is made here only. */
const decideSampling = (sampleRate: number, isRemembered: boolean): boolean => {
    const isSampled = Math.random() < sampleRate;

    // With all or none in the sample there is nothing to remember.
    if (!isRemembered || sampleRate <= 0 || sampleRate >= 1) return isSampled;

    const name = `${MARK_PREFIX}${sampleRate}`;

    try {
        const mark = sessionStorage.getItem(name);

        if (mark === '1' || mark === '0') return mark === '1';
        sessionStorage.setItem(name, isSampled ? '1' : '0');
    } catch {
        // No storage in this WebView, a full one or a forbidden one: this page load decides for itself.
    }

    return isSampled;
};

interface QueuedEvent {
    body: string;
    bytes: number;
}

/** What goes in one request. It does not change between attempts: the server knows it by its id. */
interface Batch {
    events: QueuedEvent[];
    /** Told in its header. */
    dropped: DroppedCounts;
    body: string;
    /** One event without a header, for a server that does not take batches. */
    isSingle: boolean;
    attempts: number;
}

/** The queue of one endpoint: a broken one does not hold up the others. */
interface Lane {
    endpoint: string;
    /** Whether the server takes batches; known after its first answer. */
    support: 'unknown' | 'batch' | 'single';
    waiting: QueuedEvent[];
    /** On the way or before the next attempt; at most one, so there is one request at a time. */
    pending: Batch | undefined;
    isSending: boolean;
    /** In a row. While there are any, nothing goes before the pause is over. */
    failures: number;
    /** The server asked not to come before (`Retry-After`). */
    heldUntil: number;
    /** Not told to the server yet. */
    dropped: DroppedCounts;
    timer: ReturnType<typeof setTimeout> | undefined;
}

const createLane = (endpoint: string): Lane => ({
    endpoint,
    support: 'unknown',
    waiting: [],
    pending: undefined,
    isSending: false,
    failures: 0,
    heldUntil: 0,
    dropped: {},
    timer: undefined,
});

const holdLeft = ({ heldUntil }: Lane): number =>
    Math.min(LONGEST_HOLD_MS, Math.max(0, heldUntil - Date.now()));

const clearTimer = (lane: Lane): void => {
    clearTimeout(lane.timer);
    lane.timer = undefined;
};

const putBack = (lane: Lane, { events, dropped }: Batch): void => {
    lane.waiting.unshift(...events);
    lane.dropped = addDropped(lane.dropped, dropped);
};

const createBrowserPage = (): DeliveryPage => {
    // Older WebKit fires `pagehide` without telling the document that it is hidden.
    let isLeft = false;

    return {
        isHidden: () => isLeft || document.visibilityState === 'hidden',
        isOffline: () => navigator.onLine === false,
        beacon: sendAsBeacon,
        post: async (endpoint, body) => {
            const abort = new AbortController();
            const timer = setTimeout(() => abort.abort(), ANSWER_TIMEOUT_MS);

            try {
                const answer = await postKeepalive(endpoint, body, { signal: abort.signal });

                return { status: answer.status, ...holdOf(answer) };
            } finally {
                clearTimeout(timer);
            }
        },
        listen: ({ onLeave, onOnline }) => {
            const onVisibility = () => {
                if (document.visibilityState === 'hidden') onLeave();
            };
            const onPageHide = () => {
                isLeft = true;
                onLeave();
            };
            // Back from the back/forward cache.
            const onPageShow = () => {
                isLeft = false;
            };

            document.addEventListener('visibilitychange', onVisibility);
            window.addEventListener('pagehide', onPageHide);
            window.addEventListener('pageshow', onPageShow);
            window.addEventListener('online', onOnline);

            return () => {
                document.removeEventListener('visibilitychange', onVisibility);
                window.removeEventListener('pagehide', onPageHide);
                window.removeEventListener('pageshow', onPageShow);
                window.removeEventListener('online', onOnline);
            };
        },
    };
};

/** The queue itself, in any page. */
export const createDeliveryIn = (
    page: DeliveryPage,
    {
        maxQueue = 100,
        maxBatch = 20,
        maxBatchBytes = 16 * KIB,
        flushInterval = 5000,
    }: DeliveryOptions = {},
): Delivery => {
    const maxEvents = Math.max(1, maxBatch);
    const maxBytes = Math.min(MAX_BODY_BYTES, maxBatchBytes);
    const encoder = new TextEncoder();
    const lanes = new Map<string, Lane>();
    const totals = { overflow: 0, oversize: 0, refused: 0, undelivered: 0 };
    let delivered = 0;
    let unconfirmed = 0;
    let isStopped = false;

    const giveUp = (lane: Lane, reason: DropReason, count: number): void => {
        totals[reason] += count;
        lane.dropped = addDropped(lane.dropped, { [reason]: count });
    };

    const takeBatch = (lane: Lane, isSingle: boolean): Batch | undefined => {
        const [first] = lane.waiting;

        if (!first) return undefined;
        if (isSingle) {
            lane.waiting.shift();

            return { events: [first], dropped: {}, body: first.body, isSingle, attempts: 0 };
        }

        let bytes = HEADER_BYTES;
        let count = 0;

        for (const event of lane.waiting.slice(0, maxEvents)) {
            bytes += event.bytes + 1;
            if (bytes > maxBytes) break;
            count += 1;
        }

        const events = lane.waiting.splice(0, count);
        const { dropped } = lane;

        lane.dropped = {};

        return {
            events,
            dropped,
            body: encodeBatch(
                createRandomId(),
                dropped,
                events.map(({ body }) => body),
            ),
            isSingle,
            attempts: 0,
        };
    };

    const settle = (lane: Lane, batch: Batch, { status, retryAfterMs = 0 }: Answer): void => {
        const { events, dropped, isSingle } = batch;

        if (status >= 200 && status < 300) {
            delivered += events.length;
            lane.failures = 0;
            if (!isSingle) lane.support = 'batch';

            return;
        }

        if (!isTemporary(status)) {
            lane.failures = 0;
            if (!isSingle && (status === 400 || status === 413)) {
                // A server that does not take batches, or not such big ones, takes single events.
                lane.support = 'single';
                putBack(lane, batch);

                return;
            }
            lane.dropped = addDropped(lane.dropped, dropped);
            giveUp(lane, 'refused', events.length);

            return;
        }

        lane.failures += 1;
        lane.heldUntil = Date.now() + retryAfterMs;
        // Attempts made offline are free.
        if (!page.isOffline()) batch.attempts += 1;
        // A server without batches does not notice that it gets an event for the second time.
        if (!isSingle && batch.attempts < MAX_ATTEMPTS) {
            lane.pending = batch;

            return;
        }
        lane.dropped = addDropped(lane.dropped, dropped);
        giveUp(lane, 'undelivered', events.length);
    };

    const sendNext = async (lane: Lane): Promise<void> => {
        if (isStopped || lane.isSending) return;
        clearTimer(lane);

        const batch = lane.pending ?? takeBatch(lane, lane.support === 'single');

        if (!batch) return;
        lane.pending = batch;
        lane.isSending = true;

        const answer = await page
            .post(lane.endpoint, batch.body)
            .catch((): Answer => ({ status: NO_ANSWER }));

        lane.isSending = false;
        lane.pending = undefined;
        settle(lane, batch, answer);
        proceed(lane);
    };

    /** Sends now, after a while or after a pause, whichever this endpoint is due. */
    const proceed = (lane: Lane): void => {
        const isEmpty = lane.waiting.length === 0 && !lane.pending;

        if (isStopped || lane.isSending || isEmpty) return;

        const isDue = lane.support === 'single' || lane.waiting.length >= maxEvents;

        if (isDue && lane.failures === 0) return void sendNext(lane);
        if (lane.timer !== undefined) return;
        lane.timer = setTimeout(
            () => void sendNext(lane),
            // The pause comes on top of what the server asked for: it told all pages the same.
            lane.failures > 0 ? pauseAfter(lane.failures) + holdLeft(lane) : flushInterval,
        );
    };

    /** The page may be gone in a moment: everything goes to the browser at once, without an answer. */
    const handOver = (lane: Lane): void => {
        if (page.isOffline()) {
            // A beacon would be lost for certain; a request that fails stays in the queue, for a page
            // that comes back.
            if (lane.failures === 0) void sendNext(lane);

            return;
        }

        const isBatch = lane.support === 'batch';

        clearTimer(lane);
        if (lane.pending && !lane.isSending && !isBatch) {
            putBack(lane, lane.pending);
            lane.pending = undefined;
        }

        for (;;) {
            const unanswered = lane.isSending ? undefined : lane.pending;
            // Until the server has shown that it takes batches: a refusal would not be seen any more.
            const batch = unanswered ?? takeBatch(lane, !isBatch);

            if (!batch) return;
            if (!page.beacon(lane.endpoint, batch.body)) {
                if (!unanswered) putBack(lane, batch);
                if (lane.failures === 0) return void sendNext(lane);

                return proceed(lane);
            }
            if (unanswered) lane.pending = undefined;
            unconfirmed += batch.events.length;
        }
    };

    const flush = (): void => lanes.forEach(handOver);

    const transport: Transport = (endpoint, body) => {
        if (isStopped) return;

        const lane = lanes.get(endpoint) ?? createLane(endpoint);
        const bytes = encoder.encode(body).length;

        lanes.set(endpoint, lane);
        if (HEADER_BYTES + bytes + 1 > maxBytes) return giveUp(lane, 'oversize', 1);
        if (lane.waiting.length >= Math.max(1, maxQueue)) {
            lane.waiting.shift();
            giveUp(lane, 'overflow', 1);
        }
        lane.waiting.push({ body, bytes });
        // CLS and INP are final when the page is hidden, and may come after `flush` was called for it.
        if (page.isHidden()) return handOver(lane);
        proceed(lane);
    };

    const stopListening = page.listen({
        onLeave: flush,
        onOnline: () =>
            lanes.forEach((lane) => {
                if (holdLeft(lane) === 0) void sendNext(lane);
            }),
    });

    return {
        transport,
        isSampled: true,
        flush,
        stats: () => {
            const waiting = [...lanes.values()].reduce(
                (sum, lane) => sum + lane.waiting.length + (lane.pending?.events.length ?? 0),
                0,
            );

            return { waiting, delivered, unconfirmed, dropped: { ...totals } };
        },
        stop: () => {
            flush();
            isStopped = true;
            lanes.forEach(clearTimer);
            stopListening();
        },
    };
};

/** On the server, and in a page load that is not in the sample: nothing is queued or listened to. */
const createSilentDelivery = (): Delivery => ({
    transport: () => undefined,
    isSampled: false,
    flush: () => undefined,
    stats: () => ({
        waiting: 0,
        delivered: 0,
        unconfirmed: 0,
        dropped: { overflow: 0, oversize: 0, refused: 0, undelivered: 0 },
    }),
    stop: () => undefined,
});

/**
 * A queue for the reporters of a page: `transport: delivery.transport` on each of them. Create it once
 * and share it, so that they have one sampling decision. The handlers of the server need `batch: true`;
 * with others it sends the events one by one.
 *
 * @example `const { transport } = createDelivery({ sampleRate: 0.1 });`
 */
export const createDelivery = (options: DeliveryOptions = {}): Delivery => {
    const { sampleRate = 1, rememberSampling = false } = options;

    return isServerRuntime() || !decideSampling(sampleRate, rememberSampling)
        ? createSilentDelivery()
        : createDeliveryIn(createBrowserPage(), options);
};
