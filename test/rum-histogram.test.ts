import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { bucketOf, histogramBounds } from '../src/rum/histogram.ts';
import {
    createRumAggregator,
    estimateQuantile,
    mergeReports,
    type RumReport,
    toPrometheusText,
    type VitalMetric,
} from '../src/rum/server.ts';

/** What the docs promise. */
const PROMISED_ERROR = 0.044;
const PROMISED_ERROR_IN_PROMETHEUS = 0.091;

const vital = (fields: Partial<VitalMetric> = {}): VitalMetric => ({
    name: 'LCP',
    value: 1000,
    rating: 'good',
    path: '/',
    ...fields,
});

/** As another server gets it. */
const overHttp = (report: RumReport): RumReport => JSON.parse(JSON.stringify(report));

/** The same numbers from 0 to 1 in each run. */
const createRandom = (seed: number) => {
    let state = seed;

    return (): number => {
        state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;

        return state / 0x80000000;
    };
};

/** The p-th value of all, by the rule of the aggregator. */
const exactQuantile = (values: readonly number[], q: number): number =>
    [...values].sort((a, b) => a - b)[Math.ceil(q * values.length) - 1] ?? Number.NaN;

const errorOf = (estimate: number, exact: number): number => Math.abs(estimate - exact) / exact;

const createServers = (count: number, options = {}) =>
    Array.from({ length: count }, () => createRumAggregator({ histogram: true, ...options }));

/** `histogram_quantile` of Prometheus over the sum of what servers expose: linear inside a bucket. */
const quantileLikePrometheus = (texts: readonly string[], q: number): number => {
    const byBound = new Map<string, number>();

    for (const text of texts) {
        for (const [, le = '', count] of text.matchAll(
            /^webview_lens_vital_bucket\{.*le="([^"]+)"\} (\d+)$/gm,
        )) {
            byBound.set(le, (byBound.get(le) ?? 0) + Number(count));
        }
    }

    const buckets = [...byBound].map(([le, count]) => ({ le: Number(le.replace('+', '')), count }));
    const rank = q * (buckets.at(-1)?.count ?? 0);
    const index = buckets.findIndex(({ count }) => count >= rank);
    const { le: high, count: atHigh } = buckets[index] ?? { le: Number.NaN, count: 0 };
    const { le: low, count: atLow } = buckets[index - 1] ?? { le: 0, count: 0 };

    return low + ((high - low) * (rank - atLow)) / (atHigh - atLow);
};

describe('Feature: the p75 of all users from several servers', () => {
    it('Given values spread over three servers, When their reports are added up, Then every quantile is within the promised error', () => {
        for (const [name, scale] of [
            ['LCP', 1500],
            ['INP', 90],
            ['TTFB', 8],
            ['CLS', 0.05],
        ] as const) {
            for (let seed = 1; seed <= 25; seed += 1) {
                const random = createRandom(seed * 7919);
                const servers = createServers(3);
                const values: number[] = [];

                for (let i = 0; i < 400; i += 1) {
                    // Most are near the scale, some many times longer, as page loads are.
                    const value = scale * Math.exp(1.2 * (random() + random() + random() - 1.5));

                    values.push(value);
                    // Unequal shares, and each server has pages of its own.
                    servers[Math.floor(3 * random() ** 2)]?.recordVital(
                        vital({ name, value, path: `/p${Math.floor(5 * random())}` }),
                    );
                }

                const { vitals } = mergeReports(servers.map((rum) => overHttp(rum.report())));

                for (const q of [0.01, 0.5, 0.75, 0.95, 1]) {
                    const exact = exactQuantile(values, q);
                    const estimate = estimateQuantile(vitals, q);

                    assert.ok(estimate);
                    assert.equal(estimate.count, 400);
                    assert.ok(estimate.low < exact && exact <= estimate.high, `${name} ${q}`);
                    assert.ok(errorOf(estimate.value, exact) <= PROMISED_ERROR, `${name} ${q}`);
                }
            }
        }
    });

    it('Given a busy fast server and a quiet slow one, Then the p75 is that of all users and not the average of two', () => {
        const [busy, quiet] = [createRumAggregator({ histogram: true }), ...createServers(1)];

        for (let i = 0; i < 950; i += 1) busy.recordVital(vital({ value: 1000 }));
        for (let i = 0; i < 50; i += 1) quiet?.recordVital(vital({ value: 8000 }));

        const servers = [busy, quiet].flatMap((rum) => (rum ? [rum] : []));
        const p75 = estimateQuantile(mergeReports(servers.map((rum) => rum.report())).vitals, 0.75);
        const ofEach = servers.map((rum) => rum.snapshot().vitals[0]?.p75 ?? 0);

        assert.ok(errorOf(p75?.value ?? 0, 1000) <= PROMISED_ERROR);
        assert.equal((ofEach[0] ?? 0) / 2 + (ofEach[1] ?? 0) / 2, 4500);
    });

    it('the same for the timings of a native bridge, and for windows of time', () => {
        const servers = createServers(2, { windowMs: 60_000 });

        for (const [index, rum] of servers.entries()) {
            for (let i = 1; i <= 50; i += 1) {
                rum.recordTiming({ name: 'bridge_init', duration: i * 2 - index, path: '/' });
            }
        }

        for (const reports of [
            servers.map((rum) => rum.report()),
            servers.flatMap((rum) => rum.windows()),
        ]) {
            const p75 = estimateQuantile(mergeReports(reports).timings, 0.75);

            assert.ok(errorOf(p75?.value ?? 0, 75) <= PROMISED_ERROR);
        }
    });
});

describe('buckets', () => {
    it('grow by the same share, so the error is known for any value between the ends', () => {
        for (const name of ['LCP', 'bridge_init', 'CLS']) {
            const bounds = histogramBounds(name);

            for (const [index, high] of bounds.entries()) {
                const low = bounds[index - 1];

                if (low === undefined) continue;
                assert.ok((high - low) / (high + low) <= PROMISED_ERROR);
                assert.ok(high / low - 1 <= PROMISED_ERROR_IN_PROMETHEUS);
            }
        }
        assert.deepEqual(
            [
                histogramBounds('LCP').length,
                histogramBounds('LCP')[0],
                histogramBounds('LCP').at(-1),
            ],
            [129, 1, 65536],
        );
        assert.deepEqual([histogramBounds('CLS').length, histogramBounds('CLS').at(-1)], [97, 4]);
    });

    it('a value on a bound belongs under it, one above it to the next', () => {
        for (const [name, value, bound] of [
            ['LCP', 0, '1'],
            ['LCP', 1, '1'],
            ['LCP', 1.0001, '1.09051'],
            ['LCP', 1024, '1024'],
            ['LCP', 1024.1, '1116.68'],
            ['LCP', 65536, '65536'],
            ['LCP', 65537, '+Inf'],
            ['LCP', Number.MAX_VALUE, '+Inf'],
            ['CLS', 0, '0.000976563'],
            ['CLS', 0.25, '0.25'],
            ['CLS', 5, '+Inf'],
        ] as const) {
            assert.deepEqual(bucketOf(name, value), { [bound]: 1 }, `${name} ${value}`);
        }
    });

    it('are in reports and the snapshot only with `histogram`', () => {
        const on = createRumAggregator({ histogram: true, totals: false });
        const off = createRumAggregator();

        for (const rum of [off, on]) {
            rum.recordVital(vital({ value: 1000 }));
            rum.recordVital(vital({ value: 1001 }));
            rum.recordVital(vital({ value: 5000 }));
            rum.recordTiming({ name: 'bridge_init', duration: 40, path: '/' });
        }

        assert.doesNotMatch(JSON.stringify([off.report(), off.snapshot()]), /buckets/);
        assert.deepEqual(on.report().vitals[0]?.buckets, { '1024': 2, '5311.85': 1 });
        assert.deepEqual(on.snapshot().vitals[0]?.buckets, { '1024': 2, '5311.85': 1 });
        assert.deepEqual(on.snapshot().timings[0]?.buckets, { '41.4989': 1 });
        assert.equal(on.snapshot().vitals[0]?.sum, 7001);
        assert.equal(on.snapshot().vitals[0]?.good, undefined);
        assert.equal(on.snapshot().overflow, undefined);
    });

    it('a report, a snapshot and a merged report are not changed by what comes later', () => {
        const [rum] = createServers(1);

        assert.ok(rum);
        rum.recordVital(vital());

        const [report, snapshot] = [rum.report(), rum.snapshot()];
        const merged = mergeReports([report, report]);

        rum.recordVital(vital());
        for (const { buckets } of [...report.vitals, ...snapshot.vitals]) {
            assert.deepEqual(buckets, { '1024': 1 });
        }
        assert.deepEqual(merged.vitals[0]?.buckets, { '1024': 2 });
    });
});

describe('estimateQuantile', () => {
    const of = (values: readonly number[], name: VitalMetric['name'] = 'LCP') => {
        const rum = createRumAggregator({ histogram: true });

        for (const value of values) rum.recordVital(vital({ name, value }));

        return rum.report().vitals;
    };

    it('says how far the quantile can be: between low and high', () => {
        const estimate = estimateQuantile(of([2000]), 0.75);

        assert.deepEqual([estimate?.low, estimate?.high], [1878.02, 2048]);
        assert.ok(estimate && estimate.value > 1950 && estimate.value < 1970);
    });

    it('no values are no quantile, and not 0', () => {
        assert.equal(estimateQuantile([], 0.75), undefined);
        assert.equal(estimateQuantile([{ name: 'LCP', count: 0 }], 0.75), undefined);
    });

    it('beyond the ends it does not make up a number', () => {
        assert.deepEqual(estimateQuantile(of([0, 0, 0.0001], 'CLS'), 0.75), {
            value: 0,
            low: 0,
            high: 0.000976563,
            count: 3,
        });
        assert.deepEqual(estimateQuantile(of([1e9]), 0.75), {
            value: 65536,
            low: 65536,
            high: Infinity,
            count: 1,
        });
    });

    it('refuses what has no answer: other metrics together, a server without buckets, a wrong share', () => {
        const without = createRumAggregator();

        without.recordVital(vital());

        const reports = [...createServers(1)].map((rum) => {
            rum.recordVital(vital());

            return rum.report();
        });

        assert.throws(
            () => estimateQuantile([...of([1]), ...of([1], 'INP')], 0.75),
            /one metric only, got LCP, INP/,
        );
        assert.throws(
            () => estimateQuantile([...of([1]), ...without.report().vitals], 0.75),
            /`histogram: true` on every server/,
        );
        // Added up, they are one series, and its histogram would be that of a part of the users.
        for (const order of [
            [...reports, without.report(), ...reports],
            [without.report(), ...reports],
        ]) {
            const { vitals } = mergeReports(order);

            assert.equal(vitals[0]?.count, order.length);
            assert.throws(() => estimateQuantile(vitals, 0.75), /on every server/);
        }
        for (const q of [0, -1, 1.01, 75, Number.NaN]) {
            assert.throws(() => estimateQuantile(of([1]), q), /above 0 and up to 1/);
        }
    });
});

describe('/metrics with a histogram', () => {
    it('has every bound on every server, growing counts, and +Inf equal to the count', () => {
        const [a, b] = createServers(2);

        assert.ok(a && b);
        a.recordVital(vital({ value: 1000 }));
        a.recordVital(vital({ value: 1_000_000, rating: 'poor' }));
        b.recordVital(vital({ value: 3 }));
        b.recordVital(vital({ name: 'CLS', value: 0.1 }));
        b.recordTiming({ name: 'bridge_init', duration: 40, path: '/' });

        const [textA, textB] = [a, b].map((rum) => toPrometheusText(rum.snapshot()));
        const boundsOf = (text = '', name: string) =>
            [
                ...text.matchAll(
                    new RegExp(`_bucket\\{name="${name}",.*le="([^"]+)"\\} (\\d+)`, 'g'),
                ),
            ].map(([, le, count]) => [le, Number(count)] as const);

        assert.deepEqual(
            boundsOf(textA, 'LCP').map(([le]) => le),
            [...histogramBounds('LCP').map(String), '+Inf'],
        );
        assert.deepEqual(
            boundsOf(textA, 'LCP').map(([le]) => le),
            boundsOf(textB, 'LCP').map(([le]) => le),
        );
        assert.equal(boundsOf(textB, 'CLS').length, 98);
        assert.equal(boundsOf(textB, 'bridge_init').length, 130);

        const counts = boundsOf(textA, 'LCP').map(([, count]) => count);

        assert.deepEqual(
            counts,
            [...counts].sort((x, y) => x - y),
        );
        for (const line of [
            '# TYPE webview_lens_vital histogram',
            'webview_lens_vital_bucket{name="LCP",path="/",env="unknown",le="939.012"} 0',
            'webview_lens_vital_bucket{name="LCP",path="/",env="unknown",le="1024"} 1',
            'webview_lens_vital_bucket{name="LCP",path="/",env="unknown",le="65536"} 1',
            'webview_lens_vital_bucket{name="LCP",path="/",env="unknown",le="+Inf"} 2',
            'webview_lens_vital_sum{name="LCP",path="/",env="unknown"} 1001000',
            'webview_lens_vital_count{name="LCP",path="/",env="unknown"} 2',
        ]) {
            assert.ok(textA?.split('\n').includes(line), `no line: ${line}`);
        }
        assert.match(textB ?? '', /# TYPE webview_lens_timing histogram/);
    });

    it('the rule of histogram_quantile over the sum of servers stays within the promised error', () => {
        for (let seed = 1; seed <= 25; seed += 1) {
            const random = createRandom(seed * 104_729);
            const servers = createServers(3);
            const values: number[] = [];

            for (let i = 0; i < 400; i += 1) {
                const value = 200 + 6000 * random() ** 3;

                values.push(value);
                servers[Math.floor(3 * random())]?.recordVital(vital({ value }));
            }

            const texts = servers.map((rum) => toPrometheusText(rum.snapshot()));

            for (const q of [0.5, 0.75, 0.95]) {
                assert.ok(
                    errorOf(quantileLikePrometheus(texts, q), exactQuantile(values, q)) <=
                        PROMISED_ERROR_IN_PROMETHEUS,
                );
            }
        }
    });
});
