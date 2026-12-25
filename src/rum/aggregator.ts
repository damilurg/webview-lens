// Edge-safe, zero-dependency RUM aggregator (bounded ring buffer) and Prometheus text exporter.

import type { MetricName } from '../shared/thresholds.ts';
import { isRecord } from '../shared/utils.ts';
import { DROP_REASONS, type DropReason } from './batch.ts';
import { parseEnvelope, type RumEnvironment } from './envelope.ts';
import type { ClientLogEntry, DroppedEvents, TimingMetric, VitalMetric } from './server.ts';

export interface RumAggregatorOptions {
    /** Maximum samples retained per (name, path, env, environment) series for quantile estimation. Default: 1000. */
    maxSamplesPerSeries?: number;
    /** Maximum distinct series per metric family to guard against cardinality explosions. Default: 200. */
    maxSeries?: number;
}

interface SeriesPlace {
    path: string;
    /** The container: tag `env` of the context, else `runtime` of the envelope, else `unknown`. */
    env: string;
    /** Only for events with an envelope: production, lab and synthetic numbers are never mixed. */
    environment?: RumEnvironment;
}

export interface VitalSummary extends SeriesPlace {
    name: MetricName;
    count: number;
    goodRate: number;
    p50: number;
    p75: number;
    p95: number;
}

export interface TimingSummary extends SeriesPlace {
    name: string;
    count: number;
    p50: number;
    p75: number;
    p95: number;
}

export interface ErrorCounter extends SeriesPlace {
    count: number;
}

/** Page loads in browsers that cannot measure a Web Vital. It is not a value of 0 and not a good one. */
export interface UnsupportedCounter extends Omit<SeriesPlace, 'path'> {
    name: MetricName;
    count: number;
}

/** Events that pages gave up before the server got them: what is missing from the other numbers. */
export interface DroppedCounter extends Omit<SeriesPlace, 'path'> {
    reason: DropReason;
    count: number;
}

export interface RumSnapshot {
    vitals: VitalSummary[];
    timings: TimingSummary[];
    errors: ErrorCounter[];
    /** Only when an event with an envelope named one. */
    unsupported?: UnsupportedCounter[];
    /** Only when a queue of a page (`createDelivery`) told that it gave up events. */
    dropped?: DroppedCounter[];
}

export interface RumAggregator {
    recordVital(metric: VitalMetric): void;
    recordTiming(timing: TimingMetric): void;
    recordError(entry: Pick<ClientLogEntry, 'fields'>): void;
    /** For `onDropped` of the handlers. */
    recordDropped(dropped: DroppedEvents): void;
    snapshot(): RumSnapshot;
    reset(): void;
}

interface SeriesBuffer<K> {
    meta: K;
    count: number;
    goodCount: number;
    samples: number[];
    cursor: number;
}

const pushSample = <K>(series: SeriesBuffer<K>, value: number, limit: number): void => {
    series.count += 1;
    if (series.samples.length < limit) {
        series.samples.push(value);

        return;
    }
    series.samples[series.cursor] = value;
    series.cursor = (series.cursor + 1) % limit;
};

const quantile = (sorted: readonly number[], q: number): number => {
    if (sorted.length === 0) return 0;

    const index = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1);

    return sorted[Math.max(0, index)] ?? 0;
};

const getOrCreateSeries = <K>(
    store: Map<string, SeriesBuffer<K>>,
    key: string,
    createMeta: () => K,
    maxSeries: number,
): SeriesBuffer<K> | undefined => {
    const existing = store.get(key);

    if (existing) return existing;
    if (store.size >= maxSeries) return undefined;

    const created: SeriesBuffer<K> = {
        meta: createMeta(),
        count: 0,
        goodCount: 0,
        samples: [],
        cursor: 0,
    };

    store.set(key, created);

    return created;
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
}: Pick<VitalMetric, 'path' | 'context' | 'runtime' | 'environment'>): SeriesPlace => ({
    path,
    env: context?.env ?? runtime ?? 'unknown',
    ...(environment ? { environment } : {}),
});

const seriesKeyOf = (place: Omit<SeriesPlace, 'path'> & { path?: string }, name = ''): string =>
    [name, place.path, place.env, place.environment].join('\0');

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
    };
};

/** Creates a bounded in-memory RUM aggregator with p50/p75/p95 and goodRate calculations. */
export const createRumAggregator = ({
    maxSamplesPerSeries = 1000,
    maxSeries = 200,
}: RumAggregatorOptions = {}): RumAggregator => {
    const vitals = new Map<string, SeriesBuffer<SeriesPlace & { name: MetricName }>>();
    const timings = new Map<string, SeriesBuffer<SeriesPlace & { name: string }>>();
    const errors = new Map<string, ErrorCounter>();
    const unsupported = new Map<string, UnsupportedCounter>();
    const dropped = new Map<string, DroppedCounter>();

    /** Adds the count of a new counter to the one with the same key. */
    const addCount = <C extends { count: number }>(
        counters: Map<string, C>,
        key: string,
        create: () => C,
    ): void => {
        const existing = counters.get(key);

        if (existing) {
            existing.count += create().count;

            return;
        }
        if (counters.size < maxSeries) counters.set(key, create());
    };

    const recordVital = (metric: VitalMetric): void => {
        const place = seriesPlaceOf(metric);
        const { path: _path, ...browser } = place;

        for (const name of metric.unsupported ?? []) {
            addCount(unsupported, seriesKeyOf(browser, name), () => ({
                name,
                ...browser,
                count: 1,
            }));
        }

        const series = getOrCreateSeries(
            vitals,
            seriesKeyOf(place, metric.name),
            () => ({ name: metric.name, ...place }),
            maxSeries,
        );

        if (!series) return;
        pushSample(series, metric.value, maxSamplesPerSeries);
        if (metric.rating === 'good') series.goodCount += 1;
    };

    const recordTiming = (timing: TimingMetric): void => {
        const place = seriesPlaceOf(timing);
        const series = getOrCreateSeries(
            timings,
            seriesKeyOf(place, timing.name),
            () => ({ name: timing.name, ...place }),
            maxSeries,
        );

        if (!series) return;
        pushSample(series, timing.duration, maxSamplesPerSeries);
    };

    const recordError = (entry: Pick<ClientLogEntry, 'fields'>): void => {
        const place = extractErrorPlace(entry.fields);

        addCount(errors, seriesKeyOf(place), () => ({ ...place, count: 1 }));
    };

    const recordDropped = ({ counts, runtime, environment }: DroppedEvents): void => {
        const place = { env: runtime ?? 'unknown', ...(environment ? { environment } : {}) };

        for (const reason of DROP_REASONS) {
            const count = counts[reason] ?? 0;

            if (count === 0) continue;
            addCount(dropped, seriesKeyOf(place, reason), () => ({ reason, ...place, count }));
        }
    };

    const snapshot = (): RumSnapshot => ({
        vitals: [...vitals.values()].map((s) => ({
            ...s.meta,
            count: s.count,
            goodRate: s.count > 0 ? Math.round((s.goodCount / s.count) * 1000) / 1000 : 0,
            ...summarizeQuantiles(s.samples),
        })),
        timings: [...timings.values()].map((s) => ({
            ...s.meta,
            count: s.count,
            ...summarizeQuantiles(s.samples),
        })),
        errors: [...errors.values()].map((e) => ({ ...e })),
        ...(unsupported.size > 0
            ? { unsupported: [...unsupported.values()].map((u) => ({ ...u })) }
            : {}),
        ...(dropped.size > 0 ? { dropped: [...dropped.values()].map((d) => ({ ...d })) } : {}),
    });

    const reset = (): void => {
        vitals.clear();
        timings.clear();
        errors.clear();
        unsupported.clear();
        dropped.clear();
    };

    return { recordVital, recordTiming, recordError, recordDropped, snapshot, reset };
};

/** Escapes a Prometheus label value per the exposition text format spec. */
export const escapePromLabel = (value: string): string =>
    value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

const formatLabels = (labels: Record<string, string>): string =>
    `{${Object.entries(labels)
        .map(([k, v]) => `${k}="${escapePromLabel(v)}"`)
        .join(',')}}`;

/** The label is there only for events with an envelope, so that series of others keep their labels. */
const environmentLabel = ({ environment }: Pick<SeriesPlace, 'environment'>) =>
    environment ? { environment } : {};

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
                `${metricName}${formatLabels({ name: entry.name, path: entry.path, env: entry.env, ...environmentLabel(entry), quantile: q })} ${val}`,
            );
        }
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
                `${prefix}_vital_samples_total${formatLabels({ name: v.name, path: v.path, env: v.env, ...environmentLabel(v) })} ${v.count}`,
            );
        }

        lines.push(`# HELP ${prefix}_vital_good_rate Share of good Web Vitals (0..1)`);
        lines.push(`# TYPE ${prefix}_vital_good_rate gauge`);
        for (const v of snapshot.vitals) {
            lines.push(
                `${prefix}_vital_good_rate${formatLabels({ name: v.name, path: v.path, env: v.env, ...environmentLabel(v) })} ${v.goodRate}`,
            );
        }

        pushQuantileMetric(
            lines,
            `${prefix}_vital_quantile`,
            'Web Vital quantile value',
            snapshot.vitals,
        );
    }

    if (snapshot.timings.length > 0) {
        pushQuantileMetric(
            lines,
            `${prefix}_timing_quantile`,
            'Custom timing quantile in milliseconds',
            snapshot.timings,
        );
    }

    if (snapshot.errors.length > 0) {
        lines.push(`# HELP ${prefix}_client_errors_total Total client errors received`);
        lines.push(`# TYPE ${prefix}_client_errors_total counter`);
        for (const e of snapshot.errors) {
            lines.push(
                `${prefix}_client_errors_total${formatLabels({ path: e.path, env: e.env, ...environmentLabel(e) })} ${e.count}`,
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
                `${prefix}_vital_unsupported_total${formatLabels({ name: u.name, env: u.env, ...environmentLabel(u) })} ${u.count}`,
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
                `${prefix}_events_dropped_total${formatLabels({ reason: d.reason, env: d.env, ...environmentLabel(d) })} ${d.count}`,
            );
        }
    }

    if (lines.length === 0) return '';

    return `${lines.join('\n')}\n`;
};

export interface MetricsHandlerOptions {
    prefix?: string;
}

/** Fetch API handler for `GET /metrics` exposing aggregated RUM stats to Prometheus. */
export const createMetricsHandler =
    (
        aggregator: Pick<RumAggregator, 'snapshot'>,
        { prefix = 'webview_lens' }: MetricsHandlerOptions = {},
    ) =>
    async (request: Request): Promise<Response> => {
        if (request.method !== 'GET') {
            return new Response(null, { status: 405, headers: { allow: 'GET' } });
        }

        return new Response(toPrometheusText(aggregator.snapshot(), prefix), {
            status: 200,
            headers: {
                'content-type': 'text/plain; version=0.0.4; charset=utf-8',
                'cache-control': 'no-store',
            },
        });
    };
