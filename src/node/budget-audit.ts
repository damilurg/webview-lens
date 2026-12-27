// `audit --budget`: the Web Vitals and marks of a page in the WebKit lab against the budgets of `vitals`,
// with its collector. Each run is a first visit: a context of its own, without cache or cookies. What this
// WebKit does not measure is `n/a`: never 0, and never a pass.

import { type Decoder, parseJson, rec, str } from '../shared/decode.ts';
import { METRIC_NAMES, type MetricName } from '../shared/thresholds.ts';
import { sleep } from '../shared/utils.ts';
import type { LabPage } from './drivers/playwright/lab.ts';
import { whenLoaded } from './lab-setup.ts';
import { judgeMarks, type MarkBudgets } from './mark-budgets.ts';
import {
    type BudgetThresholds,
    decodeLabRun,
    formatMark,
    formatMetric,
    type LabRow,
    type LabRun,
    summarizeRuns,
} from './vitals-lab.ts';

/** For requests that the page makes after it has loaded. */
const QUIET_MS = 5000;

/** What the browser has to report for a metric. */
const ENTRY_TYPES: Readonly<Record<MetricName, string>> = {
    LCP: 'largest-contentful-paint',
    FCP: 'paint',
    CLS: 'layout-shift',
    INP: 'event',
    TTFB: 'navigation',
};

const READ_SCRIPT = `JSON.stringify({
    vitals: window.__webviewLensVitals ?? null,
    types: PerformanceObserver.supportedEntryTypes ?? [],
    address: performance.getEntriesByType('navigation')[0]?.name,
})`;

interface Reading {
    run: LabRun;
    supported: readonly MetricName[];
    /** The address that this document was loaded from. */
    address: string | undefined;
}

export const decodeMeasured: Decoder<Reading> = (input) => {
    const answer = rec(input);
    const run = decodeLabRun(answer?.vitals);

    if (!answer || !run) return undefined;

    const types = Array.isArray(answer.types) ? answer.types.map(str) : [];

    return {
        // 0 is how a browser says that it has no time.
        run: { ...run, ttfb: run.ttfb || null },
        supported: METRIC_NAMES.filter((metric) => types.includes(ENTRY_TYPES[metric])),
        address: str(answer.address),
    };
};

export interface Measured {
    values: Readonly<Record<MetricName, number | null>>;
    /** What this WebKit can measure at all. */
    supported: readonly MetricName[];
    /** The answers were handed to the page, not by the network. */
    isRouted: boolean;
}

export interface BudgetCheck {
    /** A Web Vital, or `mark:` and the name of a mark. */
    readonly metric: string;
    readonly status: 'pass' | 'fail' | 'n/a';
    /** null: not measured. */
    readonly value: number | null;
    readonly limit: number;
    readonly detail: string;
}

/** Why a metric has no value here, whatever the page is. */
const unsupportedReason = (
    metric: MetricName,
    { supported, isRouted }: Pick<Measured, 'supported' | 'isRouted'>,
): string | undefined => {
    if (metric === 'INP') {
        return 'nobody taps here: measure it on a phone with `vitals --interact`';
    }
    if (!supported.includes(metric)) return `this WebKit does not measure ${metric}`;
    if (metric === 'TTFB' && isRouted) {
        return 'with --throttle or --remote the browser has no time of the server';
    }

    return undefined;
};

export const judgeBudgets = (
    measured: Measured,
    budgets: BudgetThresholds,
): readonly BudgetCheck[] =>
    METRIC_NAMES.flatMap((metric): BudgetCheck[] => {
        const limit = budgets[metric];
        const value = measured.values[metric];

        if (limit === undefined) return [];

        const reason = unsupportedReason(metric, measured);
        const most = formatMetric(metric, limit);

        if (reason !== undefined) {
            return [{ metric, status: 'n/a', value: null, limit, detail: reason }];
        }
        if (value === null) {
            return [
                {
                    metric,
                    status: 'fail',
                    value,
                    limit,
                    detail: `the page gave no ${metric}: did it show anything?`,
                },
            ];
        }

        const isOver = value > limit;

        return [
            {
                metric,
                status: isOver ? 'fail' : 'pass',
                value,
                limit,
                detail: `${formatMetric(metric, value)}, ${isOver ? 'over the budget of' : 'within'} ${most}`,
            },
        ];
    });

export interface AuditBudgetOptions {
    /** The address that `open` opens. */
    url: string;
    /** A page in a context of its own, opened with the collector of `vitals`. */
    open: () => Promise<
        Pick<LabPage, 'evaluate' | 'quiet' | 'status' | 'closed' | 'isRouted' | 'close'>
    >;
    budgets: BudgetThresholds;
    /** Of the page's own marks. The page has to be opened with `collectorFor` their names. */
    marks?: MarkBudgets;
    /** The median counts. */
    runs: number;
    /** After the page is quiet, for late paints and shifts. Default: 4000, as in `vitals`. */
    settleMs?: number;
    log?: (line: string) => void;
    signal?: AbortSignal;
}

export interface BudgetAudit {
    readonly ok: boolean;
    readonly row: LabRow;
    readonly checks: readonly BudgetCheck[];
}

const withoutFragment = (url: string): string => {
    const parsed = new URL(url);

    parsed.hash = '';

    return parsed.href;
};

/** Rejects when nothing could be measured: that is never a pass. */
export const auditBudget = async ({
    url,
    open,
    budgets,
    marks = new Map(),
    runs,
    settleMs = 4000,
    log,
    signal,
}: AuditBudgetOptions): Promise<BudgetAudit> => {
    const path = new URL(url).pathname;
    const readings: Reading[] = [];
    const names = [...marks.keys()];
    let isRouted = false;

    for (let turn = 1; turn <= runs; turn += 1) {
        signal?.throwIfAborted();

        const page = await open();

        try {
            await whenLoaded(page, { signal });
            await page.quiet(QUIET_MS);
            await sleep(settleMs);
            signal?.throwIfAborted();

            const reading = decodeMeasured(parseJson(str(await page.evaluate(READ_SCRIPT)) ?? ''));

            if (!reading) throw new Error('The page gave no numbers: nothing was measured');
            // The time before it is that of another document.
            if (
                page.isRouted &&
                reading.address !== undefined &&
                withoutFragment(reading.address) !== withoutFragment(url)
            ) {
                throw new Error(
                    `The page went on to another address (${new URL(reading.address).pathname}), and the time before that is unknown here: nothing was measured. Give that address`,
                );
            }
            ({ isRouted } = page);

            // The number of a page whose answers are handed over is no time of a server.
            const run = isRouted ? { ...reading.run, ttfb: null } : reading.run;

            readings.push({ ...reading, run });
            const seen = [
                ...METRIC_NAMES.filter((metric) => budgets[metric] !== undefined).map(
                    (metric) =>
                        `${metric} ${formatMetric(metric, summarizeRuns(path, [run])[metric])}`,
                ),
                ...names.map((name, at) => `mark:${name} ${formatMark(run.markTimes?.[at])}`),
            ];

            log?.(`  #${turn}: ${seen.join(', ')}`);
        } finally {
            await page.close();
        }
    }

    const row = summarizeRuns(
        path,
        readings.map(({ run }) => run),
        [],
        names,
    );
    const supported = readings[0]?.supported ?? [];
    const checks: readonly BudgetCheck[] = [
        ...judgeBudgets({ values: row, supported, isRouted }, budgets),
        ...judgeMarks(row.markTimes, marks),
    ];

    if (checks.every(({ status }) => status === 'n/a')) {
        throw new Error(
            `Nothing was measured: ${checks.map(({ metric, detail }) => `${metric}: ${detail}`).join('; ')}`,
        );
    }

    return { ok: checks.every(({ status }) => status !== 'fail'), row, checks };
};
