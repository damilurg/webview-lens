// From a page that got slower for real users to one phone: which page of the reports an address is, and where
// what the phone measured stands among the visits. Pure; `webview-lens reproduce` does the rest.
//
// The reports know the container, the page and how long the visits took. They know no model, no version of the
// system and no network, so nothing here claims a phone "like that of the users": how close it comes is told by
// the share of the visits that were as fast.

import { isMetricName } from '../shared/thresholds.ts';
import type { MetricComparison } from './compare.ts';
import type { WebViewEnv } from './context.ts';
import { type HistogramSeries, histogramBounds, OVER } from './histogram.ts';

/** Of an address or a route template, without the query and the hash. */
const partsOf = (path: string): string[] => {
    const [withoutHash = ''] = path.split('#');
    const [bare = ''] = withoutHash.split('?');

    return bare.split('/').slice(1);
};

/** `:id`, `[id]`, `[...slug]`: a value in a route template. */
export const isDynamic = (part: string): boolean => part.startsWith(':') || part.startsWith('[');

const matchParts = (template: readonly string[], parts: readonly string[]): boolean => {
    const [expected, ...laterExpected] = template;
    const [part, ...later] = parts;

    if (expected === undefined) return part === undefined;
    if (expected.startsWith('[[...')) return true;
    if (part === undefined) return false;
    if (expected.startsWith('[...')) return part !== '';

    const isSame = isDynamic(expected) ? part !== '' : part === expected;

    return isSame && matchParts(laterExpected, later);
};

/** Whether an address is one of a page of the reports: `/event/42` of `/event/:id` or `/event/[id]`. */
export const isPageOf = (template: string, address: string): boolean =>
    template.startsWith('/') && matchParts(partsOf(template), partsOf(address));

/** How many times higher the p75 got. */
const growthOf = ({ baseline, candidate }: MetricComparison): number =>
    baseline.p75 && candidate.p75 ? candidate.p75.value / baseline.p75.value : 0;

export interface PageComparison extends MetricComparison {
    path: string;
}

const isOfPage = (comparison: MetricComparison): comparison is PageComparison =>
    comparison.path !== null;

/** A phone in a lab measures the Web Vitals, not what an app calls a timing of its own. */
export const isSlowerVital = ({ metric, status }: MetricComparison): boolean =>
    status === 'worse' && isMetricName(metric);

/** The Web Vitals of single pages that got surely worse, the one that grew most first. */
export const slowerPages = (comparisons: readonly MetricComparison[]): PageComparison[] =>
    comparisons
        .filter(isOfPage)
        .filter(isSlowerVital)
        .sort((a, b) => growthOf(b) - growthOf(a));

/** The page of the reports that an address belongs to, in all containers. The most exact name wins. */
export const findPage = (
    comparisons: readonly MetricComparison[],
    address: string,
): { path: string; comparisons: PageComparison[] } | undefined => {
    const pages = comparisons.filter(isOfPage);
    const dynamicParts = (path: string) => partsOf(path).filter(isDynamic).length;
    const [path] = [...new Set(pages.map((page) => page.path))]
        .filter((template) => isPageOf(template, address))
        .sort((a, b) => dynamicParts(a) - dynamicParts(b));

    return path === undefined
        ? undefined
        : { path, comparisons: pages.filter((page) => page.path === path) };
};

type PhonePlatform = 'android' | 'ios';

/** What `env` is for the WebView of a phone. Any other name is the app's own, and a browser is no WebView. */
export const CONTAINERS = {
    android: 'android-webview',
    ios: 'ios-wkwebview',
} as const satisfies Readonly<Record<PhonePlatform, WebViewEnv>>;

const PLATFORMS: readonly PhonePlatform[] = ['android', 'ios'];

/** The phones that have the containers of these numbers. */
export const platformsOf = (comparisons: readonly MetricComparison[]): PhonePlatform[] =>
    PLATFORMS.filter((platform) => comparisons.some(({ env }) => env === CONTAINERS[platform]));

/** From 0 to 1. The histogram knows the bucket and not the value, so the share lies between the two. */
export interface ShareAsFast {
    low: number;
    high: number;
}

/** The share of the visits that took as long as this or less. null: no histogram, or no visits. */
export const shareAsFast = (
    { name, count, buckets }: HistogramSeries,
    value: number,
): ShareAsFast | null => {
    if (!buckets || count === 0) return null;

    let faster = 0;

    for (const bound of [...histogramBounds(name), Infinity]) {
        const inside = buckets[bound === Infinity ? OVER : String(bound)] ?? 0;

        if (value <= bound) return { low: faster / count, high: (faster + inside) / count };
        faster += inside;
    }

    return null;
};

/**
 * `similar`: as slow as the p75 of one of the two releases or between them. `easier`: faster than that, so what
 * the slowest quarter of the visits meets may not be seen.
 */
export type Conditions = 'easier' | 'similar' | 'harder';

/** null: too few visits, or no p75 to compare with. */
export const conditionsOf = (
    { status, baseline, candidate }: MetricComparison,
    value: number,
): Conditions | null => {
    if (status === 'insufficient-data' || !baseline.p75 || !candidate.p75) return null;
    if (value < Math.min(baseline.p75.low, candidate.p75.low)) return 'easier';

    const highest = Math.max(baseline.p75.high ?? Infinity, candidate.p75.high ?? Infinity);

    return value > highest ? 'harder' : 'similar';
};
