import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    checkBudgets,
    COLLECTOR,
    findUnmeasured,
    formatMetric,
    type LabResult,
    median,
    parseBudgets,
    toMarkdown,
    measureVitals,
} from '../src/node/vitals-lab.ts';
import { rate } from '../src/shared/thresholds.ts';

describe('median', () => {
    it('odd and even counts, nulls skipped', () => {
        assert.equal(median([3, null, 1, 2]), 2);
        assert.equal(median([4, 1, 3, 2]), 2.5);
    });

    it('no values: null', () => {
        assert.equal(median([null, undefined]), null);
    });
});

describe('rate', () => {
    it('boundaries belong to the better rating', () => {
        assert.equal(rate('LCP', 2500), 'good');
        assert.equal(rate('LCP', 4000), 'needs-improvement');
        assert.equal(rate('LCP', 4001), 'poor');
    });
});

describe('report', () => {
    it('formats CLS unitless and the rest in ms', () => {
        assert.equal(formatMetric('CLS', 0.12345), '0.123');
        assert.equal(formatMetric('LCP', 1234.6), '1235 ms');
        assert.equal(formatMetric('INP', null), '—');
    });

    it('markdown has a rated row per screen', () => {
        const markdown = toMarkdown(
            {
                origin: 'https://stand.example.test',
                device: 'Android WebView',
                options: { runs: 3, cold: true, interact: 0 },
                rows: [
                    {
                        path: '/',
                        LCP: 1200,
                        FCP: 900,
                        CLS: 0.3,
                        INP: null,
                        TTFB: 300,
                        lcpElement: 'img',
                        shifts: [0.3],
                    },
                ],
            },
            new Date('2026-01-01T00:00:00Z'),
        );

        assert.match(
            markdown,
            /\| `Screen 1` \| 🟢 1200 ms \| 🟢 900 ms \| 🔴 0\.300 \| ⚪ — \| 🟢 300 ms \| img \| 0\.3 \|/,
        );
        assert.match(markdown, /cache: disabled/);
    });

    it('shares only allowlisted LCP tags and mark counts, keeping the raw measurements', () => {
        const row = {
            path: '/orders',
            LCP: 1200,
            FCP: 900,
            CLS: 0,
            INP: null,
            TTFB: 300,
            lcpElement: 'img.private-class',
            shifts: [],
            marks: { 'private-mark': 112, 'private-mark-2': 223 },
        };
        const { marks, ...withoutMarks } = row;
        const markdown = toMarkdown({
            origin: 'https://stand.example.test',
            device: 'Android WebView',
            options: { runs: 1, cold: false, interact: 0 },
            rows: [
                row,
                { ...row, lcpElement: 'private-element', marks: {} },
                { ...withoutMarks, lcpElement: 'video' },
            ],
        });

        assert.ok(!markdown.includes('private-'));
        assert.match(markdown, /Mark count/);
        assert.ok(markdown.includes('| img | — | 2 |'));
        assert.ok(markdown.includes('| — | — | 0 |'));
        assert.ok(markdown.includes('| video | — | — |'));
        assert.equal(row.lcpElement, 'img.private-class');
        assert.equal(row.marks, marks);
        assert.deepEqual(marks, { 'private-mark': 112, 'private-mark-2': 223 });
    });

    it('numbers screens in input order without disclosing paths, queries or fragments', () => {
        const path = '/orders/private-id?view=private-query#private-anchor';
        const row = {
            path,
            LCP: 1200,
            FCP: 900,
            CLS: 0.1,
            INP: null,
            TTFB: 300,
            lcpElement: 'img',
            shifts: [],
        };
        const markdown = toMarkdown({
            origin: 'https://stand.example.test',
            device: 'Android WebView',
            options: { runs: 1, cold: false, interact: 0 },
            rows: [row, { ...row, path: '/orders#private-fragment', LCP: 1600 }],
        });

        assert.ok(!markdown.includes('private-'));
        assert.ok(!markdown.includes('/orders'));
        assert.match(markdown, /\| `Screen 1` \| 🟢 1200 ms/);
        assert.match(markdown, /\| `Screen 2` \| 🟢 1600 ms/);
        assert.ok(markdown.includes('https://stand.example.test'));
        assert.ok(markdown.includes('Android WebView'));
        assert.equal(row.path, path);
    });

    it('the in-page collector is valid JavaScript', () => {
        assert.doesNotThrow(() => new Function(COLLECTOR));
    });
});

describe('budgets', () => {
    it('parses valid budget specs and rejects unknown metrics or negative values', () => {
        assert.deepEqual(parseBudgets('lcp=2500, cls=0.1 , TTFB=800'), {
            LCP: 2500,
            CLS: 0.1,
            TTFB: 800,
        });
        assert.throws(() => parseBudgets('unknown=100'), /Unknown budget metric/);
        assert.throws(() => parseBudgets('lcp=-10'), /Invalid budget value/);
    });

    it('returns empty array when all measured metrics are within limits', () => {
        const violations = checkBudgets(
            {
                origin: 'https://stand.example.test',
                device: 'Android',
                options: { runs: 1, cold: false, interact: 0 },
                rows: [
                    {
                        path: '/',
                        LCP: 1500,
                        FCP: 800,
                        CLS: 0.02,
                        INP: null,
                        TTFB: 200,
                        lcpElement: null,
                        shifts: [],
                    },
                ],
            },
            { LCP: 2500, CLS: 0.1 },
        );

        assert.deepEqual(violations, []);
    });
});

describe('a budget of a metric that was not measured', () => {
    const lab = (row: Partial<LabResult['rows'][number]>, more: Partial<LabResult> = {}) => ({
        origin: 'https://stand.example.test',
        device: 'phone',
        options: { runs: 1, cold: false, interact: 0 },
        rows: [
            {
                ...{ path: '/', LCP: 1, FCP: 1, CLS: 0, INP: 1, TTFB: 1 },
                ...{ lcpElement: null, shifts: [], ...row },
            },
        ],
        ...more,
    });
    const iphone = { lcp: false, cls: false, inp: false, cdpFetchOverride: false };

    it('is found on every screen, only for the metrics of the budget', () => {
        const result = lab({ CLS: null, INP: null });
        const [row] = result.rows;

        assert.ok(row);

        const two = { ...result, rows: [row, { ...row, path: '/cart', LCP: null }] };

        assert.deepEqual(
            findUnmeasured(two, { LCP: 2500, CLS: 0.1 }).map(({ path, metric, limit }) => [
                path,
                metric,
                limit,
            ]),
            [
                ['/', 'CLS', 0.1],
                ['/cart', 'LCP', 2500],
                ['/cart', 'CLS', 0.1],
            ],
        );
        assert.deepEqual(findUnmeasured(two, {}), []);
    });

    it('0 is measured, but not for TTFB: a browser says so when it has no time', () => {
        const zero = lab({ LCP: 0, FCP: 0, CLS: 0, INP: 0, TTFB: 0 });
        const all = { LCP: 1, FCP: 1, CLS: 1, INP: 1, TTFB: 1 };

        assert.deepEqual(
            findUnmeasured(zero, all).map(({ metric }) => metric),
            ['TTFB'],
        );
    });

    it('says why, and what to do', () => {
        const why = (result: LabResult, budgets: Parameters<typeof findUnmeasured>[1]) =>
            findUnmeasured(result, budgets)[0]?.detail ?? '';
        const taps = { options: { runs: 1, cold: false, interact: 20 } };

        assert.match(
            why(lab({ CLS: null }, { capabilities: iphone }), { CLS: 0.1 }),
            /^not measured: .*Leave CLS out of the budget for this phone/,
        );
        assert.match(why(lab({ INP: null }), { INP: 200 }), /add --interact 20/);
        assert.match(
            why(lab({ INP: null }, { capabilities: iphone }), { INP: 200 }),
            /add --interact 20/,
        );
        assert.match(why(lab({ INP: null }, taps), { INP: 200 }), /no tap was measured in 20 s/);
        assert.match(why(lab({ LCP: null }), { LCP: 1 }), /the page gave no LCP/);
    });

    it('checkBudgets of the library is as before: only what is over its limit', () => {
        assert.deepEqual(checkBudgets(lab({ CLS: null }), { CLS: 0.1 }), []);
    });
});

describe('lab vitals on iOS (found on iOS 26.6)', () => {
    it('keeps CLS n/a (null) where layout-shift entries do not exist', () => {
        assert.match(COLLECTOR, /cls: clsSupported \? 0 : null/);
    });

    it('does not hand the Android forward port to the iOS driver', async () => {
        let seenPort: unknown = 'not called';
        const target = {
            id: 'p1',
            platform: 'ios' as const,
            type: 'page',
            url: 'https://stand.test/',
            title: '',
            debuggerUrl: 'ws://x',
        };
        const driver = {
            platform: 'ios' as const,
            listDevices: () => [],
            isAvailable: () => true,
            diagnose: async () => '',
            doctor: async () => ({ platform: 'ios' as const, checks: [], targets: [] }),
            listTargets: async () => [target],
            getDeviceDescription: async () => 'iPhone',
            waitForTarget: async (_predicate: unknown, options: { port?: unknown } = {}) => {
                seenPort = options.port;

                return target;
            },
            connectInspector: async () => {
                let resolveClosed!: () => void;

                return {
                    platform: 'ios' as const,
                    capabilities: { lcp: true, cls: false, inp: false, cdpFetchOverride: false },
                    evaluate: async <T>() =>
                        JSON.stringify({ lcp: 80, fcp: 30, cls: null, inp: null, ttfb: 20 }) as T,
                    addInitScript: async () => undefined,
                    navigate: async () => undefined,
                    reload: async () => undefined,
                    setCacheDisabled: async () => undefined,
                    close: () => resolveClosed(),
                    closed: new Promise<void>((resolve) => {
                        resolveClosed = resolve;
                    }),
                };
            },
        };

        await measureVitals({ driver, paths: ['/'], runs: 1, settleMs: 0, log: () => undefined });
        assert.equal(seenPort, undefined);
    });
});
