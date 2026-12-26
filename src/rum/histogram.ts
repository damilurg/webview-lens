// How many values fell between fixed bounds. Unlike quantiles such counts can be added up over servers,
// and a quantile of all values is found from them with a known error.
//
// The bounds grow by the same factor, 2^(1/8), so the error is the same share of a small value and of a
// large one. That is `scale` 3 of OpenTelemetry's exponential histograms and `schema` 3 of Prometheus.

import type { MetricName } from '../shared/thresholds.ts';

/** Counts of values by the upper bound of their bucket, `+Inf` for the last one. Empty ones are left out. */
export type HistogramBuckets = Record<string, number>;

const BUCKETS_PER_DOUBLING = 8;

export const OVER = '+Inf';

/**
 * Upper bounds from 2^from to 2^to. Six digits, because the bounds are also names: each server must
 * write them the same way, and the last digits of a power differ between JavaScript engines.
 */
const createBounds = (from: number, to: number): readonly number[] =>
    Array.from({ length: (to - from) * BUCKETS_PER_DOUBLING + 1 }, (_, index) =>
        Number((2 ** (from + index / BUCKETS_PER_DOUBLING)).toPrecision(6)),
    );

/** 1 ms to 65.5 s. */
const MILLISECONDS = createBounds(0, 16);

/** 0.00098 to 4. */
const LAYOUT_SHIFT = createBounds(-10, 2);

/** Anything else is a time, so a timing of your own should have another name. */
const CLS: MetricName = 'CLS';

/** The upper bounds of the buckets of a Web Vital or a timing, without the last one, `+Inf`. */
export const histogramBounds = (name: string): readonly number[] =>
    name === CLS ? LAYOUT_SHIFT : MILLISECONDS;

/** The index of the first bound that is not below the value; the number of bounds for one above all. */
const findBucket = (bounds: readonly number[], value: number): number => {
    let low = 0;
    let high = bounds.length;

    while (low < high) {
        const middle = (low + high) >> 1;
        const isBelow = (bounds[middle] ?? Infinity) < value;

        low = isBelow ? middle + 1 : low;
        high = isBelow ? high : middle;
    }

    return low;
};

/** The histogram of one value. */
export const bucketOf = (name: string, value: number): HistogramBuckets => {
    const bounds = histogramBounds(name);

    return { [String(bounds[findBucket(bounds, value)] ?? OVER)]: 1 };
};

export const addBuckets = (into: HistogramBuckets, buckets: HistogramBuckets): void => {
    for (const [bound, count] of Object.entries(buckets)) {
        into[bound] = (into[bound] ?? 0) + count;
    }
};

export interface QuantileEstimate {
    /** At most 4.4% away from the quantile, when that is between 1 ms and 65.5 s (0.001 and 4 for CLS). */
    value: number;
    /** The quantile is above this (0: at most 1 ms, 0.001 for CLS) … */
    low: number;
    /** … and not above this. `Infinity`: it is longer than 65.5 s, and nobody knows by how much. */
    high: number;
    /** Values it was found from. */
    count: number;
}

/** What `estimateQuantile` needs of a series: a vital or a timing of a report has it. */
export interface HistogramSeries {
    name: string;
    count: number;
    buckets?: HistogramBuckets;
}

/** The value with the same relative distance to both bounds; 0 in the lowest bucket. */
const middleOf = (low: number, high: number): number => {
    if (high === Infinity) return low;

    return (2 * low * high) / (low + high);
};

/**
 * A quantile (0.75 for the p75) of all values of these series together, from any number of servers,
 * pages and windows. undefined: there are no values.
 *
 * Throws for series of different metrics, and for one without `buckets`: a p75 of a part of the
 * servers would look like that of all.
 *
 * @example estimateQuantile(all.vitals.filter(({ name }) => name === 'LCP'), 0.75)
 */
export const estimateQuantile = (
    series: readonly HistogramSeries[],
    q: number,
): QuantileEstimate | undefined => {
    if (!(q > 0 && q <= 1)) throw new Error('estimateQuantile: a quantile is above 0 and up to 1');

    const names = new Set(series.map(({ name }) => name));

    if (names.size > 1) {
        throw new Error(
            `estimateQuantile: series of one metric only, got ${[...names].join(', ')}`,
        );
    }

    const all: HistogramBuckets = {};
    let count = 0;

    for (const one of series) {
        if (one.count > 0 && !one.buckets) {
            throw new Error('estimateQuantile: no buckets, set `histogram: true` on every server');
        }
        count += one.count;
        addBuckets(all, one.buckets ?? {});
    }

    if (count === 0) return undefined;

    const rank = Math.ceil(q * count);
    let low = 0;
    let seen = 0;

    for (const high of histogramBounds([...names].join())) {
        seen += all[String(high)] ?? 0;
        if (seen >= rank) return { value: middleOf(low, high), low, high, count };
        low = high;
    }

    return { value: middleOf(low, Infinity), low, high: Infinity, count };
};
