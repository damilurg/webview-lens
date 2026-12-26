// What one server knows, in a form that can be added to what another one knows: counts, sums and
// histograms. A p75 is not in it, because the p75 of two servers cannot be found from the p75 of each.
//
// The aggregator adds events with the same code as `mergeReports` adds reports: an event is a series
// with a count of 1.

import type { MetricName } from '../shared/thresholds.ts';
import type { DropReason } from './batch.ts';
import type { RumEnvironment } from './envelope.ts';
import { addBuckets, type HistogramBuckets } from './histogram.ts';

/** Changes when reports of two versions must not be added together. */
export const RUM_REPORT_SCHEMA = 'webview-lens/report-1';

export interface SeriesPlace {
    path: string;
    /** The container: tag `env` of the context, else `runtime` of the envelope, else `unknown`. */
    env: string;
    /** Only for events with an envelope: production, lab and synthetic numbers are never mixed. */
    environment?: RumEnvironment;
    /** Only with `maxReleases`, for events whose envelope names one. */
    release?: string;
}

export interface VitalTotals extends SeriesPlace {
    name: MetricName;
    count: number;
    /** Of the values. With `count` of the same series it gives the mean. */
    sum: number;
    /** Events rated good. `good / count` is the exact share, also after adding. */
    good: number;
    /** Only with `histogram`. For `estimateQuantile`. */
    buckets?: HistogramBuckets;
}

export interface TimingTotals extends SeriesPlace {
    name: string;
    count: number;
    /** Milliseconds. */
    sum: number;
    /** Only with `histogram`. For `estimateQuantile`. */
    buckets?: HistogramBuckets;
}

export interface ErrorCounter extends SeriesPlace {
    count: number;
}

/** Page loads in browsers that cannot measure a Web Vital. It is not a value of 0 and not a good one. */
export interface UnsupportedCounter extends Omit<SeriesPlace, 'path' | 'release'> {
    name: MetricName;
    count: number;
}

/** Events that pages gave up before the server got them: what is missing from the other numbers. */
export interface DroppedCounter extends Omit<SeriesPlace, 'path' | 'release'> {
    reason: DropReason;
    count: number;
}

/** Events that came when their family already had `maxSeries` series: they are in no other number. */
export interface SeriesOverflow {
    vitals: number;
    timings: number;
    errors: number;
    unsupported: number;
    dropped: number;
}

export interface RumReport {
    schema: typeof RUM_REPORT_SCHEMA;
    /** Milliseconds since 1970, by the clock of the server. */
    from: number;
    /** Later than now for a window that is still open. */
    to: number;
    vitals: VitalTotals[];
    timings: TimingTotals[];
    errors: ErrorCounter[];
    unsupported: UnsupportedCounter[];
    dropped: DroppedCounter[];
    overflow: SeriesOverflow;
}

interface SeriesLabels extends Partial<SeriesPlace> {
    name?: string;
    reason?: string;
}

const seriesKeyOf = ({ name, reason, path, env, environment, release }: SeriesLabels): string =>
    [name, reason, path, env, environment, release].join('\0');

/** Any client can post a value near the largest number. Infinity would become `null` in JSON. */
const addValues = (a: number, b: number): number => Math.min(a + b, Number.MAX_VALUE);

const addCount = (into: { count: number }, { count }: { count: number }): void => {
    into.count += count;
};

type WithBuckets = Pick<TimingTotals, 'buckets'>;

/** A histogram of only some of the events would give the quantile of those: then there is none. */
const addHistogram = (into: WithBuckets, { buckets }: WithBuckets): void => {
    if (into.buckets && buckets) {
        addBuckets(into.buckets, buckets);

        return;
    }
    delete into.buckets;
};

const addTiming = (into: TimingTotals, timing: TimingTotals): void => {
    into.count += timing.count;
    into.sum = addValues(into.sum, timing.sum);
    addHistogram(into, timing);
};

const addVital = (into: VitalTotals, vital: VitalTotals): void => {
    addTiming(into, vital);
    into.good += vital.good;
};

const copyOf = <S extends object>(series: S): S => ({ ...series });

const copyWithBuckets = <S extends WithBuckets>(series: S): S => ({
    ...series,
    ...(series.buckets ? { buckets: { ...series.buckets } } : {}),
});

/** The series of one family. */
export interface SeriesFamily<S> {
    /** Adds to the series with the same labels and returns it. undefined: a new one, and no room for it. */
    add: (series: S) => S | undefined;
    /** Copies, in the order the series appeared. */
    list: () => S[];
    /** The series themselves. */
    values: () => Iterable<S>;
    remove: (isUnwanted: (series: S) => boolean) => void;
    overflow: () => number;
}

const createFamily = <S extends SeriesLabels & { count: number }>(
    maxSeries: number,
    addTo: (into: S, series: S) => void,
    copy: (series: S) => S,
): SeriesFamily<S> => {
    const byKey = new Map<string, S>();
    let overflow = 0;

    return {
        add: (series) => {
            const key = seriesKeyOf(series);
            const existing = byKey.get(key);

            if (existing) {
                addTo(existing, series);

                return existing;
            }
            if (byKey.size >= maxSeries) {
                overflow += series.count;

                return undefined;
            }

            const created = copy(series);

            byKey.set(key, created);

            return created;
        },
        list: () => Array.from(byKey.values(), copy),
        values: () => byKey.values(),
        remove: (isUnwanted) => {
            for (const [key, series] of byKey) {
                if (isUnwanted(series)) byKey.delete(key);
            }
        },
        overflow: () => overflow,
    };
};

/** All families of one stretch of time, each with at most `maxSeries` series. */
export interface Tally {
    vitals: SeriesFamily<VitalTotals>;
    timings: SeriesFamily<TimingTotals>;
    errors: SeriesFamily<ErrorCounter>;
    unsupported: SeriesFamily<UnsupportedCounter>;
    dropped: SeriesFamily<DroppedCounter>;
}

export const createTally = (maxSeries: number): Tally => ({
    vitals: createFamily(maxSeries, addVital, copyWithBuckets),
    timings: createFamily(maxSeries, addTiming, copyWithBuckets),
    errors: createFamily<ErrorCounter>(maxSeries, addCount, copyOf),
    unsupported: createFamily<UnsupportedCounter>(maxSeries, addCount, copyOf),
    dropped: createFamily<DroppedCounter>(maxSeries, addCount, copyOf),
});

export const overflowOf = ({
    vitals,
    timings,
    errors,
    unsupported,
    dropped,
}: Tally): SeriesOverflow => ({
    vitals: vitals.overflow(),
    timings: timings.overflow(),
    errors: errors.overflow(),
    unsupported: unsupported.overflow(),
    dropped: dropped.overflow(),
});

export const createReport = (tally: Tally, from: number, to: number): RumReport => ({
    schema: RUM_REPORT_SCHEMA,
    from,
    to,
    vitals: tally.vitals.list(),
    timings: tally.timings.list(),
    errors: tally.errors.list(),
    unsupported: tally.unsupported.list(),
    dropped: tally.dropped.list(),
    overflow: overflowOf(tally),
});

const addAll = <S>(family: SeriesFamily<S>, series: readonly S[]): void => {
    for (const one of series) family.add(one);
};

/**
 * Adds reports of several servers, several windows or both: series with the same labels become one, and
 * no series is left out. The order does not matter. The same report given twice counts twice.
 *
 * Throws for a report of another version, whose numbers may mean something else.
 */
export const mergeReports = (reports: readonly RumReport[]): RumReport => {
    const tally = createTally(Infinity);
    const overflow: SeriesOverflow = overflowOf(tally);
    let from = Infinity;
    let to = 0;

    for (const report of reports) {
        if (report.schema !== RUM_REPORT_SCHEMA) {
            throw new Error(
                `mergeReports: a report must have schema ${RUM_REPORT_SCHEMA}, got ${String(report.schema)}`,
            );
        }

        from = Math.min(from, report.from);
        to = Math.max(to, report.to);
        addAll(tally.vitals, report.vitals);
        addAll(tally.timings, report.timings);
        addAll(tally.errors, report.errors);
        addAll(tally.unsupported, report.unsupported);
        addAll(tally.dropped, report.dropped);
        overflow.vitals += report.overflow.vitals;
        overflow.timings += report.overflow.timings;
        overflow.errors += report.overflow.errors;
        overflow.unsupported += report.overflow.unsupported;
        overflow.dropped += report.overflow.dropped;
    }

    return { ...createReport(tally, Math.min(from, to), to), overflow };
};
