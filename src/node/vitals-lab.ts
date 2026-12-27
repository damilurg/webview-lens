// Lab Web Vitals from a real phone: screens open in the app's WebView over CDP, metrics are taken in
// the page (PerformanceObserver), the result is a table of medians.
//
// What is measured is whatever origin the WebView is on: the stand as it is, or the local server when
// `webview-lens dev` runs alongside. Dev server numbers are inflated (no minification, HMR): measure
// a production build for real ones.

import type { WaitForPageOptions } from './device.ts';
import { createAndroidDriver } from './drivers/android.ts';
import type {
    DeviceDriver,
    DriverTargetOptions,
    InspectableTarget,
    InspectorCapabilities,
    NetworkThrottlePreset,
} from './drivers/types.ts';
import {
    isMetricName,
    METRIC_NAMES,
    type MetricName,
    rate,
    type Rating,
} from '../shared/thresholds.ts';
import { type Decoder, list, num, parseJson, rec, str } from '../shared/decode.ts';
import { bestEffort, isHttpUrl, isRecord, sleep } from '../shared/utils.ts';
import { createLogger } from './logger.ts';

// Silent unless logging is configured (--verbose); callers pass their own callbacks to show it.
const vitalsLog = createLogger('vitals');

/** In-page collector, installed before the app's scripts on every load. */
export const COLLECTOR = `(() => {
    // CLS starts at 0 only where layout shifts are observable (not in WebKit): otherwise it stays n/a.
    const clsSupported = (PerformanceObserver.supportedEntryTypes || []).includes('layout-shift');
    const v = (window.__webviewLensVitals = { lcp: null, fcp: null, cls: clsSupported ? 0 : null, inp: null, ttfb: null, shifts: [], longTasksCount: 0, longTasksTotalMs: 0, marks: {} });
    const observe = (type, cb, opts = {}) => {
        try { new PerformanceObserver((l) => l.getEntries().forEach(cb)).observe({ type, buffered: true, ...opts }); } catch {}
    };
    observe('largest-contentful-paint', (e) => { v.lcp = e.startTime; v.lcpElement = e.element ? e.element.tagName.toLowerCase() + (e.element.className && typeof e.element.className === 'string' ? '.' + e.element.className.split(' ')[0].replace(/^.*?__/, '') : '') : null; });
    observe('paint', (e) => { if (e.name === 'first-contentful-paint') v.fcp = e.startTime; });
    // CLS by session windows (gap < 1 s, window < 5 s), as in web-vitals.
    let windowValue = 0, windowStart = 0, last = 0;
    observe('layout-shift', (e) => {
        if (e.hadRecentInput) return;
        if (e.startTime - last > 1000 || e.startTime - windowStart > 5000) { windowValue = 0; windowStart = e.startTime; }
        windowValue += e.value; last = e.startTime; v.cls = Math.max(v.cls, windowValue);
        if (e.value >= 0.01) v.shifts.push(+e.value.toFixed(3));
    });
    observe('event', (e) => { if (e.interactionId) v.inp = Math.max(v.inp ?? 0, e.duration); }, { durationThreshold: 16 });
    observe('longtask', (e) => { v.longTasksCount += 1; v.longTasksTotalMs += Math.round(e.duration); });
    const nav = () => {
        const n = performance.getEntriesByType('navigation')[0];
        if (n) v.ttfb = n.responseStart;
        for (const m of performance.getEntriesByType('mark')) { v.marks[m.name] = Math.round(m.startTime); }
    };
    addEventListener('load', nav);
})();`;

/**
 * COLLECTOR, and the marks of these names when there are any: when each was set for the first time, after `load`
 * too, in the order of the names. `marks` of COLLECTOR has what was there at `load`.
 */
export const collectorFor = (names: readonly string[]): string =>
    names.length === 0
        ? COLLECTOR
        : `${COLLECTOR}
(() => {
    const names = ${JSON.stringify(names)};
    const times = (window.__webviewLensVitals.markTimes = names.map(() => null));
    // An observer keeps what a page takes away with clearMarks(), as Next.js does.
    try {
        new PerformanceObserver((l) => l.getEntries().forEach((e) => {
            const at = names.indexOf(e.name);
            if (at !== -1 && times[at] === null) times[at] = e.startTime;
        })).observe({ type: 'mark', buffered: true });
    } catch {}
})();`;

export interface LabRun {
    lcp: number | null;
    fcp: number | null;
    cls: number | null;
    inp: number | null;
    ttfb: number | null;
    lcpElement?: string | null;
    shifts?: number[];
    longTasksCount?: number;
    longTasksTotalMs?: number;
    marks?: Record<string, number>;
    /** The marks that were asked for, in that order: when each was set first; null: not set. */
    markTimes?: (number | null)[];
}

/** A metric the collector reports: a number, or `null` when the page has none (CLS on iOS). */
const metricValue = (input: unknown): number | null => num(input) ?? null;

/** What the collector script left in `window.__webviewLensVitals`, decoded field by field. */
export const decodeLabRun: Decoder<LabRun> = (input) => {
    if (!isRecord(input)) return undefined;

    const lcpElement = input.lcpElement === null ? null : str(input.lcpElement);
    const shifts = list(num)(input.shifts);
    const longTasksCount = num(input.longTasksCount);
    const longTasksTotalMs = num(input.longTasksTotalMs);
    const marks = rec(input.marks);
    const markValues = marks
        ? Object.fromEntries(
              Object.entries(marks).flatMap(([name, value]) => {
                  const ms = num(value);

                  return ms === undefined ? [] : [[name, ms]];
              }),
          )
        : undefined;
    const markTimes = Array.isArray(input.markTimes) ? input.markTimes.map(metricValue) : undefined;

    return {
        lcp: metricValue(input.lcp),
        fcp: metricValue(input.fcp),
        cls: metricValue(input.cls),
        inp: metricValue(input.inp),
        ttfb: metricValue(input.ttfb),
        ...(lcpElement !== undefined ? { lcpElement } : {}),
        ...(shifts ? { shifts } : {}),
        ...(longTasksCount !== undefined ? { longTasksCount } : {}),
        ...(longTasksTotalMs !== undefined ? { longTasksTotalMs } : {}),
        ...(markValues ? { marks: markValues } : {}),
        ...(markTimes ? { markTimes } : {}),
    };
};

export const NETWORK_THROTTLE_PRESETS: readonly NetworkThrottlePreset[] = [
    'none',
    'fast-4g',
    'slow-4g',
    '3g',
];

export const isNetworkThrottlePreset = (value: string): value is NetworkThrottlePreset =>
    NETWORK_THROTTLE_PRESETS.some((item) => item === value);

export type LabRow = Record<MetricName, number | null> & {
    path: string;
    lcpElement: string | null;
    shifts: number[];
    longTasks?: { count: number; totalMs: number };
    marks?: Record<string, number>;
    /** Of the `marks` that were asked for: when each was set first, for every run; null: not set. */
    markTimes?: Record<string, (number | null)[]>;
    jsHeapMb?: number;
};

export interface LabResult {
    origin: string;
    device: string;
    capabilities?: InspectorCapabilities;
    options: Required<Pick<LabOptions, 'runs' | 'cold' | 'interact'>>;
    rows: LabRow[];
}

export type BudgetThresholds = Partial<Record<MetricName, number>>;

export interface BudgetViolation {
    path: string;
    metric: MetricName;
    actual: number;
    limit: number;
}

/** Parses a budget string like `"lcp=2500,cls=0.1,ttfb=800"` into checked thresholds. */
export const parseBudgets = (spec: string): BudgetThresholds => {
    const budgets: BudgetThresholds = {};

    for (const part of spec
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)) {
        const [rawMetric, rawValue] = part.split('=').map((s) => s.trim());
        const metric = rawMetric?.toUpperCase();

        if (!metric || !isMetricName(metric)) {
            throw new Error(
                `Unknown budget metric "${rawMetric ?? ''}". Expected one of: ${METRIC_NAMES.join(', ')}`,
            );
        }

        const limit = Number(rawValue);

        if (!rawValue || !Number.isFinite(limit) || limit < 0) {
            throw new Error(`Invalid budget value "${rawValue ?? ''}" for ${metric}`);
        }
        budgets[metric] = limit;
    }

    return budgets;
};

/**
 * Checks measured lab rows against performance budgets; returns every exceeded metric. One without a value
 * (`null` in the row: this phone did not measure it) is not among them, and that is no pass.
 */
export const checkBudgets = (result: LabResult, budgets: BudgetThresholds): BudgetViolation[] => {
    const violations: BudgetViolation[] = [];

    for (const row of result.rows) {
        for (const metric of METRIC_NAMES) {
            const limit = budgets[metric];
            const actual = row[metric];

            if (limit !== undefined && actual !== null && actual > limit) {
                violations.push({ path: row.path, metric, actual, limit });
            }
        }
    }

    return violations;
};

/** A budget that says nothing, because its metric has no value on this phone. */
export interface UnmeasuredBudget {
    path: string;
    metric: MetricName;
    limit: number;
    /** Why, and what can be done. */
    detail: string;
}

const unmeasuredReason = (
    metric: MetricName,
    { capabilities, options: { interact } }: LabResult,
): string => {
    if (metric === 'INP' && interact === 0) {
        return 'INP needs taps: add --interact 20 and tap around on the phone, or leave INP out of the budget';
    }
    if (isMetricUnsupported(metric, capabilities)) {
        return `not every WebView can measure ${metric}, and this one gave none. Leave ${metric} out of the budget for this phone`;
    }
    if (metric === 'INP') return `no tap was measured in ${interact} s`;

    return `the page gave no ${metric}: did it load and show anything?`;
};

/** The metrics of the budgets that a screen has no value for. Internal: `vitals` fails on them. */
export const findUnmeasured = (
    result: LabResult,
    budgets: BudgetThresholds,
): UnmeasuredBudget[] => {
    const { rows } = result;

    return rows.flatMap((row) =>
        METRIC_NAMES.flatMap((metric) => {
            const limit = budgets[metric];
            // 0 is how a browser says that it has no time of the server.
            const isMeasured = row[metric] !== null && !(metric === 'TTFB' && row[metric] === 0);

            if (limit === undefined || isMeasured) return [];

            const detail = `not measured: ${unmeasuredReason(metric, result)}`;

            return [{ path: row.path, metric, limit, detail }];
        }),
    );
};

export interface LabOptions {
    devtoolsPort?: string | number;
    /** Optional DeviceDriver (Android, iOS, or fake for testing). Defaults to AndroidDriver. */
    driver?: DeviceDriver;
    paths: readonly string[];
    /** Runs per screen, the median is reported. Default 3. */
    runs?: number;
    /** Disable the browser cache (first visit). */
    cold?: boolean;
    /** Seconds to tap around after load, for INP. Default 0: INP is not measured. */
    interact?: number;
    /** Network throttling profile (Android CDP). Default: `'none'`. */
    throttle?: NetworkThrottlePreset;
    /** CPU slowdown multiplier (e.g. `4` = 4x slowdown, Android CDP). Default: `1`. */
    cpu?: number;
    /** Wait after the load event for late paints and shifts. Default 4000 ms. */
    settleMs?: number;
    /** Names of the page's own marks (`performance.mark`) to follow, after `load` too: `markTimes`. */
    marks?: readonly string[];
    isTarget?: (target: Pick<InspectableTarget, 'id' | 'type' | 'url' | 'title'>) => boolean;
    log?: (line: string) => void;
    wait?: Omit<WaitForPageOptions, 'log'>;
}

export const median = (values: readonly (number | null | undefined)[]): number | null => {
    const list = values.filter((x): x is number => typeof x === 'number').sort((a, b) => a - b);
    const mid = Math.floor(list.length / 2);

    if (list.length === 0) return null;
    if (list.length % 2) return list[mid] ?? null;

    return ((list[mid - 1] ?? 0) + (list[mid] ?? 0)) / 2;
};

export const formatMetric = (name: MetricName, value: number | null | undefined): string => {
    if (value === null || value === undefined) return '—';

    return name === 'CLS' ? value.toFixed(3) : `${Math.round(value)} ms`;
};

/** When a mark was set. */
export const formatMark = (value: number | null | undefined): string =>
    typeof value === 'number' ? `${Math.round(value)} ms` : '—';

export const rateOrNone = (name: MetricName, value: number | null): Rating | null =>
    value === null ? null : rate(name, value);

/** The medians of the runs of one screen; the rest is that of the last run. */
export const summarizeRuns = (
    path: string,
    runs: readonly LabRun[],
    heaps: readonly (number | null)[] = [],
    marks: readonly string[] = [],
): LabRow => {
    const pick = (key: 'lcp' | 'fcp' | 'cls' | 'inp' | 'ttfb') => median(runs.map((r) => r[key]));
    const last = runs.at(-1);
    const ltCount = median(runs.map((r) => r.longTasksCount));
    const ltTotal = median(runs.map((r) => r.longTasksTotalMs));
    const medianHeap = median(heaps);

    return {
        path,
        LCP: pick('lcp'),
        FCP: pick('fcp'),
        CLS: pick('cls'),
        INP: pick('inp'),
        TTFB: pick('ttfb'),
        lcpElement: last?.lcpElement ?? null,
        shifts: last?.shifts ?? [],
        ...(ltCount !== null || ltTotal !== null
            ? {
                  longTasks: {
                      count: Math.round(ltCount ?? 0),
                      totalMs: Math.round(ltTotal ?? 0),
                  },
              }
            : {}),
        ...(last?.marks && Object.keys(last.marks).length > 0 ? { marks: last.marks } : {}),
        ...(marks.length > 0
            ? {
                  markTimes: Object.fromEntries(
                      marks.map((name, at) => [name, runs.map((r) => r.markTimes?.[at] ?? null)]),
                  ),
              }
            : {}),
        ...(medianHeap !== null ? { jsHeapMb: medianHeap } : {}),
    };
};

export const measureVitals = async ({
    devtoolsPort,
    driver,
    paths,
    runs = 3,
    cold = false,
    interact = 0,
    throttle = 'none',
    cpu = 1,
    settleMs = 4000,
    marks = [],
    isTarget = (target) => target.type === 'page' && isHttpUrl(target.url),
    log = vitalsLog.info,
    wait,
}: LabOptions): Promise<LabResult> => {
    const activeDriver =
        driver ??
        createAndroidDriver({
            ...(wait?.run ? { runAdb: wait.run } : {}),
            defaultPort: devtoolsPort ?? '9223',
        });
    // The Android forward port means nothing to the iOS driver (its ports come from the proxy):
    // pass it only when one was given, or when the driver is Android.
    const port = devtoolsPort ?? (activeDriver.platform === 'android' ? '9223' : undefined);
    const targetOptions: DriverTargetOptions = {
        ...(port !== undefined ? { port } : {}),
        log,
        ...(wait?.serial ? { serial: wait.serial } : {}),
        ...(wait?.app ? { app: wait.app } : {}),
        ...(wait?.intervalMs !== undefined ? { intervalMs: wait.intervalMs } : {}),
        ...(wait?.signal ? { signal: wait.signal } : {}),
    };

    const target = await activeDriver.waitForTarget(
        (candidate) => isTarget(candidate),
        targetOptions,
    );
    const session = await activeDriver.connectInspector(target);
    const origin = new URL(target.url).origin;
    const device = await activeDriver.getDeviceDescription(targetOptions);

    await session.setCacheDisabled(cold);
    if (throttle !== 'none') {
        if (session.setNetworkThrottle) {
            await session.setNetworkThrottle(throttle);
        }
        if (!session.setNetworkThrottle) {
            log(`Note: network throttling (${throttle}) is not supported on ${session.platform}`);
        }
    }
    if (cpu > 1) {
        if (session.setCpuThrottle) {
            await session.setCpuThrottle(cpu);
        }
        if (!session.setCpuThrottle) {
            log(`Note: CPU throttling (${cpu}x) is not supported on ${session.platform}`);
        }
    }
    await session.addInitScript(collectorFor(marks));

    log(`Measuring ${origin}: ${paths.join(', ')} × ${runs}${cold ? ', cache disabled' : ''}`);

    const measure = async (
        url: string,
    ): Promise<{ vitals: LabRun | null; jsHeapMb: number | null }> => {
        await session.navigate(url, { waitForLoad: true, timeoutMs: 30_000 });
        if (settleMs > 0) await sleep(settleMs);

        if (interact > 0) {
            log(`  tap around for ${interact} s, for INP…`);
            await sleep(interact * 1000);
        }

        const raw = str(
            await session.evaluate('JSON.stringify(window.__webviewLensVitals ?? null)'),
        );
        const jsHeapMb = session.getMemoryUsageMb ? await session.getMemoryUsageMb() : null;

        // No collector on the page (it navigated away, the script was blocked): no row for this run.
        const vitals = raw === undefined ? undefined : decodeLabRun(parseJson(raw));

        return { vitals: vitals ?? null, jsHeapMb };
    };

    const rows: LabRow[] = [];

    try {
        for (const pagePath of paths) {
            const results: LabRun[] = [];
            const heaps: (number | null)[] = [];

            for (let run = 1; run <= runs; run += 1) {
                const { vitals, jsHeapMb } = await measure(origin + pagePath);

                results.push(vitals ?? { lcp: null, fcp: null, cls: null, inp: null, ttfb: null });
                heaps.push(jsHeapMb);
                log(
                    `  ${pagePath} #${run}: LCP ${formatMetric('LCP', vitals?.lcp)}, CLS ${formatMetric('CLS', vitals?.cls)}${marks
                        .map((name, at) => `, mark:${name} ${formatMark(vitals?.markTimes?.[at])}`)
                        .join('')}`,
                );
            }

            rows.push(summarizeRuns(pagePath, results, heaps, marks));
        }
    } finally {
        // Best-effort restore: the page may already be gone, and the measurement result stands.
        await bestEffort(session.setCacheDisabled(false));
        if (throttle !== 'none' && session.setNetworkThrottle) {
            await bestEffort(session.setNetworkThrottle('none'));
        }
        if (cpu > 1 && session.setCpuThrottle) {
            await bestEffort(session.setCpuThrottle(1));
        }
        session.close();
    }

    return {
        origin,
        device,
        capabilities: session.capabilities,
        options: { runs, cold, interact },
        rows,
    };
};

const ICON: Record<Rating | 'none', string> = {
    good: '🟢',
    'needs-improvement': '🟡',
    poor: '🔴',
    none: '⚪',
};

const isMetricUnsupported = (name: MetricName, capabilities?: InspectorCapabilities): boolean => {
    if (!capabilities) return false;
    if (name === 'LCP') return !capabilities.lcp;
    if (name === 'CLS') return !capabilities.cls;
    if (name === 'INP') return !capabilities.inp;

    return false;
};

// The collector's LCP label can contain an app-controlled CSS class or custom tag.
const REPORT_LCP_TAGS: ReadonlySet<string> = new Set([
    'img',
    'image',
    'video',
    'p',
    'div',
    'span',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
]);

/** Markdown report with numbered screens, WebKit `n/a` annotations and mark counts. */
export const toMarkdown = (
    { origin, device, capabilities, options, rows }: LabResult,
    date = new Date(),
): string => {
    const cell = (name: MetricName, value: number | null) => {
        if (value === null && isMetricUnsupported(name, capabilities)) return `${ICON.none} n/a`;

        return `${ICON[rateOrNone(name, value) ?? 'none']} ${formatMetric(name, value)}`;
    };
    const hasLongTasks = rows.some((row) => row.longTasks !== undefined);
    const hasHeap = rows.some((row) => row.jsHeapMb !== undefined);
    const hasMarks = rows.some((row) => row.marks && Object.keys(row.marks).length > 0);
    const extraHeaders = [
        ...(hasLongTasks ? ['Long Tasks'] : []),
        ...(hasHeap ? ['JS Heap'] : []),
        ...(hasMarks ? ['Mark count'] : []),
    ];

    const extraCells = (row: LabRow): string[] => [
        ...(hasLongTasks
            ? [row.longTasks ? `${row.longTasks.count} (${row.longTasks.totalMs} ms)` : '—']
            : []),
        ...(hasHeap ? [row.jsHeapMb !== undefined ? `${row.jsHeapMb.toFixed(1)} MB` : '—'] : []),
        ...(hasMarks ? [row.marks ? String(Object.keys(row.marks).length) : '—'] : []),
    ];

    return [
        '# Web Vitals in the WebView',
        '',
        `- When: ${date.toISOString()}`,
        `- What: ${origin}`,
        `- Device: ${device}`,
        `- Runs per screen: ${options.runs} (median), cache: ${options.cold ? 'disabled' : 'normal'}, INP: ${options.interact ? `taps for ${options.interact} s` : 'not measured'}`,
        '',
        `| Screen | ${METRIC_NAMES.join(' | ')} | LCP element | Shifts ≥ 0.01 |${extraHeaders.length ? ` ${extraHeaders.join(' | ')} |` : ''}`,
        `| --- | ${METRIC_NAMES.map(() => '---').join(' | ')} | --- | --- |${extraHeaders.length ? ` ${extraHeaders.map(() => '---').join(' | ')} |` : ''}`,
        ...rows.map((row, index) => {
            const tail = extraCells(row);
            // Number rows in input order; path segments can also contain identifiers.
            const screen = `Screen ${index + 1}`;
            const lcpTag = row.lcpElement?.split('.', 1)[0] ?? '';
            const lcpLabel = REPORT_LCP_TAGS.has(lcpTag) ? lcpTag : '—';

            return `| \`${screen}\` | ${METRIC_NAMES.map((m) => cell(m, row[m])).join(' | ')} | ${lcpLabel} | ${row.shifts.join(', ') || '—'} |${tail.length ? ` ${tail.join(' | ')} |` : ''}`;
        }),
        '',
        'web.dev thresholds: LCP ≤ 2.5 s, FCP ≤ 1.8 s, CLS ≤ 0.1, INP ≤ 200 ms, TTFB ≤ 0.8 s are 🟢; up to 4 s, 3 s, 0.25, 500 ms, 1.8 s are 🟡; above is 🔴.',
        '',
    ].join('\n');
};
