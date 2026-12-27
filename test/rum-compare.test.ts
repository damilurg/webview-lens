import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    type CompareOptions,
    compareReleases,
    decodeReports,
    type MetricComparison,
} from '../src/rum/compare.ts';
import {
    createRumAggregator,
    type RumAggregator,
    type RumAggregatorOptions,
    type RumReport,
    type VitalMetric,
} from '../src/rum/server.ts';
import { rate } from '../src/shared/thresholds.ts';

const SERVER: RumAggregatorOptions = { histogram: true, maxReleases: 5 };

/** Random numbers that are the same in each run (mulberry32), from 0 to 1. */
const createRandom = (seed: number) => {
    let state = seed;

    return (): number => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);

        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;

        return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
    };
};

/** Load times are spread like this: most are near the middle, some are many times longer. */
const spread = (random: () => number, median: number): number =>
    median *
    Math.exp(0.6 * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()));

interface Traffic {
    release: string;
    events: number;
    value: () => number;
    name?: VitalMetric['name'];
    path?: string;
    env?: 'android-webview' | 'ios-wkwebview';
    environment?: 'production' | 'lab';
}

const send = (
    rum: RumAggregator,
    {
        release,
        events,
        value,
        name = 'LCP',
        path = '/',
        env = 'android-webview',
        environment = 'production',
    }: Traffic,
): void => {
    for (let index = 0; index < events; index += 1) {
        const measured = value();

        rum.recordVital({
            name,
            value: measured,
            rating: rate(name, measured),
            path,
            schema: 'webview-lens/1',
            eventId: '0'.repeat(32),
            environment,
            runtime: env,
            release,
        });
    }
};

const sendTimings = (
    rum: RumAggregator,
    { release, events, value }: Pick<Traffic, 'release' | 'events' | 'value'>,
): void => {
    for (let index = 0; index < events; index += 1) {
        rum.recordTiming({
            name: 'bridge-ready',
            duration: value(),
            path: '/',
            schema: 'webview-lens/1',
            eventId: '0'.repeat(32),
            environment: 'production',
            runtime: 'android-webview',
            release,
        });
    }
};

const reportOf = (traffic: readonly Traffic[], options = SERVER): RumReport => {
    const rum = createRumAggregator(options);

    traffic.forEach((one) => send(rum, one));

    return rum.report();
};

/** As the command does it: each report is read from JSON. */
const compare = (reports: readonly RumReport[], options: Partial<CompareOptions> = {}) =>
    compareReleases(decodeReports(JSON.parse(JSON.stringify(reports))) ?? [], {
        baseline: '1.4',
        candidate: '1.5',
        minEvents: 500,
        ...options,
    });

const find = (
    comparisons: readonly MetricComparison[],
    { metric = 'LCP', env = 'android-webview', path = null as string | null } = {},
): MetricComparison => {
    const found = comparisons.find(
        (one) => one.metric === metric && one.env === env && one.path === path,
    );

    assert.ok(found, `${metric} ${env} ${path} in ${JSON.stringify(comparisons)}`);

    return found;
};

const isBetween = (value: number | null | undefined, low: number, high: number): boolean =>
    typeof value === 'number' && value >= low && value <= high;

const always = (value: number) => () => value;

/** Between 1 s and `top`, evenly: quantiles are known. */
const evenly = (top: number) => {
    let index = 0;

    return () => 1000 + ((top - 1000) * (index++ % 1000)) / 1000;
};

describe('comparing two releases', () => {
    it('a slower release is worse, and the p75 of all its users is inside the bounds', () => {
        const { comparisons } = compare([
            reportOf([
                { release: '1.4', events: 5000, value: evenly(2000) },
                { release: '1.5', events: 5000, value: evenly(3000) },
            ]),
        ]);
        const lcp = find(comparisons);

        // The real p75 are 1750 and 2500 ms.
        assert.equal(lcp.status, 'worse');
        assert.equal(lcp.baseline.events, 5000);
        assert.ok(Math.abs((lcp.baseline.p75?.value ?? 0) / 1750 - 1) < 0.045);
        assert.ok(Math.abs((lcp.candidate.p75?.value ?? 0) / 2500 - 1) < 0.045);
        assert.ok(isBetween(lcp.candidate.p75?.low, 2100, 2500), JSON.stringify(lcp));
        assert.ok(isBetween(lcp.candidate.p75?.high, 2500, 2900), JSON.stringify(lcp));
        assert.equal(lcp.baseline.good, 1);
    });

    it('the other way round it is better', () => {
        const report = reportOf([
            { release: '1.4', events: 5000, value: evenly(3000) },
            { release: '1.5', events: 5000, value: evenly(2000) },
        ]);

        assert.equal(find(compare([report]).comparisons).status, 'better');
    });

    it('a handful of events says nothing of the p75 of all users', () => {
        const report = reportOf([
            { release: '1.4', events: 3, value: always(1000) },
            { release: '1.5', events: 3, value: always(1000) },
        ]);
        const { baseline, possibleIncrease } = find(compare([report]).comparisons);

        assert.equal(baseline.p75?.low, 0);
        assert.equal(baseline.p75?.high, null);
        assert.equal(possibleIncrease, null);
    });

    it('the time is that of all reports together, in any order', () => {
        const [early, late] = [
            [10, 20],
            [30, 40],
        ].map(([from = 0, to = 0]) => ({
            ...reportOf([
                { release: '1.4', events: 1, value: always(1) },
                { release: '1.5', events: 1, value: always(1) },
            ]),
            from,
            to,
        }));

        assert.ok(early && late);
        for (const reports of [
            [early, late],
            [late, early],
        ]) {
            const { from, to } = compare(reports);

            assert.deepEqual([from, to], [10, 40]);
        }
    });

    it('few events are insufficient data, never a pass, even when all of them are slow', () => {
        const report = reportOf([
            { release: '1.4', events: 5000, value: evenly(2000) },
            { release: '1.5', events: 499, value: always(9000) },
        ]);
        const lcp = find(compare([report]).comparisons);

        assert.equal(lcp.status, 'insufficient-data');
        assert.equal(lcp.candidate.events, 499);
        assert.equal(find(compare([report], { minEvents: 499 }).comparisons).status, 'worse');
        // It does not matter which of the two has few.
        assert.equal(
            find(compare([report], { baseline: '1.5', candidate: '1.4' }).comparisons).status,
            'insufficient-data',
        );
    });

    it('a metric or a page that the new release has no events of is insufficient data, not 0', () => {
        const { comparisons } = compare([
            reportOf([
                { release: '1.4', events: 1000, value: evenly(2000), path: '/old' },
                { release: '1.4', events: 1000, value: evenly(300), name: 'INP' },
                { release: '1.5', events: 1000, value: evenly(2000), path: '/new' },
            ]),
        ]);

        for (const where of [{ path: '/old' }, { path: '/new' }, { metric: 'INP' }]) {
            assert.equal(find(comparisons, where).status, 'insufficient-data', String(where));
        }

        const { candidate, possibleIncrease } = find(comparisons, { metric: 'INP' });

        assert.deepEqual(candidate, { events: 0, p75: null, good: null });
        assert.equal(possibleIncrease, null);
    });

    it('a difference inside the error of the histogram is none', () => {
        // Values of two neighbouring buckets, 1 ms apart: their estimates are 9% apart.
        const report = reportOf([
            { release: '1.4', events: 50_000, value: always(2048) },
            { release: '1.5', events: 50_000, value: always(2049) },
        ]);
        const lcp = find(compare([report]).comparisons);

        assert.notEqual(lcp.baseline.p75?.value, lcp.candidate.p75?.value);
        assert.equal(lcp.status, 'no-difference');
        // … and how much slower it may still be is told.
        assert.ok(isBetween(lcp.possibleIncrease, 1, 500), JSON.stringify(lcp));
    });

    it('a difference nobody can notice is none: 2 ms, or a shift of 0.004', () => {
        const report = reportOf([
            { release: '1.4', events: 5000, value: always(2), name: 'TTFB' },
            { release: '1.5', events: 5000, value: always(4), name: 'TTFB' },
            { release: '1.4', events: 5000, value: always(0.002), name: 'CLS' },
            { release: '1.5', events: 5000, value: always(0.006), name: 'CLS' },
            { release: '1.4', events: 5000, value: always(0.02), path: '/cls', name: 'CLS' },
            { release: '1.5', events: 5000, value: always(0.05), path: '/cls', name: 'CLS' },
        ]);
        const { comparisons } = compare([report]);

        assert.equal(find(comparisons, { metric: 'TTFB' }).status, 'no-difference');
        assert.equal(find(comparisons, { metric: 'CLS', path: '/' }).status, 'no-difference');
        assert.equal(find(comparisons, { metric: 'CLS', path: '/cls' }).status, 'worse');
    });

    it('fewer good ones are worse, also when the p75 moved less than its error', () => {
        const nearThreshold = (slow: number) => {
            let index = 0;

            return () => (index++ % 100 < slow ? 2550 : 2450);
        };
        const report = reportOf([
            { release: '1.4', events: 20_000, value: nearThreshold(20) },
            { release: '1.5', events: 20_000, value: nearThreshold(40) },
        ]);
        const lcp = find(compare([report]).comparisons);

        assert.equal(lcp.status, 'worse');
        assert.equal(lcp.baseline.good, 0.8);
        assert.equal(lcp.candidate.good, 0.6);
        assert.equal(
            find(compare([report], { baseline: '1.5', candidate: '1.4' }).comparisons).status,
            'better',
        );
    });

    it('one point of good ones less is no difference, however many events there are', () => {
        const share = (good: number) => {
            let index = 0;

            return () => (index++ % 100 < good ? 2450 : 2550);
        };
        const report = reportOf([
            { release: '1.4', events: 200_000, value: share(80) },
            { release: '1.5', events: 200_000, value: share(79) },
        ]);

        assert.equal(find(compare([report]).comparisons).status, 'no-difference');
    });

    it('containers are never put together: more phones of the slow kind are no slower release', () => {
        const { comparisons } = compare([
            reportOf([
                { release: '1.4', events: 9000, value: evenly(1500), env: 'ios-wkwebview' },
                { release: '1.4', events: 1000, value: evenly(6000) },
                { release: '1.5', events: 1000, value: evenly(1500), env: 'ios-wkwebview' },
                { release: '1.5', events: 9000, value: evenly(6000) },
            ]),
        ]);

        assert.deepEqual(
            new Set(comparisons.map(({ status }) => status)),
            new Set(['no-difference']),
        );
        assert.deepEqual(
            [...new Set(comparisons.map(({ env }) => env))],
            ['android-webview', 'ios-wkwebview'],
        );
    });

    it('finds the page and the container that got slower', () => {
        const { comparisons } = compare([
            reportOf(
                (['android-webview', 'ios-wkwebview'] as const).flatMap((env) =>
                    ['/', '/cart'].flatMap((path) => [
                        { release: '1.4', events: 2000, value: evenly(2000), env, path },
                        {
                            release: '1.5',
                            events: 2000,
                            value: evenly(
                                env === 'ios-wkwebview' && path === '/cart' ? 5000 : 2000,
                            ),
                            env,
                            path,
                        },
                    ]),
                ),
            ),
        ]);
        const worse = comparisons.filter(({ status, path }) => status === 'worse' && path);

        assert.deepEqual(
            worse.map(({ env, path }) => [env, path]),
            [['ios-wkwebview', '/cart']],
        );
    });

    it('timings of your own are compared by the p75, and have no good ones', () => {
        const rum = createRumAggregator(SERVER);

        sendTimings(rum, { release: '1.4', events: 1000, value: always(200) });
        sendTimings(rum, { release: '1.5', events: 1000, value: always(700) });

        const timing = find(compare([rum.report()]).comparisons, { metric: 'bridge-ready' });
        const back = compare([rum.report()], { baseline: '1.5', candidate: '1.4' }).comparisons;

        assert.equal(find(back, { metric: 'bridge-ready' }).status, 'better');

        assert.equal(timing.status, 'worse');
        assert.equal(timing.baseline.good, null);
    });

    it('without a histogram on every server there is no p75: only a fall of the good ones shows', () => {
        const totals = { totals: true, maxReleases: 5 };
        const slower = [
            { release: '1.4', events: 1000, value: always(1000) },
            { release: '1.5', events: 1000, value: always(2400) },
        ];
        const alone = find(compare([reportOf(slower, totals)]).comparisons);
        const mixed = find(compare([reportOf(slower), reportOf(slower, totals)]).comparisons);

        // All are good, and 1.5 takes twice as long: "no difference" would be wrong.
        for (const { status, baseline, possibleIncrease } of [alone, mixed]) {
            assert.equal(status, 'n/a');
            assert.equal(baseline.p75, null);
            assert.equal(possibleIncrease, null);
        }

        const poor = reportOf(
            [
                { release: '1.4', events: 1000, value: always(1000) },
                { release: '1.5', events: 1000, value: always(5000) },
            ],
            totals,
        );

        assert.equal(find(compare([poor]).comparisons).status, 'worse');
    });

    it('several servers and windows give what one server would', () => {
        const random = createRandom(7);
        const one = createRumAggregator(SERVER);
        const several = [1, 2, 3].map(() => createRumAggregator(SERVER));

        for (let index = 0; index < 6000; index += 1) {
            const event: Traffic = {
                release: index % 2 ? '1.5' : '1.4',
                events: 1,
                value: always(spread(random, index % 2 ? 1500 : 1000)),
                path: random() < 0.5 ? '/' : '/cart',
            };

            send(one, event);
            send(several[Math.floor(random() * 3)] ?? one, event);
        }

        assert.deepEqual(
            compare(several.map((rum) => rum.report())).comparisons,
            compare([one.report()]).comparisons,
        );
    });

    it('takes real users only: not the lab, and not events without an envelope', () => {
        const rum = createRumAggregator(SERVER);

        send(rum, { release: '1.4', events: 1000, value: evenly(2000) });
        send(rum, { release: '1.5', events: 1000, value: evenly(2000) });
        send(rum, { release: '1.5', events: 5000, value: always(9000), environment: 'lab' });
        rum.recordVital({ name: 'LCP', value: 9000, rating: 'poor', path: '/' });

        const { comparisons } = compare([rum.report()]);

        assert.equal(find(comparisons).status, 'no-difference');
        assert.equal(find(comparisons).candidate.events, 1000);
        assert.deepEqual([...new Set(comparisons.map(({ env }) => env))], ['android-webview']);
    });

    it('a release that is not in the reports is an error that names those that are', () => {
        const report = reportOf([
            { release: '1.4', events: 1, value: always(1) },
            { release: '1.5.0', events: 1, value: always(1) },
            { release: '1.5', events: 1, value: always(1), environment: 'lab' },
        ]);

        assert.throws(() => compare([report]), /release 1\.5\b.*production.*1\.4, 1\.5\.0/s);
        assert.throws(() => compare([reportOf([])]), /release 1\.4\b.*none.*maxReleases/s);
        assert.throws(() => compare([report], { candidate: '1.4' }), /two different releases/);
    });

    it('events that found no room on a server are told, because they are in no number', () => {
        const report = reportOf(
            [
                { release: '1.4', events: 10, value: always(1) },
                { release: '1.5', events: 10, value: always(1) },
                { release: '1.5', events: 7, value: always(1), path: '/late' },
            ],
            { ...SERVER, maxSeries: 2 },
        );

        assert.equal(compare([report, report]).leftOut, 14);
    });

    it('raises no alarm by chance: 525 comparisons of a release with itself', () => {
        const random = createRandom(2026);
        const counts = [500, 700, 1500, 4000];
        let comparisons = 0;

        for (let round = 0; round < 25; round += 1) {
            const rum = createRumAggregator({ ...SERVER, maxSeries: 1000 });

            for (let page = 0; page < 20; page += 1) {
                for (const [release, offset] of [
                    ['1.4', 0],
                    ['1.5', 1],
                ] as const) {
                    send(rum, {
                        release,
                        events: counts[(page + offset * round) % 4] ?? 500,
                        // Around the threshold of 2500 ms, where the good ones move most.
                        value: () => spread(random, 1700),
                        path: `/p${page}`,
                    });
                }
            }

            const all = compare([rum.report()]).comparisons;

            comparisons += all.length;
            assert.deepEqual(
                all.filter(({ status }) => status !== 'no-difference'),
                [],
            );
        }
        assert.equal(comparisons, 525);
    });

    it('a p75 that is a third longer is found with 2000 events of each', () => {
        const random = createRandom(11);

        for (let round = 0; round < 50; round += 1) {
            const report = reportOf([
                { release: '1.4', events: 2000, value: () => spread(random, 1500) },
                { release: '1.5', events: 2000, value: () => spread(random, 2000) },
            ]);

            assert.equal(find(compare([report]).comparisons).status, 'worse');
        }
    });

    it('beyond the scale nobody knows by how much', () => {
        const report = reportOf([
            { release: '1.4', events: 1000, value: always(1000) },
            { release: '1.5', events: 1000, value: always(100_000) },
        ]);
        const { status, candidate, possibleIncrease } = find(compare([report]).comparisons);

        assert.equal(status, 'worse');
        assert.equal(candidate.p75?.high, null);
        assert.equal(possibleIncrease, null);
    });
});

describe('reading the reports of a file', () => {
    const report = reportOf([{ release: '1.4', events: 3, value: always(1000) }]);
    const copy = (): Record<string, unknown> & { vitals: Record<string, unknown>[] } =>
        JSON.parse(JSON.stringify(report));

    it('takes a report, and a list of windows', () => {
        assert.equal(decodeReports(copy())?.length, 1);
        assert.equal(decodeReports([copy(), copy()])?.length, 2);
        assert.deepEqual(decodeReports([]), []);
        assert.equal(decodeReports(copy())?.[0]?.vitals[0]?.count, 3);
    });

    it('refuses a file with anything broken: numbers left out in silence would be a wrong answer', () => {
        const broken: ((into: ReturnType<typeof copy>) => void)[] = [
            (into) => (into.schema = 'webview-lens/report-2'),
            (into) => delete into.vitals[0]?.count,
            (into) => Object.assign(into.vitals[0] ?? {}, { count: -3 }),
            (into) => Object.assign(into.vitals[0] ?? {}, { count: 2.5 }),
            (into) => Object.assign(into.vitals[0] ?? {}, { good: 4 }),
            (into) => delete into.vitals[0]?.good,
            (into) => Object.assign(into.vitals[0] ?? {}, { release: 7 }),
            (into) => Object.assign(into.vitals[0] ?? {}, { path: null }),
            // Not the events that are counted, or a bound of another scale.
            (into) => Object.assign(into.vitals[0] ?? {}, { buckets: {} }),
            (into) => Object.assign(into.vitals[0] ?? {}, { buckets: { 1000: 3 } }),
            (into) => Object.assign(into.vitals[0] ?? {}, { buckets: { 1024: -1, '+Inf': 4 } }),
            (into) => Object.assign(into.vitals[0] ?? {}, { buckets: { 1024: 3, '+Inf': 'x' } }),
            (into) => Object.assign(into.vitals[0] ?? {}, { environment: 7 }),
            (into) => delete into.timings,
            (into) => delete into.overflow,
            (into) => delete into.to,
        ];

        for (const spoil of broken) {
            const one = copy();

            spoil(one);
            assert.equal(decodeReports(one), undefined, String(spoil));
            assert.equal(decodeReports([copy(), one]), undefined, String(spoil));
        }
        for (const other of [undefined, null, 'x', 7, {}, { total: copy(), windows: [] }]) {
            assert.equal(decodeReports(other), undefined);
        }
    });
});
