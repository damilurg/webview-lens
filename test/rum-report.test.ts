import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import {
    createMetricsHandler,
    createRumAggregator,
    createVitalsHandler,
    mergeReports,
    type RumAggregator,
    type RumAggregatorOptions,
    type RumReport,
    toPrometheusText,
    type VitalMetric,
} from '../src/rum/server.ts';
import { createReleaseLimit } from '../src/rum/releases.ts';

const HOUR = 3_600_000;
/** 25 December 2026, 10:00 UTC. */
const TEN_OCLOCK = Date.UTC(2026, 11, 25, 10);

const vital = (fields: Partial<VitalMetric> = {}): VitalMetric => ({
    name: 'LCP',
    value: 1000,
    rating: 'good',
    path: '/',
    ...fields,
});

const ofRelease = (release: string, fields: Partial<VitalMetric> = {}): VitalMetric =>
    vital({
        schema: 'webview-lens/1',
        eventId: '0'.repeat(32),
        environment: 'production',
        runtime: 'browser',
        release,
        ...fields,
    });

const errorOf = (path: string, fields: Record<string, unknown> = {}) => ({
    fields: { message: 'x', path, ...fields },
});

/** As another server gets it. */
const overHttp = (report: RumReport): RumReport => JSON.parse(JSON.stringify(report));

const byLabels = (report: RumReport) => {
    const sorted = <S extends object>(series: readonly S[]) =>
        series.map((one) => JSON.stringify(Object.entries(one).sort())).sort();

    return {
        vitals: sorted(report.vitals),
        timings: sorted(report.timings),
        errors: sorted(report.errors),
        unsupported: sorted(report.unsupported),
        dropped: sorted(report.dropped),
    };
};

/** The same numbers in each run. */
const createDice = (seed: number) => {
    let state = seed;

    return (sides: number): number => {
        state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;

        return (state >> 8) % sides;
    };
};

/** One random event of any kind, given to all the aggregators. */
const recordRandom = (dice: (sides: number) => number, targets: readonly RumAggregator[]): void => {
    const runtime = dice(2) ? 'android-webview' : 'ios-wkwebview';
    const environment = dice(2) ? 'production' : 'lab';
    const place = { path: `/p${dice(4)}`, runtime, environment, release: `1.${dice(3)}` } as const;
    const value = dice(9000);
    const kind = dice(4);
    const name = (['LCP', 'INP', 'TTFB'] as const)[dice(3)] ?? 'LCP';
    const rating = dice(2) ? 'good' : 'poor';
    const isUnsupported = dice(3) === 0;
    const lost = 1 + dice(3);

    for (const target of targets) {
        if (kind === 0) {
            target.recordVital({
                ...ofRelease(place.release, { ...place, name, value, rating }),
                ...(isUnsupported ? { unsupported: ['CLS'] } : {}),
            });
        }
        if (kind === 1) target.recordTiming({ name: 'bridge_init', duration: value, ...place });
        if (kind === 2) {
            target.recordError(
                errorOf(place.path, {
                    ...place,
                    schema: 'webview-lens/1',
                    eventId: '0'.repeat(32),
                }),
            );
        }
        if (kind === 3) {
            target.recordDropped({ counts: { overflow: lost }, runtime, environment });
        }
    }
};

const at = (now: number) => {
    mock.timers.reset();
    mock.timers.enable({ apis: ['Date'], now });
};

afterEach(() => mock.timers.reset());

describe('an aggregator with `totals: false` and no other option', () => {
    it('gives what 0.4.2 gave: no sums, no releases, no word about series without room', () => {
        const rum = createRumAggregator({ totals: false, maxSeries: 1 });

        rum.recordVital(ofRelease('1.4.0'));
        rum.recordVital(ofRelease('1.5.0', { value: 3000, rating: 'needs-improvement' }));
        rum.recordVital(vital({ path: '/no-room' }));
        rum.recordTiming({ name: 'bridge_init', duration: 40, path: '/' });

        assert.deepEqual(rum.snapshot(), {
            vitals: [
                {
                    name: 'LCP',
                    path: '/',
                    env: 'browser',
                    environment: 'production',
                    count: 2,
                    goodRate: 0.5,
                    p50: 1000,
                    p75: 3000,
                    p95: 3000,
                },
            ],
            timings: [
                {
                    name: 'bridge_init',
                    path: '/',
                    env: 'unknown',
                    count: 1,
                    p50: 40,
                    p75: 40,
                    p95: 40,
                },
            ],
            errors: [],
        });
        assert.deepEqual(
            [...toPrometheusText(rum.snapshot()).matchAll(/^# TYPE (\S+)/gm)].map(([, n]) => n),
            [
                'webview_lens_vital_samples_total',
                'webview_lens_vital_good_rate',
                'webview_lens_vital_quantile',
                'webview_lens_timing_quantile',
            ],
        );
        assert.deepEqual(rum.windows(), []);
    });
});

describe('totals', () => {
    it('are on by default and only add lines: those of 0.4.2 stay as they were, in their order', () => {
        const record = (rum: RumAggregator): string => {
            const dice = createDice(5);

            for (let event = 0; event < 200; event += 1) recordRandom(dice, [rum]);

            return toPrometheusText(rum.snapshot());
        };
        const isAdded = (line: string): boolean =>
            /webview_lens_(?:(?:vital|timing)(?:_sum|_count)?[ {]|vital_good_total|series_overflow_total)/.test(
                line,
            );
        const lines = record(createRumAggregator()).split('\n');

        assert.equal(
            lines.filter((line) => !isAdded(line)).join('\n'),
            record(createRumAggregator({ totals: false })),
        );
        assert.ok(lines.some(isAdded));
        // Histograms are 130 lines for each series, so they are asked for.
        assert.ok(!lines.some((line) => line.includes('_bucket')));
    });

    it('a server that got nothing yet says so, so that Prometheus sees the counters start at 0', () => {
        assert.match(
            toPrometheusText(createRumAggregator().snapshot()),
            /^webview_lens_series_overflow_total\{family="vitals"\} 0$/m,
        );
        assert.equal(toPrometheusText(createRumAggregator({ totals: false }).snapshot()), '');
    });

    it('adds sums, good ones and what found no room to the snapshot', () => {
        const rum = createRumAggregator({ maxSeries: 1 });

        rum.recordVital(vital({ value: 1000 }));
        rum.recordVital(vital({ value: 5000, rating: 'poor' }));
        rum.recordVital(vital({ path: '/b', unsupported: ['CLS', 'INP'] }));
        rum.recordVital(vital({ path: '/c' }));
        rum.recordTiming({ name: 'bridge_init', duration: 40, path: '/' });
        rum.recordTiming({ name: 'bridge_init', duration: 2, path: '/' });
        rum.recordTiming({ name: 'other_init', duration: 2, path: '/' });
        rum.recordError(errorOf('/'));
        rum.recordError(errorOf('/b'));
        rum.recordDropped({ counts: { overflow: 1, refused: 4 } });

        const { vitals, timings, overflow } = rum.snapshot();

        assert.equal(vitals.length, 1);
        assert.equal(vitals[0]?.sum, 6000);
        assert.equal(vitals[0]?.good, 1);
        assert.equal(timings[0]?.sum, 42);
        assert.deepEqual(overflow, {
            vitals: 2,
            timings: 1,
            errors: 1,
            unsupported: 1,
            dropped: 4,
        });
    });

    it('/metrics has counters that Prometheus can add up over servers', async () => {
        const rum = createRumAggregator({ maxSeries: 1, maxReleases: 2 });

        rum.recordVital(ofRelease('1.5.0', { value: 1200 }));
        rum.recordVital(ofRelease('1.5.0', { value: 4800, rating: 'poor' }));
        rum.recordVital(ofRelease('1.5.0', { path: '/b' }));
        rum.recordTiming({ name: 'bridge_init', duration: 40, path: '/' });

        const response = await createMetricsHandler(rum)(new Request('https://a.test/metrics'));
        const lines = (await response.text()).split('\n');
        const labels = 'name="LCP",path="/",env="browser",environment="production",release="1.5.0"';
        const timing = 'name="bridge_init",path="/",env="unknown"';

        for (const line of [
            '# TYPE webview_lens_vital summary',
            `webview_lens_vital_sum{${labels}} 6000`,
            `webview_lens_vital_count{${labels}} 2`,
            '# TYPE webview_lens_vital_good_total counter',
            `webview_lens_vital_good_total{${labels}} 1`,
            `webview_lens_vital_quantile{${labels},quantile="0.75"} 4800`,
            '# TYPE webview_lens_timing summary',
            `webview_lens_timing_sum{${timing}} 40`,
            `webview_lens_timing_count{${timing}} 1`,
            '# TYPE webview_lens_series_overflow_total counter',
            'webview_lens_series_overflow_total{family="vitals"} 1',
            'webview_lens_series_overflow_total{family="timings"} 0',
        ]) {
            assert.ok(lines.includes(line), `no line: ${line}`);
        }
    });

    it('a value near the largest number leaves the sum a number, also in JSON', () => {
        const [a, b] = [createRumAggregator(), createRumAggregator()];

        for (const rum of [a, a, b]) rum.recordVital(vital({ value: Number.MAX_VALUE }));

        assert.equal(a.report().vitals[0]?.sum, Number.MAX_VALUE);
        assert.equal(
            overHttp(mergeReports([a.report(), b.report()])).vitals[0]?.sum,
            Number.MAX_VALUE,
        );
    });
});

describe('maxPaths', () => {
    it('counts the pages beyond the limit together, so that the total stays whole', () => {
        const rum = createRumAggregator({ maxPaths: 2 });

        for (const path of ['/a', '/b', '/c', '/d', '/a']) {
            rum.recordVital(vital({ path, value: 100 }));
        }
        rum.recordTiming({ name: 'bridge_init', duration: 5, path: '/e' });
        rum.recordError(errorOf('/f'));
        rum.recordError(errorOf('/b'));

        const { vitals, timings, errors } = rum.report();

        assert.deepEqual(
            vitals.map(({ path, count, sum }) => [path, count, sum]),
            [
                ['/a', 2, 200],
                ['/b', 1, 100],
                ['other', 2, 200],
            ],
        );
        assert.deepEqual(
            timings.map(({ path }) => path),
            ['other'],
        );
        assert.deepEqual(
            errors.map(({ path }) => path),
            ['other', '/b'],
        );
        assert.equal(rum.snapshot().vitals[2]?.p75, 100);
    });

    it('a flood of made-up paths leaves room for the metrics of all pages together', () => {
        const rum = createRumAggregator({ maxPaths: 10, maxSeries: 100 });

        for (let i = 0; i < 5000; i += 1) rum.recordVital(vital({ path: `/${i}`, value: 1 }));
        rum.recordVital(vital({ name: 'INP', value: 80, path: '/new' }));

        const { vitals, overflow } = rum.report();

        assert.equal(vitals.length, 12);
        assert.equal(
            vitals.reduce((count, series) => count + series.count, 0),
            5001,
        );
        assert.equal(overflow.vitals, 0);
    });
});

describe('maxReleases', () => {
    const releasesOf = (rum: RumAggregator) =>
        rum.report().vitals.map(({ release, count }) => [release, count]);

    it('keeps releases apart and names them in the snapshot', () => {
        const rum = createRumAggregator({ maxReleases: 2 });

        rum.recordVital(ofRelease('1.4.0', { value: 900 }));
        rum.recordVital(ofRelease('1.5.0', { value: 3100, rating: 'needs-improvement' }));
        rum.recordTiming({ ...ofRelease('1.5.0'), name: 'bridge_init', duration: 7 });
        rum.recordError(errorOf('/', { ...ofRelease('1.5.0') }));
        rum.recordVital(vital());

        const { vitals, timings, errors } = rum.snapshot();

        assert.deepEqual(
            vitals.map(({ release, p75, goodRate }) => [release, p75, goodRate]),
            [
                ['1.4.0', 900, 1],
                ['1.5.0', 3100, 0],
                [undefined, 1000, 1],
            ],
        );
        assert.ok(!('release' in (vitals[2] ?? {})));
        assert.equal(timings[0]?.release, '1.5.0');
        assert.equal(errors[0]?.release, '1.5.0');
    });

    const send = (rum: RumAggregator, release: string, count: number) => {
        for (let i = 0; i < count; i += 1) rum.recordVital(ofRelease(release));
    };

    it('a new release takes the place of the quietest one once it has twice as many events; until then it is `other`', () => {
        at(TEN_OCLOCK);

        const rum = createRumAggregator({ totals: true, maxReleases: 2, maxSeries: 3 });

        send(rum, '1.4.0', 3);
        send(rum, '1.5.0', 10);
        send(rum, '1.6.0', 6);
        assert.deepEqual(releasesOf(rum), [
            ['1.4.0', 3],
            ['1.5.0', 10],
            ['other', 6],
        ]);

        rum.recordVital(ofRelease('1.6.0', { value: 77 }));
        assert.deepEqual(releasesOf(rum), [
            ['1.5.0', 10],
            ['other', 6],
            ['1.6.0', 1],
        ]);
        assert.equal(rum.snapshot().vitals[2]?.p95, 77);
        assert.equal(rum.report().overflow.vitals, 0);
    });

    it('releases in use at the same time do not push each other out: no counter starts again', () => {
        const rum = createRumAggregator({ maxReleases: 2 });

        for (let i = 0; i < 1000; i += 1) {
            at(TEN_OCLOCK + i * 1000);
            for (const release of ['1.4.0', '1.5.0', '1.6.0']) send(rum, release, 1);
        }
        assert.deepEqual(releasesOf(rum), [
            ['1.4.0', 1000],
            ['1.5.0', 1000],
            ['other', 1000],
        ]);
    });

    it('what is over counts less with time: today outweighs a busy yesterday', () => {
        at(TEN_OCLOCK);

        const rum = createRumAggregator({ maxReleases: 1 });

        send(rum, '1.4.0', 100);
        at(TEN_OCLOCK + HOUR);
        // Two half-lives: 25 are left.
        send(rum, '1.5.0', 50);
        assert.deepEqual(releasesOf(rum), [
            ['1.4.0', 100],
            ['other', 50],
        ]);
        send(rum, '1.5.0', 1);
        assert.deepEqual(releasesOf(rum), [
            ['other', 50],
            ['1.5.0', 1],
        ]);
    });

    it('edge: a clock set back gives no release more than it had', () => {
        at(TEN_OCLOCK);

        const rum = createRumAggregator({ maxReleases: 1 });

        send(rum, '1.4.0', 4);
        at(TEN_OCLOCK - 10 * HOUR);
        send(rum, '1.5.0', 8);
        assert.deepEqual(releasesOf(rum), [
            ['1.4.0', 4],
            ['other', 8],
        ]);
    });

    it('a flood of made-up releases does not push out a real one, and is not remembered for ever', () => {
        const { note } = createReleaseLimit(1);

        for (let i = 0; i < 3; i += 1) note('real', TEN_OCLOCK);
        note('early', TEN_OCLOCK);
        for (let i = 0; i < 5000; i += 1) {
            assert.equal(note(`made-up-${i}`, TEN_OCLOCK).hasPlace, false);
        }
        // Six more would have been enough together with the forgotten one.
        for (let i = 0; i < 6; i += 1) assert.equal(note('early', TEN_OCLOCK).hasPlace, false);
        assert.deepEqual(note('early', TEN_OCLOCK), { hasPlace: true, removed: 'real' });
    });

    it('timings and errors of a removed release go too', () => {
        at(TEN_OCLOCK);

        const rum = createRumAggregator({ maxReleases: 1 });
        const fields = (release: string): Record<string, unknown> => ({ ...ofRelease(release) });

        rum.recordTiming({ ...ofRelease('1'), name: 'bridge_init', duration: 7 });
        rum.recordError(errorOf('/', fields('1')));
        for (let i = 0; i < 5; i += 1) rum.recordError(errorOf('/', fields('2')));

        assert.deepEqual(rum.report().timings, []);
        assert.deepEqual(
            rum.report().errors.map(({ release, count }) => [release, count]),
            [
                ['other', 4],
                ['2', 1],
            ],
        );
    });
});

describe('windows', () => {
    it('counts each hour apart, from the start of the hour, and the whole as well', () => {
        at(TEN_OCLOCK + 59 * 60_000);

        const rum = createRumAggregator({ windowMs: HOUR });

        rum.recordVital(vital({ value: 100, unsupported: ['CLS'] }));
        mock.timers.tick(60_000);
        rum.recordVital(vital({ value: 200 }));
        rum.recordTiming({ name: 'bridge_init', duration: 5, path: '/' });
        rum.recordError(errorOf('/'));
        rum.recordDropped({ counts: { refused: 2 } });
        rum.recordVital(vital({ value: 300 }));

        const [ten, eleven, ...rest] = rum.windows();

        assert.deepEqual(rest, []);
        assert.deepEqual([ten?.from, ten?.to], [TEN_OCLOCK, TEN_OCLOCK + HOUR]);
        assert.deepEqual([eleven?.from, eleven?.to], [TEN_OCLOCK + HOUR, TEN_OCLOCK + 2 * HOUR]);
        assert.deepEqual([ten?.vitals[0]?.count, ten?.vitals[0]?.sum], [1, 100]);
        assert.deepEqual([eleven?.vitals[0]?.count, eleven?.vitals[0]?.sum], [2, 500]);
        assert.equal(ten?.unsupported[0]?.count, 1);
        assert.deepEqual(eleven?.unsupported, []);
        assert.equal(eleven?.timings[0]?.sum, 5);
        assert.equal(eleven?.errors[0]?.count, 1);
        assert.equal(eleven?.dropped[0]?.count, 2);
        assert.equal(rum.snapshot().vitals[0]?.count, 3);
        assert.deepEqual(rum.report().from, TEN_OCLOCK + 59 * 60_000);
        assert.deepEqual(rum.report().to, TEN_OCLOCK + HOUR);
    });

    it('keeps the last ones only, also when nothing comes any more', () => {
        at(TEN_OCLOCK);

        const rum = createRumAggregator({ windowMs: HOUR, maxWindows: 3 });
        const starts = () => rum.windows().map(({ from }) => (from - TEN_OCLOCK) / HOUR);

        for (let hour = 0; hour < 5; hour += 1) {
            rum.recordVital(vital());
            mock.timers.tick(HOUR);
        }
        assert.deepEqual(starts(), [3, 4]);
        mock.timers.tick(HOUR);
        assert.deepEqual(starts(), [4]);
        mock.timers.tick(10 * HOUR);
        assert.deepEqual(starts(), []);
        assert.equal(rum.report().vitals[0]?.count, 5);
    });

    it('a new window has room again: a flood is over with its window', () => {
        at(TEN_OCLOCK);

        const rum = createRumAggregator({ windowMs: HOUR, maxSeries: 2, maxPaths: 1 });

        for (const path of ['/x1', '/x2', '/x3']) rum.recordVital(vital({ path }));
        rum.recordVital(vital({ name: 'INP', path: '/x4' }));
        mock.timers.tick(HOUR);
        rum.recordVital(vital({ name: 'INP', path: '/cart' }));

        const [flooded, next] = rum.windows();

        assert.equal(flooded?.overflow.vitals, 1);
        assert.deepEqual(next?.overflow.vitals, 0);
        assert.equal(next?.vitals[0]?.path, '/cart');
        assert.equal(rum.report().overflow.vitals, 2);
    });

    it('a release removed from the whole stays in the windows it was in', () => {
        at(TEN_OCLOCK);

        const rum = createRumAggregator({ windowMs: HOUR, maxReleases: 1 });

        rum.recordVital(ofRelease('1.4.0'));
        for (let i = 0; i < 3; i += 1) rum.recordVital(ofRelease('1.5.0'));

        assert.deepEqual(
            rum.report().vitals.map(({ release }) => release),
            ['other', '1.5.0'],
        );
        assert.deepEqual(
            rum.windows()[0]?.vitals.map(({ release }) => release),
            ['1.4.0', 'other', '1.5.0'],
        );
    });

    it('lists them by time when the clock of the server was set back', () => {
        at(TEN_OCLOCK);

        const rum = createRumAggregator({ windowMs: HOUR });

        rum.recordVital(vital());
        mock.timers.setTime(TEN_OCLOCK - HOUR);
        rum.recordVital(vital());

        assert.deepEqual(
            rum.windows().map(({ from }) => from),
            [TEN_OCLOCK - HOUR, TEN_OCLOCK],
        );
    });

    it('forgets old ones as new ones come, not only when somebody asks', () => {
        at(TEN_OCLOCK);

        const rum = createRumAggregator({ windowMs: HOUR, maxWindows: 2 });

        for (let hour = 0; hour < 4; hour += 1) {
            rum.recordVital(vital());
            mock.timers.tick(HOUR);
        }
        // What was dropped does not come back with a clock that was set back.
        mock.timers.setTime(TEN_OCLOCK);
        assert.deepEqual(
            rum.windows().map(({ from }) => (from - TEN_OCLOCK) / HOUR),
            [2, 3],
        );
    });

    it('reset() empties the whole, the windows, the paths and the releases', () => {
        at(TEN_OCLOCK);

        const rum = createRumAggregator({ windowMs: HOUR, maxPaths: 1, maxReleases: 1 });

        rum.recordVital(ofRelease('1.4.0', { path: '/a' }));
        rum.reset();
        mock.timers.tick(5);
        assert.deepEqual(rum.windows(), []);
        assert.deepEqual([rum.report().from, rum.report().to], [TEN_OCLOCK + 5, TEN_OCLOCK + 5]);
        rum.recordVital(ofRelease('1.4.0', { path: '/b' }));
        assert.equal(rum.report().vitals[0]?.path, '/b');
    });

    it('refuses a length that makes no windows', () => {
        for (const options of [
            { windowMs: 0 },
            { windowMs: Number.NaN },
            { windowMs: Infinity },
            { windowMs: HOUR, maxWindows: 0 },
        ]) {
            assert.throws(() => createRumAggregator(options), /`windowMs` and `maxWindows`/);
        }
    });
});

describe('mergeReports', () => {
    it('several servers added up are one server that got every event', () => {
        const options: RumAggregatorOptions = { maxReleases: 5, windowMs: HOUR };

        for (let seed = 1; seed <= 40; seed += 1) {
            mock.timers.reset();
            at(TEN_OCLOCK);

            const dice = createDice(seed);
            const all = createRumAggregator(options);
            const servers = [1, 2, 3].map(() => createRumAggregator(options));

            for (let i = 0; i < 300; i += 1) {
                const server = servers[dice(3)];

                if (server) recordRandom(dice, [all, server]);
                mock.timers.tick(60_000);
            }

            const reports = servers.map((server) => overHttp(server.report()));
            const merged = mergeReports(reports);
            const windows = servers.flatMap((server) => server.windows().map(overHttp));

            assert.deepEqual(byLabels(merged), byLabels(all.report()));
            assert.deepEqual(byLabels(mergeReports([...reports].reverse())), byLabels(merged));
            assert.deepEqual(byLabels(mergeReports(windows)), byLabels(merged));
            assert.equal(windows.length, 15);

            const [first, ...others] = reports;

            assert.ok(first);
            assert.deepEqual(
                byLabels(mergeReports([first, mergeReports(others)])),
                byLabels(merged),
            );
        }
    });

    it('holds what can be added and no quantile or rate', () => {
        const [a, b] = [createRumAggregator(), createRumAggregator()];

        for (let i = 0; i < 99; i += 1) a.recordVital(vital());
        b.recordVital(vital({ value: 9000, rating: 'poor' }));

        assert.deepEqual(mergeReports([a.report(), b.report()]).vitals, [
            { name: 'LCP', path: '/', env: 'unknown', count: 100, sum: 108_000, good: 99 },
        ]);
    });

    it('spans the time of all, adds what found no room and leaves the reports as they were', () => {
        at(TEN_OCLOCK);

        const servers = [
            createRumAggregator({ maxSeries: 1 }),
            createRumAggregator({ maxSeries: 1 }),
        ] as const;

        servers[0].recordVital(vital());
        mock.timers.tick(1000);
        servers[1].recordVital(vital({ path: '/b' }));
        for (const server of servers) {
            server.recordVital(vital({ path: '/c' }));
            server.recordError(errorOf('/'));
            server.recordError(errorOf('/b'));
            server.recordTiming({ name: 'a', duration: 1, path: '/' });
            server.recordTiming({ name: 'b', duration: 1, path: '/' });
            server.recordVital(vital({ path: '/c', unsupported: ['CLS', 'INP'] }));
            server.recordDropped({ counts: { overflow: 1, refused: 3 } });
        }

        const reports = servers.map((server) => server.report());
        const before = structuredClone(reports);
        const merged = mergeReports(reports);

        assert.deepEqual([merged.from, merged.to], [TEN_OCLOCK, TEN_OCLOCK + 1000]);
        assert.equal(merged.vitals.length, 2);
        assert.deepEqual(merged.overflow, {
            vitals: 4,
            timings: 2,
            errors: 2,
            unsupported: 2,
            dropped: 6,
        });
        assert.deepEqual(reports, before);
        assert.deepEqual(servers[0].report(), before[0]);
    });

    it('a report does not change with the events that come after it', () => {
        const rum = createRumAggregator();

        rum.recordVital(vital());

        const report = rum.report();

        rum.recordVital(vital());
        assert.equal(report.vitals[0]?.count, 1);
    });

    it('has room for the series of all servers', () => {
        const reports = [0, 1, 2].map((server) => {
            const rum = createRumAggregator();

            for (let i = 0; i < 200; i += 1) rum.recordVital(vital({ path: `/${server}/${i}` }));

            return rum.report();
        });

        assert.equal(mergeReports(reports).vitals.length, 600);
    });

    it('no reports are an empty one', () => {
        const { from, to, vitals } = mergeReports([]);

        assert.deepEqual([from, to, vitals], [0, 0, []]);
    });

    it('refuses a report of another version', () => {
        const other = JSON.parse(
            JSON.stringify({ ...createRumAggregator().report(), schema: 'webview-lens/report-9' }),
        );

        assert.throws(() => mergeReports([other]), /schema webview-lens\/report-1, got webview/);
    });
});

describe('Feature: numbers of several servers by release', () => {
    it('Given two servers behind a balancer, When pages of two releases report, Then the share of good ones is exact for each release', async () => {
        const servers = [1, 2].map(() => {
            const rum = createRumAggregator({ maxReleases: 5 });

            return { rum, post: createVitalsHandler({ onMetric: (m) => rum.recordVital(m) }) };
        });
        const send = async (server: number, release: string, value: number) => {
            const response = await servers[server]?.post(
                new Request('https://shop.example.test/api/vitals', {
                    method: 'POST',
                    body: JSON.stringify(
                        ofRelease(release, { value, rating: value > 2500 ? 'poor' : 'good' }),
                    ),
                }),
            );

            assert.equal(response?.status, 204);
        };

        await send(0, '1.4.0', 1000);
        for (const value of [1000, 2000, 5000]) await send(1, '1.4.0', value);
        await send(0, '1.5.0', 6000);
        await send(1, '1.5.0', 1000);

        const { vitals } = mergeReports(servers.map(({ rum }) => overHttp(rum.report())));

        assert.deepEqual(
            vitals.map(({ release, count, good }) => [release, good / count]),
            [
                ['1.4.0', 0.75],
                ['1.5.0', 0.5],
            ],
        );
    });
});
