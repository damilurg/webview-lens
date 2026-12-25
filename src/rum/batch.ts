// A batch of RUM events on the wire: what the queue of the page (delivery.ts) sends in one request and
// the handlers of the server read. Pure, no DOM and no Node APIs.
//
// It is a JSON list, a header and then the events, because an older handler refuses a list with 400
// and stores nothing: a client log handler of 0.4.2 would take any object for an error report.

import { type Decoder, num } from '../shared/decode.ts';
import { isRecord } from '../shared/utils.ts';
import { isRandomId } from './envelope.ts';

/** Marks the header of a batch. The number changes only when an older server would misread the list. */
export const RUM_BATCH = 'webview-lens/batch-1';

/**
 * Why the page gave up an event: `overflow` (the queue was full), `oversize` (bigger than a batch),
 * `refused` (the server said no), `undelivered` (no answer after the last attempt).
 */
export type DropReason = 'overflow' | 'oversize' | 'refused' | 'undelivered';

export const DROP_REASONS: readonly DropReason[] = [
    'overflow',
    'oversize',
    'refused',
    'undelivered',
];

export type DroppedCounts = Partial<Record<DropReason, number>>;

export interface RumBatch {
    /** Random, the same when the batch is sent again. */
    batchId: string;
    /** What the page has given up and not told yet. */
    dropped: DroppedCounts;
    /** Not checked yet: each one is read as a single event is. */
    events: unknown[];
}

/** Anyone can post a count, and one page cannot lose more. */
const MAX_DROPPED = 10_000;

/** The sum of two counts of dropped events. */
export const addDropped = (first: DroppedCounts, second: DroppedCounts): DroppedCounts => {
    const sum: DroppedCounts = {};

    for (const reason of DROP_REASONS) {
        const count = (first[reason] ?? 0) + (second[reason] ?? 0);

        if (count > 0) sum[reason] = count;
    }

    return sum;
};

/** The body of a batch. `events` are bodies of single events, JSON already. */
export const encodeBatch = (
    batchId: string,
    dropped: DroppedCounts,
    events: readonly string[],
): string => {
    const header = {
        schema: RUM_BATCH,
        batchId,
        ...(Object.keys(dropped).length > 0 ? { dropped } : {}),
    };

    return `[${[JSON.stringify(header), ...events].join(',')}]`;
};

const droppedOf: Decoder<DroppedCounts> = (input) => {
    if (input === undefined) return {};
    if (!isRecord(input)) return undefined;

    const counts: DroppedCounts = {};

    for (const reason of DROP_REASONS) {
        const count = num(input[reason]) ?? 0;

        if (count >= 1) counts[reason] = Math.min(Math.floor(count), MAX_DROPPED);
    }

    return counts;
};

/** A batch, or undefined for anything else: a single event, a broken list, a later version. */
export const batchOf: Decoder<RumBatch> = (input) => {
    if (!Array.isArray(input)) return undefined;

    const [header, ...events]: unknown[] = input;

    if (!isRecord(header) || header.schema !== RUM_BATCH) return undefined;

    const { batchId } = header;
    const dropped = droppedOf(header.dropped);

    if (!isRandomId(batchId) || dropped === undefined) return undefined;

    return { batchId, dropped, events };
};
