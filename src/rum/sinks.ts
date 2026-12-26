// Between the handlers and the storages: each storage (a sink) has a queue of its own, bounded, and gets
// batches of checked events. A slow or broken storage holds up neither the pages nor the other storages;
// what finds no room is counted. Edge-safe, no dependency, and no storage is required.
//
// Numbers of real users, of a lab and of scripted visits never meet: each event carries its environment,
// and those of a stand or of a developer are left out unless asked for.

import { num } from '../shared/decode.ts';
import { isRecord, waitWithTimeout } from '../shared/utils.ts';
import { MAX_ATTEMPTS, pauseAfter } from './backoff.ts';
import type { DropReason } from './batch.ts';
import { sanitizePath } from './context.ts';
import {
    cleanContext,
    COLLECTED,
    createRandomId,
    parseEnvelope,
    type RumEnvelope,
    type RumEnvironment,
    toRouteTemplate,
} from './envelope.ts';
import { LONGEST_TIMER_MS } from './guard.ts';
import type { ClientLogEntry, DroppedEvents, TimingMetric, VitalMetric } from './server.ts';

/** An error as a number: where it happened. Its message and stack are for logs, not for a sink. */
export interface ErrorMetric extends Partial<RumEnvelope> {
    path: string;
    /** Only the tag `env`. */
    context?: Record<string, string>;
}

interface MetricEventBase {
    /** Of the envelope, else `defaultEnvironment`. Keep the numbers of each one apart. */
    environment: RumEnvironment;
    /** Milliseconds since 1970, by the clock of this server. */
    receivedAt: number;
}

/** What a sink gets. All sinks share the objects: read them, do not change them. */
export type MetricEvent = MetricEventBase &
    (
        | { kind: 'vital'; data: VitalMetric }
        | { kind: 'timing'; data: TimingMetric }
        | { kind: 'error'; data: ErrorMetric }
        /** What a page gave up before this server got it. */
        | { kind: 'dropped'; data: DroppedEvents }
    );

export interface MetricBatch {
    /** Random, and the same when the batch is written again: a storage can tell a repeat by it. */
    id: string;
    events: readonly MetricEvent[];
}

export interface SinkWriteResult {
    /** Events of the batch that the storage turned away for good. They are not written again. */
    refused: number;
}

/**
 * A storage for metrics: Prometheus is one (`createPrometheusSink`), and yours is an object with a name
 * and `write`.
 */
export interface MetricsSink {
    /** For the counts and for `onError`. Each sink of a pipeline has its own. */
    name: string;
    /**
     * Stores a batch. Throw or reject and the same batch comes again after a pause. There is one call at
     * a time, so stop when the signal says that the time is over: a call that goes on holds up its queue.
     */
    write: (
        batch: MetricBatch,
        options: { signal: AbortSignal },
    ) => void | SinkWriteResult | Promise<void | SinkWriteResult>;
    /** In place of the `flushInterval` of the pipeline. 0: each event at once, for a sink in memory. */
    flushInterval?: number;
    /** Called once, with a way to read the counts of all sinks, for a sink that shows them. */
    attach?: (readStats: () => PipelineStats) => void;
}

/** Counts of events since the start. */
export interface SinkStats {
    sink: string;
    /** In the queue or being written. */
    waiting: number;
    written: number;
    /**
     * `overflow`: the queue was full. `undelivered`: given up after the last attempt, or left when the
     * pipeline was stopped. `refused`: the storage turned them away.
     */
    dropped: Record<Exclude<DropReason, 'oversize'>, number>;
}

export interface PipelineStats {
    /** Events for no sink, by environment: not in `collect`, or `unknown` without an envelope. */
    skipped: Partial<Record<RumEnvironment | 'unknown', number>>;
    sinks: SinkStats[];
}

export interface SinkFailure {
    sink: string;
    error: unknown;
    /** Events of the batch. */
    events: number;
    /** False: that was the last attempt, and the batch is given up. */
    willRetry: boolean;
}

export interface MetricsPipelineOptions {
    sinks: readonly MetricsSink[];
    /**
     * Environments whose events are stored. Default: `production`, `lab` and `synthetic`, so nothing of a
     * stand or of a developer's computer.
     */
    collect?: readonly RumEnvironment[];
    /**
     * What events without an envelope count as. Default: they are left out and counted as `unknown`,
     * because nobody knows whether they came from real users.
     */
    defaultEnvironment?: RumEnvironment;
    /** Events that may wait for one sink; the oldest gives way to a new one. Default 10 000. */
    maxQueue?: number;
    /** Events in one batch. Default 500. */
    maxBatch?: number;
    /** How long an event waits for others, in milliseconds. Default 5000. */
    flushInterval?: number;
    /** Milliseconds one write may take before its signal is aborted. Default 10 000. */
    timeout?: number;
    /** After that many failed attempts a batch is given up. Default 8, some eight minutes. */
    maxAttempts?: number;
    /** For your log: a write failed. */
    onError?: (failure: SinkFailure) => void;
}

export interface MetricsPipeline {
    /** For `onMetric`. Like the others it never waits and never throws. */
    recordVital: (metric: VitalMetric) => void;
    /** For `onTiming`. */
    recordTiming: (timing: TimingMetric) => void;
    /** For `onLog`, next to your log: only where the error happened goes to the sinks. */
    recordError: (entry: Pick<ClientLogEntry, 'fields'>) => void;
    /** For `onDropped`. */
    recordDropped: (dropped: DroppedEvents) => void;
    stats: () => PipelineStats;
    /**
     * Writes what waits now, batch after batch until one fails, also during a pause. It never rejects.
     * Where a process sleeps between requests, give it to `waitUntil`.
     */
    flush: () => Promise<void>;
    /** Takes no more events, writes what waits for at most `timeout`, and gives up the rest. */
    stop: () => Promise<void>;
}

interface PendingBatch extends MetricBatch {
    attempts: number;
}

/** The queue of one sink: a broken one does not hold up the others. */
interface SinkQueue {
    sink: MetricsSink;
    waiting: MetricEvent[];
    /** Being written, or before its next attempt. */
    pending: PendingBatch | undefined;
    isRunning: boolean;
    /** Resolves when the present run is over. */
    run: Promise<void>;
    /** In a row. While there are any, nothing is written before the pause is over. */
    failures: number;
    abort: AbortController | undefined;
    timer: ReturnType<typeof setTimeout> | undefined;
    written: number;
    dropped: SinkStats['dropped'];
}

const createSinkQueue = (sink: MetricsSink): SinkQueue => ({
    sink,
    waiting: [],
    pending: undefined,
    isRunning: false,
    run: Promise.resolve(),
    failures: 0,
    abort: undefined,
    timer: undefined,
    written: 0,
    dropped: { overflow: 0, undelivered: 0, refused: 0 },
});

const waitingIn = ({ waiting, pending }: SinkQueue): number =>
    waiting.length + (pending?.events.length ?? 0);

/** A sink is someone else's code: what it answers is read as data from outside. */
const refusedOf = (result: unknown, size: number): number => {
    const refused = isRecord(result) ? (num(result.refused) ?? 0) : 0;

    return Math.min(size, Math.max(0, Math.floor(refused)));
};

/** A report without an envelope may have any path in it, a query too. */
const errorMetricOf = (fields: Record<string, unknown>): ErrorMetric => {
    const { path, context } = fields;
    const envelope = parseEnvelope(fields) ?? {};
    const env = isRecord(context) && typeof context.env === 'string' ? context.env : undefined;
    const tags = env ? cleanContext({ env }) : undefined;

    return {
        path: sanitizePath(typeof path === 'string' ? toRouteTemplate(path) : '/'),
        ...(tags ? { context: tags } : {}),
        ...envelope,
    };
};

const requireAtLeast = (least: number, limits: Record<string, number>): void => {
    for (const [name, value] of Object.entries(limits)) {
        if (value >= least) continue;
        throw new Error(`createMetricsPipeline: \`${name}\` must be at least ${least}`);
    }
};

const requireNames = (sinks: readonly MetricsSink[]): void => {
    const names = sinks.map(({ name }) => name);

    if (names.length > 0 && names.every(Boolean) && new Set(names).size === names.length) return;
    throw new Error('createMetricsPipeline: `sinks` needs at least one, each with its own `name`');
};

/**
 * Takes the checked events of the handlers to one or more storages.
 *
 * @example
 * const prometheus = createPrometheusSink();
 * const metrics = createMetricsPipeline({ sinks: [prometheus] });
 * export const POST = createVitalsHandler({ onMetric: metrics.recordVital });
 */
export const createMetricsPipeline = ({
    sinks,
    collect = COLLECTED,
    defaultEnvironment,
    maxQueue = 10_000,
    maxBatch = 500,
    flushInterval = 5000,
    timeout = 10_000,
    maxAttempts = MAX_ATTEMPTS,
    onError,
}: MetricsPipelineOptions): MetricsPipeline => {
    requireNames(sinks);
    requireAtLeast(1, { maxQueue, maxBatch, timeout, maxAttempts });
    requireAtLeast(0, { flushInterval });

    const queues = sinks.map(createSinkQueue);
    const skipped: PipelineStats['skipped'] = {};
    const timeLimit = Math.min(timeout, LONGEST_TIMER_MS);
    let isStopped = false;
    let isClosed = false;
    let closing: Promise<void> | undefined;

    const clearQueueTimer = (queue: SinkQueue): void => {
        clearTimeout(queue.timer);
        queue.timer = undefined;
    };

    const tellError = (failure: SinkFailure): void => {
        try {
            onError?.(failure);
        } catch {
            // A log that fails must not stop the queue.
        }
    };

    const takeBatch = ({ waiting }: SinkQueue): PendingBatch | undefined =>
        waiting.length === 0
            ? undefined
            : { id: createRandomId(), events: waiting.splice(0, maxBatch), attempts: 0 };

    const noteFailure = (queue: SinkQueue, batch: PendingBatch, error: unknown): void => {
        const events = batch.events.length;

        queue.failures += 1;
        batch.attempts += 1;

        const willRetry = batch.attempts < maxAttempts && !isStopped;

        if (batch.attempts >= maxAttempts) {
            queue.pending = undefined;
            queue.dropped.undelivered += events;
        }
        tellError({ sink: queue.sink.name, error, events, willRetry });
    };

    /** One attempt. False: it failed, or the pipeline was closed meanwhile. */
    const writeOnce = async (queue: SinkQueue, batch: PendingBatch): Promise<boolean> => {
        const abort = new AbortController();
        const timer = setTimeout(
            () => abort.abort(new Error(`it took longer than ${timeLimit} ms`)),
            timeLimit,
        );

        queue.abort = abort;
        try {
            const { id, events } = batch;
            const result = await queue.sink.write({ id, events }, { signal: abort.signal });

            if (isClosed) return false;

            // Late but stored: it counts as written, so it is not written twice.
            const refused = refusedOf(result, events.length);

            queue.pending = undefined;
            queue.failures = 0;
            queue.dropped.refused += refused;
            queue.written += events.length - refused;

            return true;
        } catch (error) {
            if (!isClosed) noteFailure(queue, batch, error);

            return false;
        } finally {
            clearTimeout(timer);
        }
    };

    const isDue = ({ sink, waiting }: SinkQueue): boolean =>
        waiting.length >= ((sink.flushInterval ?? flushInterval) === 0 ? 1 : maxBatch);

    /** Batch after batch while more is due; with `atLeast`, until that many events have been tried. */
    const work = async (queue: SinkQueue, atLeast: number): Promise<void> => {
        let left = atLeast;

        for (;;) {
            const batch = queue.pending ?? takeBatch(queue);

            if (!batch) return;
            queue.pending = batch;
            left -= batch.events.length;
            if (!(await writeOnce(queue, batch))) return;
            if (left <= 0 && !isDue(queue)) return;
        }
    };

    const start = (queue: SinkQueue, atLeast = 0): Promise<void> => {
        clearQueueTimer(queue);
        // Before the first write: a sink that records something itself must not start a second run.
        queue.isRunning = true;
        queue.run = work(queue, atLeast).then(() => {
            queue.isRunning = false;
            schedule(queue);
        });

        return queue.run;
    };

    /** Writes now, after a while or after a pause, whichever this sink is due. */
    const schedule = (queue: SinkQueue): void => {
        if (isStopped || queue.isRunning || waitingIn(queue) === 0) return;
        if (queue.failures === 0 && isDue(queue)) return void start(queue);
        if (queue.timer !== undefined) return;

        const pause =
            queue.failures > 0
                ? pauseAfter(queue.failures)
                : Math.min(LONGEST_TIMER_MS, queue.sink.flushInterval ?? flushInterval);

        queue.timer = setTimeout(() => void start(queue), pause);
    };

    const enqueue = (queue: SinkQueue, event: MetricEvent): void => {
        if (isStopped) {
            queue.dropped.undelivered += 1;

            return;
        }
        if (queue.waiting.length >= maxQueue) {
            queue.waiting.shift();
            queue.dropped.overflow += 1;
        }
        queue.waiting.push(event);
        schedule(queue);
    };

    /** The environment an event is stored under, or undefined: it is not stored. */
    const environmentFor = (given: RumEnvironment | undefined): RumEnvironment | undefined => {
        const environment = given ?? defaultEnvironment;

        return environment && collect.includes(environment) ? environment : undefined;
    };

    const record = (
        given: RumEnvironment | undefined,
        toEvent: (base: MetricEventBase) => MetricEvent,
    ): void => {
        const environment = environmentFor(given);

        if (!environment) {
            const key = given ?? defaultEnvironment ?? 'unknown';

            skipped[key] = (skipped[key] ?? 0) + 1;

            return;
        }

        const event = toEvent({ environment, receivedAt: Date.now() });

        for (const queue of queues) enqueue(queue, event);
    };

    const flushQueue = async (queue: SinkQueue): Promise<void> => {
        // Another flush may have started a run of its own meanwhile.
        while (queue.isRunning) await queue.run;

        const count = waitingIn(queue);

        if (count > 0) await start(queue, count);
    };

    const flush = async (): Promise<void> => {
        await Promise.all(queues.map(flushQueue));
    };

    const stats = (): PipelineStats => ({
        skipped: { ...skipped },
        sinks: queues.map((queue) => ({
            sink: queue.sink.name,
            waiting: waitingIn(queue),
            written: queue.written,
            dropped: { ...queue.dropped },
        })),
    });

    const close = (queue: SinkQueue): void => {
        queue.dropped.undelivered += waitingIn(queue);
        queue.waiting = [];
        queue.pending = undefined;
        queue.abort?.abort(new Error('the pipeline was stopped'));
    };

    const shutDown = async (): Promise<void> => {
        await waitWithTimeout(flush(), timeLimit);
        isClosed = true;
        queues.forEach(close);
    };

    const stop = (): Promise<void> => {
        isStopped = true;
        closing ??= shutDown();

        return closing;
    };

    for (const { attach } of sinks) attach?.(stats);

    return {
        recordVital: (data) =>
            record(data.environment, (base) => ({ ...base, kind: 'vital', data })),
        recordTiming: (data) =>
            record(data.environment, (base) => ({ ...base, kind: 'timing', data })),
        recordError: ({ fields }) => {
            const data = errorMetricOf(fields);

            record(data.environment, (base) => ({ ...base, kind: 'error', data }));
        },
        recordDropped: (data) => {
            // Not an event of its own: without an environment to store it under there is nothing to count.
            if (!environmentFor(data.environment)) return;
            record(data.environment, (base) => ({ ...base, kind: 'dropped', data }));
        },
        stats,
        flush,
        stop,
    };
};
