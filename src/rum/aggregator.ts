// Edge-safe, zero-dependency RUM aggregator (bounded ring buffer) and Prometheus text exporter.

import type { MetricName } from '../shared/thresholds.ts';
import { isRecord } from '../shared/utils.ts';
import { DROP_REASONS } from './batch.ts';
import { parseEnvelope } from './envelope.ts';
import { bucketOf, type HistogramBuckets, histogramBounds } from './histogram.ts';
import { createReleaseLimit } from './releases.ts';
import {
    createReport,
    createTally,
    type DroppedCounter,
    type ErrorCounter,
    overflowOf,
    type RumReport,
    type SeriesOverflow,
    type SeriesPlace,
    type Tally,
    type TimingTotals,
    type UnsupportedCounter,
    type VitalTotals,
} from './report.ts';
import type { ClientLogEntry, DroppedEvents, TimingMetric, VitalMetric } from './server.ts';

export interface RumAggregatorOptions {
    /** Maximum samples retained per (name, path, env, environment, release) series for quantile estimation. Default: 1000. */
    maxSamplesPerSeries?: number;
    /** Maximum distinct series per metric family to guard against cardinality explosions. Default: 200. */
    maxSeries?: number;
    /**
     * Adds to `snapshot()` and `/metrics` what can be added up over several servers: the sum of the
     * values and the number of good ones; and how many events found no room under `maxSeries`.
     * Default true.
     */
    totals?: boolean;
    /**
     * Counts the values of vitals and timings by buckets as well, for a p75 over several servers:
     * `estimateQuantile` finds it from their reports with an error of 4.4% at most, Prometheus from
     * `_bucket` in `/metrics`. That is about 130 lines there for each series. Default false.
     */
    histogram?: boolean;
    /**
     * Maximum distinct paths. The events of any further one are counted under the path `other`, so that
     * numbers for all pages together stay whole. Default: no limit but `maxSeries`.
     */
    maxPaths?: number;
    /**
     * Keeps the numbers of each release apart, for this many of them, those with the most events lately.
     * The others are counted together under the release `other`, so that totals stay whole. A new release
     * takes the place of the quietest one once it has twice as many events; the series of that one are
     * removed. It needs `release` in the envelope of the reporters. Default 0: releases are not told apart.
     */
    maxReleases?: number;
    /**
     * Also counts by stretches of time of this length, for `windows()`. They start at multiples of it
     * since 1970, so those of several servers match. Default: no windows.
     */
    windowMs?: number;
    /** With `windowMs`: how many of the last windows are kept, the open one included. Default 24. */
    maxWindows?: number;
}

/** Where the events of paths and releases without room go. A path of a page starts with a slash. */
const OTHER = 'other';

export interface VitalSummary extends SeriesPlace {
    name: MetricName;
    count: number;
    goodRate: number;
    p50: number;
    p75: number;
    p95: number;
    /** Not with `totals: false` unless there is a `histogram`. */
    sum?: number;
    /** Events rated good. Not with `totals: false`. */
    good?: number;
    /** Only with `histogram`. */
    buckets?: HistogramBuckets;
}

export interface TimingSummary extends SeriesPlace {
    name: string;
    count: number;
    p50: number;
    p75: number;
    p95: number;
    /** Not with `totals: false` unless there is a `histogram`. */
    sum?: number;
    /** Only with `histogram`. */
    buckets?: HistogramBuckets;
}

export interface RumSnapshot {
    vitals: VitalSummary[];
    timings: TimingSummary[];
    errors: ErrorCounter[];
    /** Only when an event with an envelope named one. */
    unsupported?: UnsupportedCounter[];
    /** Only when a queue of a page (`createDelivery`) told that it gave up events. */
    dropped?: DroppedCounter[];
    /** Not with `totals: false`. */
    overflow?: SeriesOverflow;
}

export interface RumAggregator {
    recordVital(metric: VitalMetric): void;
    recordTiming(timing: TimingMetric): void;
    recordError(entry: Pick<ClientLogEntry, 'fields'>): void;
    /** For `onDropped` of the handlers. */
    recordDropped(dropped: DroppedEvents): void;
    snapshot(): RumSnapshot;
    /** Counts and sums since the first event, to add to those of other servers with `mergeReports`. */
    report(): RumReport;
    /**
     * The same by windows of `windowMs`, the oldest first. The last one may still be open: its `to` is
     * later than now. Windows without events are not in the list; without `windowMs` it is empty.
     */
    windows(): RumReport[];
    reset(): void;
}

/** The last values of a series. */
interface SampleBuffer {
    samples: number[];
    cursor: number;
}

const pushSample = (buffer: SampleBuffer, value: number, limit: number): void => {
    if (buffer.samples.length < limit) {
        buffer.samples.push(value);

        return;
    }
    buffer.samples[buffer.cursor] = value;
    buffer.cursor = (buffer.cursor + 1) % limit;
};

const quantile = (sorted: readonly number[], q: number): number => {
    if (sorted.length === 0) return 0;

    const index = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1);

    return sorted[Math.max(0, index)] ?? 0;
};

const summarizeQuantiles = (samples: readonly number[]) => {
    const sorted = [...samples].sort((a, b) => a - b);

    return {
        p50: quantile(sorted, 0.5),
        p75: quantile(sorted, 0.75),
        p95: quantile(sorted, 0.95),
    };
};

const seriesPlaceOf = ({
    path,
    context,
    runtime,
    environment,
    release,
}: Pick<VitalMetric, 'path' | 'context' | 'runtime' | 'environment' | 'release'>): SeriesPlace => ({
    path,
    env: context?.env ?? runtime ?? 'unknown',
    ...(environment ? { environment } : {}),
    ...(release ? { release } : {}),
});

const extractErrorPlace = (fields: Record<string, unknown>): SeriesPlace => {
    const path = typeof fields.path === 'string' && fields.path ? fields.path : '/';
    const ctx = isRecord(fields.context) ? fields.context : undefined;
    // A report without an envelope may have fields of its own under the same names.
    const envelope = parseEnvelope(fields);
    const env = typeof ctx?.env === 'string' && ctx.env ? ctx.env : envelope?.runtime;

    return {
        path,
        env: env ?? 'unknown',
        ...(envelope ? { environment: envelope.environment } : {}),
        ...(envelope?.release ? { release: envelope.release } : {}),
    };
};

/** The first paths keep their names; the others share one. */
const createPathLimit = (maxPaths: number): ((path: string) => string) => {
    const known = new Set<string>();

    return (path) => {
        if (known.has(path)) return path;
        if (known.size >= maxPaths) return OTHER;
        if (maxPaths !== Infinity) known.add(path);

        return path;
    };
};

/** Counters and the paths that have names in them. */
interface Period {
    tally: Tally;
    limitPath: (path: string) => string;
}

const isAtLeastOne = (value: number): boolean => Number.isFinite(value) && value >= 1;

/** Creates a bounded in-memory RUM aggregator with p50/p75/p95 and goodRate calculations. */
export const createRumAggregator = ({
    maxSamplesPerSeries = 1000,
    maxSeries = 200,
    totals = true,
    histogram = false,
    maxPaths = Infinity,
    maxReleases = 0,
    windowMs,
    maxWindows = 24,
}: RumAggregatorOptions = {}): RumAggregator => {
    if (windowMs !== undefined && !(isAtLeastOne(windowMs) && isAtLeastOne(maxWindows))) {
        throw new Error('createRumAggregator: `windowMs` and `maxWindows` must be at least 1');
    }

    const createPeriod = (): Period => ({
        tally: createTally(maxSeries),
        limitPath: createPathLimit(maxPaths),
    });

    let whole = createPeriod();
    let startedAt: number | undefined;
    /** By the start of the window. */
    const windowsByStart = new Map<number, Period>();
    let releases = createReleaseLimit(maxReleases);
    const buffers = new WeakMap<VitalTotals | TimingTotals, SampleBuffer>();

    /** A server with a clock set back still counts, in the window of that time. */
    const dropOldWindows = (size: number, now: number): void => {
        for (const start of windowsByStart.keys()) {
            if (start + size * maxWindows <= now) windowsByStart.delete(start);
        }
    };

    const windowAt = (size: number, now: number): Period => {
        const start = Math.floor(now / size) * size;
        const existing = windowsByStart.get(start);

        if (existing) return existing;

        const created = createPeriod();

        windowsByStart.set(start, created);
        dropOldWindows(size, now);

        return created;
    };

    /** The counters an event goes to now. */
    const openPeriods = (): Period[] => {
        const now = Date.now();

        startedAt ??= now;

        return windowMs === undefined ? [whole] : [whole, windowAt(windowMs, now)];
    };

    /** Windows are not touched: an old release leaves with them. */
    const removeRelease = (release: string): void => {
        const { vitals, timings, errors } = whole.tally;

        for (const family of [vitals, timings, errors]) {
            family.remove((series) => series.release === release);
        }
    };

    /** The place with its release only when releases are told apart. */
    const placeOf = ({ release, ...place }: SeriesPlace): SeriesPlace => {
        if (release === undefined || maxReleases < 1) return place;

        const { hasPlace, removed } = releases.note(release, Date.now());

        if (removed !== undefined) removeRelease(removed);

        return { ...place, release: hasPlace ? release : OTHER };
    };

    const keepSample = (series: VitalTotals | TimingTotals | undefined, value: number): void => {
        if (!series) return;

        const buffer = buffers.get(series) ?? { samples: [], cursor: 0 };

        buffers.set(series, buffer);
        pushSample(buffer, value, maxSamplesPerSeries);
    };

    const bucketsOf = (name: string, value: number) =>
        histogram ? { buckets: bucketOf(name, value) } : {};

    /** What a snapshot shows of the counts that can be added up. */
    const addableOf = (sum: number, buckets: HistogramBuckets | undefined) => ({
        ...(totals || histogram ? { sum } : {}),
        ...(buckets ? { buckets: { ...buckets } } : {}),
    });

    const recordVital = (metric: VitalMetric): void => {
        const place = placeOf(seriesPlaceOf(metric));
        const { path, release: _release, ...browser } = place;
        const good = metric.rating === 'good' ? 1 : 0;
        const buckets = bucketsOf(metric.name, metric.value);

        for (const period of openPeriods()) {
            const { tally, limitPath } = period;

            for (const name of metric.unsupported ?? []) {
                tally.unsupported.add({ name, ...browser, count: 1 });
            }

            const series = tally.vitals.add({
                name: metric.name,
                ...place,
                path: limitPath(path),
                count: 1,
                sum: metric.value,
                good,
                ...buckets,
            });

            if (period === whole) keepSample(series, metric.value);
        }
    };

    const recordTiming = (timing: TimingMetric): void => {
        const place = placeOf(seriesPlaceOf(timing));
        const buckets = bucketsOf(timing.name, timing.duration);

        for (const period of openPeriods()) {
            const series = period.tally.timings.add({
                name: timing.name,
                ...place,
                path: period.limitPath(place.path),
                count: 1,
                sum: timing.duration,
                ...buckets,
            });

            if (period === whole) keepSample(series, timing.duration);
        }
    };

    const recordError = (entry: Pick<ClientLogEntry, 'fields'>): void => {
        const place = placeOf(extractErrorPlace(entry.fields));

        for (const { tally, limitPath } of openPeriods()) {
            tally.errors.add({ ...place, path: limitPath(place.path), count: 1 });
        }
    };

    const recordDropped = ({ counts, runtime, environment }: DroppedEvents): void => {
        const place = { env: runtime ?? 'unknown', ...(environment ? { environment } : {}) };

        for (const reason of DROP_REASONS) {
            const count = counts[reason] ?? 0;

            if (count === 0) continue;
            for (const { tally } of openPeriods()) tally.dropped.add({ reason, ...place, count });
        }
    };

    const samplesOf = (series: VitalTotals | TimingTotals): readonly number[] =>
        buffers.get(series)?.samples ?? [];

    const snapshot = (): RumSnapshot => {
        const { tally } = whole;
        const unsupported = tally.unsupported.list();
        const dropped = tally.dropped.list();

        return {
            vitals: Array.from(tally.vitals.values(), (series) => {
                const { count, sum, good, buckets, ...labels } = series;

                return {
                    ...labels,
                    count,
                    goodRate: Math.round((good / count) * 1000) / 1000,
                    ...summarizeQuantiles(samplesOf(series)),
                    ...addableOf(sum, buckets),
                    ...(totals ? { good } : {}),
                };
            }),
            timings: Array.from(tally.timings.values(), (series) => {
                const { count, sum, buckets, ...labels } = series;

                return {
                    ...labels,
                    count,
                    ...summarizeQuantiles(samplesOf(series)),
                    ...addableOf(sum, buckets),
                };
            }),
            errors: tally.errors.list(),
            ...(unsupported.length > 0 ? { unsupported } : {}),
            ...(dropped.length > 0 ? { dropped } : {}),
            ...(totals ? { overflow: overflowOf(tally) } : {}),
        };
    };

    const report = (): RumReport => {
        const now = Date.now();

        return createReport(whole.tally, startedAt ?? now, now);
    };

    const windows = (): RumReport[] => {
        if (windowMs === undefined) return [];

        dropOldWindows(windowMs, Date.now());

        return [...windowsByStart]
            .sort(([a], [b]) => a - b)
            .map(([start, { tally }]) => createReport(tally, start, start + windowMs));
    };

    const reset = (): void => {
        whole = createPeriod();
        startedAt = undefined;
        windowsByStart.clear();
        releases = createReleaseLimit(maxReleases);
    };

    return {
        recordVital,
        recordTiming,
        recordError,
        recordDropped,
        snapshot,
        report,
        windows,
        reset,
    };
};

/** Escapes a Prometheus label value per the exposition text format spec. */
export const escapePromLabel = (value: string): string =>
    value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

export const formatLabels = (labels: Record<string, string>): string =>
    `{${Object.entries(labels)
        .map(([k, v]) => `${k}="${escapePromLabel(v)}"`)
        .join(',')}}`;

/** Labels only for the events that have them, so that series of others keep their labels. */
const envelopeLabels = ({
    environment,
    release,
}: Pick<SeriesPlace, 'environment' | 'release'>) => ({
    ...(environment ? { environment } : {}),
    ...(release ? { release } : {}),
});

interface QuantileEntry extends SeriesPlace {
    name: string;
    p50: number;
    p75: number;
    p95: number;
}

const pushQuantileMetric = (
    lines: string[],
    metricName: string,
    help: string,
    entries: readonly QuantileEntry[],
): void => {
    lines.push(`# HELP ${metricName} ${help}`);
    lines.push(`# TYPE ${metricName} gauge`);
    for (const entry of entries) {
        for (const [q, val] of [
            ['0.5', entry.p50],
            ['0.75', entry.p75],
            ['0.95', entry.p95],
        ] as const) {
            lines.push(
                `${metricName}${formatLabels({ name: entry.name, path: entry.path, env: entry.env, ...envelopeLabels(entry), quantile: q })} ${val}`,
            );
        }
    }
};

interface TotalsEntry extends SeriesPlace {
    name: string;
    count: number;
    sum?: number;
    buckets?: HistogramBuckets;
}

/**
 * Every bound of the metric, the empty ones too: Prometheus adds up servers bound by bound, and one
 * that is missing on a server would make the sum wrong.
 */
const pushBuckets = (
    lines: string[],
    metricName: string,
    { name, count }: TotalsEntry,
    buckets: HistogramBuckets,
    labels: Record<string, string>,
): void => {
    let seen = 0;

    for (const bound of histogramBounds(name)) {
        const le = String(bound);

        seen += buckets[le] ?? 0;
        lines.push(`${metricName}_bucket${formatLabels({ ...labels, le })} ${seen}`);
    }
    lines.push(`${metricName}_bucket${formatLabels({ ...labels, le: '+Inf' })} ${count}`);
};

/**
 * Counters, so unlike the quantiles they can be added up over servers and over time. Nothing for a
 * snapshot without `totals` and `histogram`, one of 0.4.2 too.
 */
const pushTotals = (
    lines: string[],
    metricName: string,
    help: string,
    entries: readonly TotalsEntry[],
): void => {
    const known = entries.filter((entry) => entry.sum !== undefined);

    if (known.length === 0) return;
    lines.push(`# HELP ${metricName} ${help}`);
    lines.push(
        `# TYPE ${metricName} ${known.some(({ buckets }) => buckets) ? 'histogram' : 'summary'}`,
    );
    for (const entry of known) {
        const labelValues = {
            name: entry.name,
            path: entry.path,
            env: entry.env,
            ...envelopeLabels(entry),
        };
        const labels = formatLabels(labelValues);

        if (entry.buckets) pushBuckets(lines, metricName, entry, entry.buckets, labelValues);

        lines.push(`${metricName}_sum${labels} ${entry.sum}`);
        lines.push(`${metricName}_count${labels} ${entry.count}`);
    }
};

/** Renders a `RumSnapshot` into Prometheus exposition format (`version=0.0.4`). */
export const toPrometheusText = (snapshot: RumSnapshot, prefix = 'webview_lens'): string => {
    const lines: string[] = [];

    if (snapshot.vitals.length > 0) {
        lines.push(`# HELP ${prefix}_vital_samples_total Total Web Vital samples received`);
        lines.push(`# TYPE ${prefix}_vital_samples_total counter`);
        for (const v of snapshot.vitals) {
            lines.push(
                `${prefix}_vital_samples_total${formatLabels({ name: v.name, path: v.path, env: v.env, ...envelopeLabels(v) })} ${v.count}`,
            );
        }

        lines.push(`# HELP ${prefix}_vital_good_rate Share of good Web Vitals (0..1)`);
        lines.push(`# TYPE ${prefix}_vital_good_rate gauge`);
        for (const v of snapshot.vitals) {
            lines.push(
                `${prefix}_vital_good_rate${formatLabels({ name: v.name, path: v.path, env: v.env, ...envelopeLabels(v) })} ${v.goodRate}`,
            );
        }

        pushQuantileMetric(
            lines,
            `${prefix}_vital_quantile`,
            'Web Vital quantile value',
            snapshot.vitals,
        );
        pushTotals(
            lines,
            `${prefix}_vital`,
            'Web Vital values: milliseconds, no unit for CLS',
            snapshot.vitals,
        );

        const rated = snapshot.vitals.filter((v) => v.good !== undefined);

        if (rated.length > 0) {
            lines.push(`# HELP ${prefix}_vital_good_total Web Vital samples rated good`);
            lines.push(`# TYPE ${prefix}_vital_good_total counter`);
            for (const v of rated) {
                lines.push(
                    `${prefix}_vital_good_total${formatLabels({ name: v.name, path: v.path, env: v.env, ...envelopeLabels(v) })} ${v.good}`,
                );
            }
        }
    }

    if (snapshot.timings.length > 0) {
        pushQuantileMetric(
            lines,
            `${prefix}_timing_quantile`,
            'Custom timing quantile in milliseconds',
            snapshot.timings,
        );
        pushTotals(lines, `${prefix}_timing`, 'Custom timings in milliseconds', snapshot.timings);
    }

    if (snapshot.errors.length > 0) {
        lines.push(`# HELP ${prefix}_client_errors_total Total client errors received`);
        lines.push(`# TYPE ${prefix}_client_errors_total counter`);
        for (const e of snapshot.errors) {
            lines.push(
                `${prefix}_client_errors_total${formatLabels({ path: e.path, env: e.env, ...envelopeLabels(e) })} ${e.count}`,
            );
        }
    }

    if (snapshot.unsupported && snapshot.unsupported.length > 0) {
        lines.push(
            `# HELP ${prefix}_vital_unsupported_total Page loads whose browser cannot measure the Web Vital`,
        );
        lines.push(`# TYPE ${prefix}_vital_unsupported_total counter`);
        for (const u of snapshot.unsupported) {
            lines.push(
                `${prefix}_vital_unsupported_total${formatLabels({ name: u.name, env: u.env, ...envelopeLabels(u) })} ${u.count}`,
            );
        }
    }

    if (snapshot.dropped && snapshot.dropped.length > 0) {
        lines.push(
            `# HELP ${prefix}_events_dropped_total Events that pages gave up before they were received`,
        );
        lines.push(`# TYPE ${prefix}_events_dropped_total counter`);
        for (const d of snapshot.dropped) {
            lines.push(
                `${prefix}_events_dropped_total${formatLabels({ reason: d.reason, env: d.env, ...envelopeLabels(d) })} ${d.count}`,
            );
        }
    }

    if (snapshot.overflow) {
        lines.push(
            `# HELP ${prefix}_series_overflow_total Events left out of the other numbers: no room for a new series`,
        );
        lines.push(`# TYPE ${prefix}_series_overflow_total counter`);
        for (const [family, count] of Object.entries(snapshot.overflow)) {
            lines.push(`${prefix}_series_overflow_total${formatLabels({ family })} ${count}`);
        }
    }

    if (lines.length === 0) return '';

    return `${lines.join('\n')}\n`;
};

export interface MetricsHandlerOptions {
    prefix?: string;
}

/** The answer to a scrape of Prometheus. */
export const respondToScrape = (request: Request, text: () => string): Response =>
    request.method === 'GET'
        ? new Response(text(), {
              status: 200,
              headers: {
                  'content-type': 'text/plain; version=0.0.4; charset=utf-8',
                  'cache-control': 'no-store',
              },
          })
        : new Response(null, { status: 405, headers: { allow: 'GET' } });

/** Fetch API handler for `GET /metrics` exposing aggregated RUM stats to Prometheus. */
export const createMetricsHandler =
    (
        aggregator: Pick<RumAggregator, 'snapshot'>,
        { prefix = 'webview_lens' }: MetricsHandlerOptions = {},
    ) =>
    async (request: Request): Promise<Response> =>
        respondToScrape(request, () => toPrometheusText(aggregator.snapshot(), prefix));
