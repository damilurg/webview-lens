// Whether one release is worse than another, told from the reports of the servers (report.ts). Pure:
// reports in, a verdict for each metric, container and page out. `webview-lens rum compare` prints it, and
// `webview-lens reproduce` starts from it (reproduce.ts).
//
// Two things make a difference look real when it is not: chance, because the events are only some of
// the visits, and the width of a bucket. Shares of events do not depend on buckets, so chance is judged by them,
// and a p75 has moved only when there is a whole bucket between the old one and the new one.

import { list, num, rec, str } from '../shared/decode.ts';
import { METRIC_NAMES } from '../shared/thresholds.ts';
import type { RumEnvironment } from './envelope.ts';
import {
    addBuckets,
    estimateQuantile,
    histogramBounds,
    type HistogramBuckets,
    type HistogramSeries,
    OVER,
} from './histogram.ts';
import { RUM_REPORT_SCHEMA, type RumReport, type TimingTotals } from './report.ts';

interface ComparedSeries extends Pick<
    TimingTotals,
    'name' | 'path' | 'env' | 'release' | 'count' | 'buckets'
> {
    environment?: string;
    /** Only a Web Vital has it: nobody knows what is good for a timing of your own. */
    good?: number;
}

/** What the comparison takes of a `RumReport`. */
export interface ComparedReport extends Pick<RumReport, 'from' | 'to'> {
    vitals: ComparedSeries[];
    timings: ComparedSeries[];
    /** Vitals and timings that found no room on the server. */
    leftOut: number;
}

export interface CompareOptions {
    baseline: string;
    candidate: string;
    /** Each of the two needs that many events, or it is `insufficient-data`. */
    minEvents: number;
}

/**
 * `no-difference`: none that is surely there and big enough to matter. `n/a`: enough events, but a
 * server without `histogram` gave no p75.
 */
export type ComparisonStatus = 'worse' | 'better' | 'no-difference' | 'insufficient-data' | 'n/a';

export interface P75 {
    value: number;
    /** The p75 of all users of the release is between the two; `high: null` is beyond the scale. */
    low: number;
    high: number | null;
}

export interface ReleaseNumbers {
    events: number;
    /** null: no events, or a server without `histogram`. */
    p75: P75 | null;
    /** Share of good ones, 0 to 1. null: no events, or a timing. */
    good: number | null;
}

export interface MetricComparison {
    metric: string;
    env: string;
    /** null: all pages of the container together. */
    path: string | null;
    status: ComparisonStatus;
    baseline: ReleaseNumbers;
    candidate: ReleaseNumbers;
    /**
     * How much higher the p75 of the candidate may be for all its users: what `no-difference` can hide.
     * null: not known.
     */
    possibleIncrease: number | null;
}

export interface ReleaseComparison {
    /** The time of all reports together, milliseconds since 1970. */
    from: number;
    to: number;
    /** Events that are in no number, of any release: the servers had no room for them. */
    leftOut: number;
    comparisons: MetricComparison[];
}

/** Real users only. The numbers of a lab or a script are of another kind and are never added. */
const COMPARED: RumEnvironment = 'production';

/**
 * How far chance is let go, in standard deviations. A release compared with itself on hundreds of pages
 * must raise no alarm (checked by a test).
 */
const DEVIATIONS = 3;

/** Smaller changes of a p75 are not told, even when they are surely there: nobody notices them. */
const smallestP75Change = (metric: string): number => (metric === 'CLS' ? 0.01 : 10);

/** Two points of a share. The same: with a million events a change of any size is surely there. */
const SMALLEST_SHARE_CHANGE = 0.02;

/** What the events of one release add up to. */
interface Sum {
    count: number;
    good: number | undefined;
    buckets: HistogramBuckets | undefined;
}

interface Place {
    metric: string;
    env: string;
    path: string | null;
    baseline: Sum;
    candidate: Sum;
}

interface Bounds {
    low: number;
    high: number;
}

const countOf = (input: unknown): number | undefined => {
    const count = num(input);

    return count !== undefined && Number.isInteger(count) && count >= 0 ? count : undefined;
};

/** Of `count` values by the bounds of this metric, and by no others. */
const bucketsOf = (input: unknown, name: string, count: number): HistogramBuckets | undefined => {
    const given = rec(input);

    if (!given) return undefined;

    const buckets: HistogramBuckets = {};
    let total = 0;

    for (const bound of [...histogramBounds(name).map(String), OVER]) {
        if (given[bound] === undefined) continue;

        const inside = countOf(given[bound]);

        if (inside === undefined) return undefined;
        buckets[bound] = inside;
        total += inside;
    }

    return total === count ? buckets : undefined;
};

const seriesOf = (input: unknown): ComparedSeries | undefined => {
    const series = rec(input) ?? {};
    const name = str(series.name);
    const path = str(series.path);
    const env = str(series.env);
    const count = countOf(series.count);

    if (name === undefined || path === undefined || env === undefined || count === undefined) {
        return undefined;
    }

    const environment = str(series.environment);
    const release = str(series.release);
    const buckets = bucketsOf(series.buckets, name, count);

    if (series.environment !== undefined && environment === undefined) return undefined;
    if (series.release !== undefined && release === undefined) return undefined;
    if (series.buckets !== undefined && buckets === undefined) return undefined;

    return {
        name,
        path,
        env,
        count,
        ...(environment !== undefined ? { environment } : {}),
        ...(release !== undefined ? { release } : {}),
        ...(buckets !== undefined ? { buckets } : {}),
    };
};

const vitalOf = (input: unknown): ComparedSeries | undefined => {
    const series = seriesOf(input);
    const good = countOf(rec(input)?.good);

    return series && good !== undefined && good <= series.count ? { ...series, good } : undefined;
};

const vitalsOf = list(vitalOf);
const timingsOf = list(seriesOf);

const reportOf = (input: unknown): ComparedReport | undefined => {
    const report = rec(input) ?? {};
    const overflow = rec(report.overflow) ?? {};
    const vitals = vitalsOf(report.vitals);
    const timings = timingsOf(report.timings);
    const from = num(report.from);
    const to = num(report.to);
    const vitalsLeftOut = countOf(overflow.vitals);
    const timingsLeftOut = countOf(overflow.timings);

    if (report.schema !== RUM_REPORT_SCHEMA || !vitals || !timings) return undefined;
    if (from === undefined || to === undefined) return undefined;
    if (vitalsLeftOut === undefined || timingsLeftOut === undefined) return undefined;

    return { from, to, vitals, timings, leftOut: vitalsLeftOut + timingsLeftOut };
};

const reportsOf = list(reportOf);

/**
 * The reports in a JSON document: what `report()` of an aggregator returns, or a list of such, as
 * `windows()` does. undefined when anything in it is broken or of another version: a comparison
 * without some of the numbers would look like one with all of them.
 */
export const decodeReports = (input: unknown): ComparedReport[] | undefined =>
    reportsOf(Array.isArray(input) ? input : [input]);

const nothing = (): Sum => ({ count: 0, good: 0, buckets: {} });

/** Once a part has no histogram, there is none of the whole. The same for the good ones. */
const addSeries = (into: Sum, { count, good, buckets }: ComparedSeries): void => {
    into.count += count;
    into.good = into.good === undefined || good === undefined ? undefined : into.good + good;
    if (!into.buckets || !buckets) {
        into.buckets = undefined;

        return;
    }
    addBuckets(into.buckets, buckets);
};

/** `part` of `count` events. */
interface Share {
    part: number;
    count: number;
}

/** Wilson's interval for a share: it holds for shares near 0 and 1 too. */
const boundsOfShare = ({ part, count }: Share): Bounds & { share: number } => {
    const share = part / count;
    const square = DEVIATIONS ** 2;
    const scale = 1 + square / count;
    const middle = (share + square / (2 * count)) / scale;
    const reach =
        (DEVIATIONS / scale) * Math.sqrt((share * (1 - share)) / count + square / (4 * count ** 2));

    return { share, low: middle - reach, high: middle + reach };
};

/** Whether `lower` is surely less than `higher`, and by enough (Newcombe's interval of a difference). */
const isLess = (lower: Share, higher: Share): boolean => {
    const a = boundsOfShare(higher);
    const b = boundsOfShare(lower);
    const surely = a.share - b.share - Math.hypot(a.share - a.low, b.high - b.share);

    return surely >= SMALLEST_SHARE_CHANGE;
};

const P75_RANK = 0.75;

/** The p75 of the events with its bucket, and the bounds of the p75 of all users. */
interface Quantile {
    count: number;
    buckets: HistogramBuckets;
    value: number;
    bucket: Bounds;
    all: Bounds;
}

/**
 * The p75 of all users is, but for chance, between two values that were seen: those a few ranks below
 * and above the p75 of the events. It needs no guess of how the values are spread.
 */
const p75Of = (name: string, { count, buckets }: Sum): Quantile | undefined => {
    if (!buckets) return undefined;

    const series = [{ name, count, buckets }];
    const p75 = estimateQuantile(series, P75_RANK);

    if (!p75) return undefined;

    const reach = DEVIATIONS * Math.sqrt(count * P75_RANK * (1 - P75_RANK));
    const lowRank = Math.floor(P75_RANK * count - reach);
    const highRank = Math.ceil(P75_RANK * count + reach) + 1;
    // The middle of a rank: a quantile that falls on its edge could be rounded to the next one.
    const atRank = (rank: number) => estimateQuantile(series, (rank - 0.5) / count);

    return {
        count,
        buckets,
        value: p75.value,
        bucket: { low: p75.low, high: p75.high },
        all: {
            low: lowRank < 1 ? 0 : (atRank(lowRank)?.low ?? 0),
            high: highRank > count ? Infinity : (atRank(highRank)?.high ?? Infinity),
        },
    };
};

/** Events up to a bound of the histogram: no estimate, the buckets end there. */
const within = ({ count, buckets }: Quantile, bound: number): Share => ({
    part: Object.entries(buckets).reduce(
        (part, [high, inside]) => (Number(high) <= bound ? part + inside : part),
        0,
    ),
    count,
});

/** Whether fewer events of `slow` are within the p75 of `fast`, and its own p75 is well above it. */
const isSlower = (metric: string, slow: Quantile, fast: Quantile): boolean =>
    slow.bucket.low > fast.bucket.high &&
    slow.value - fast.value >= smallestP75Change(metric) &&
    isLess(within(slow, fast.bucket.high), within(fast, fast.bucket.high));

const goodOf = ({ good, count }: Sum): Share | undefined =>
    good === undefined || count === 0 ? undefined : { part: good, count };

const known = (value: number): number | null => (Number.isFinite(value) ? value : null);

const numbersOf = (sum: Sum, p75: Quantile | undefined): ReleaseNumbers => {
    const good = goodOf(sum);

    return {
        events: sum.count,
        p75: p75 ? { value: p75.value, low: p75.all.low, high: known(p75.all.high) } : null,
        good: good ? good.part / good.count : null,
    };
};

const compareSums = (
    { metric, env, path, baseline, candidate }: Place,
    minEvents: number,
): MetricComparison => {
    const before = p75Of(metric, baseline);
    const after = p75Of(metric, candidate);
    const goodBefore = goodOf(baseline);
    const goodAfter = goodOf(candidate);
    const statusOf = (): ComparisonStatus => {
        if (Math.min(baseline.count, candidate.count) < minEvents) return 'insufficient-data';
        if (before && after && isSlower(metric, after, before)) return 'worse';
        if (goodBefore && goodAfter && isLess(goodAfter, goodBefore)) return 'worse';
        if (before && after && isSlower(metric, before, after)) return 'better';
        if (goodBefore && goodAfter && isLess(goodBefore, goodAfter)) return 'better';

        // The share of good ones alone does not see a page that got slower and is still good.
        return before && after ? 'no-difference' : 'n/a';
    };

    return {
        metric,
        env,
        path,
        status: statusOf(),
        baseline: numbersOf(baseline, before),
        candidate: numbersOf(candidate, after),
        possibleIncrease: before && after ? known(after.all.high - before.all.low) : null,
    };
};

/** The Web Vitals first, in their usual order, then the timings by name. */
const orderOf = (metric: string): number => {
    const index = METRIC_NAMES.findIndex((name) => name === metric);

    return index < 0 ? METRIC_NAMES.length : index;
};

const byText = (a: string, b: string): number => Number(a > b) - Number(a < b);

/** By container, all pages before the single ones. */
const inOrder = (a: Place, b: Place): number =>
    byText(a.env, b.env) ||
    byText(a.path ?? '', b.path ?? '') ||
    orderOf(a.metric) - orderOf(b.metric) ||
    byText(a.metric, b.metric);

const missingRelease = (release: string, seen: ReadonlySet<string>): Error =>
    new Error(
        `No events of release ${release} from production in the reports. Releases there: ${
            [...seen].sort(byText).join(', ') ||
            'none, set `maxReleases` on the servers and `release` in the envelope of the reporters'
        }`,
    );

/**
 * Compares two releases by each metric in each container, for all its pages and for single ones.
 * Containers are never put together: Android and iOS measure differently, and a release that more
 * iPhones have would look like a change of the page.
 *
 * Throws when a release has no events: a misspelled one must not pass.
 */
export const compareReleases = (
    reports: readonly ComparedReport[],
    { baseline, candidate, minEvents }: CompareOptions,
): ReleaseComparison => {
    if (baseline === candidate) throw new Error('Expected two different releases to compare');

    const places = new Map<string, Place>();
    const seen = new Set<string>();
    let from = Infinity;
    let to = 0;
    let leftOut = 0;

    const placeOf = (metric: string, env: string, path: string | null): Place => {
        const key = JSON.stringify([metric, env, path]);
        const place = places.get(key) ?? {
            metric,
            env,
            path,
            baseline: nothing(),
            candidate: nothing(),
        };

        places.set(key, place);

        return place;
    };

    for (const report of reports) {
        from = Math.min(from, report.from);
        to = Math.max(to, report.to);
        leftOut += report.leftOut;

        for (const series of [...report.vitals, ...report.timings]) {
            const { name, env, path, release, environment, count } = series;

            if (environment !== COMPARED || release === undefined || count === 0) continue;
            seen.add(release);
            if (release !== baseline && release !== candidate) continue;

            const side = release === baseline ? 'baseline' : 'candidate';

            addSeries(placeOf(name, env, null)[side], series);
            addSeries(placeOf(name, env, path)[side], series);
        }
    }

    for (const release of [baseline, candidate]) {
        if (!seen.has(release)) throw missingRelease(release, seen);
    }

    return {
        from,
        to,
        leftOut,
        comparisons: [...places.values()]
            .sort(inOrder)
            .map((place) => compareSums(place, minEvents)),
    };
};

/** All visits to one page in one container and release, from every server. */
export const visitsOf = (
    reports: readonly ComparedReport[],
    { metric, env, path, release }: { metric: string; env: string; path: string; release: string },
): HistogramSeries => {
    const { count, buckets } = reports
        .flatMap(({ vitals, timings }) => [...vitals, ...timings])
        .filter(
            (series) =>
                series.environment === COMPARED &&
                series.name === metric &&
                series.env === env &&
                series.path === path &&
                series.release === release,
        )
        .reduce((sum, series) => {
            addSeries(sum, series);

            return sum;
        }, nothing());

    return { name: metric, count, ...(buckets ? { buckets } : {}) };
};
