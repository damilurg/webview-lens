// The queues between the handlers and the storages (src/rum/sinks.ts) and Prometheus as a sink.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import {
    createMetricsPipeline,
    createPrometheusSink,
    createRumAggregator,
    type MetricBatch,
    type MetricsPipelineOptions,
    type MetricsSink,
    RUM_SCHEMA,
    type SinkFailure,
    toPrometheusText,
} from '../src/rum/server.ts';
import { parsePrometheusText, sumOf } from './helpers/prometheus-text.ts';
import { eventsOf, itKeepsTheSinkContract, vital } from './helpers/sink-contract.ts';

const production = { environment: 'production' } as const;

/** Lets what is already due run; the timers of the test stand still. */
const settle = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

const pass = async (ms: number) => {
    mock.timers.tick(ms);
    await settle();
};

/** A storage in memory that answers as the test says. */
const createStorage = (name = 'storage') => {
    const batches: MetricBatch[] = [];
    const signals: AbortSignal[] = [];
    let answer: MetricsSink['write'] = () => undefined;
    const sink: MetricsSink = {
        name,
        write: (batch, options) => {
            batches.push(batch);
            signals.push(options.signal);

            return answer(batch, options);
        },
    };

    return {
        sink,
        batches,
        signals,
        sizes: () => batches.map(({ events }) => events.length),
        answerWith: (next: MetricsSink['write']) => {
            answer = next;
        },
    };
};

const createPipeline = (
    sinks: readonly MetricsSink[],
    options: Partial<MetricsPipelineOptions> = {},
) => {
    const metrics = createMetricsPipeline({ sinks, ...options });
    const record = (count: number) => {
        for (let value = 1; value <= count; value += 1) {
            metrics.recordVital(vital({ value, ...production }));
        }
    };

    return { metrics, record, statsOf: (at = 0) => metrics.stats().sinks[at] };
};

const none = { overflow: 0, undelivered: 0, refused: 0 };

const refuseForever = () => Promise.reject(new Error('down'));

describe('createMetricsPipeline', () => {
    beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 }));
    afterEach(() => {
        mock.timers.reset();
        mock.restoreAll();
    });

    it('an event waits for others, then they go together, with the time they came', async () => {
        const storage = createStorage();
        const { metrics, statsOf } = createPipeline([storage.sink]);

        metrics.recordVital(vital({ ...production }));
        await pass(3000);
        metrics.recordTiming({ name: 'bridge.ready', duration: 5, path: '/', ...production });
        assert.equal(storage.batches.length, 0);
        assert.deepEqual(statsOf(), {
            sink: 'storage',
            waiting: 2,
            written: 0,
            dropped: none,
        });
        await pass(2000);
        assert.deepEqual(
            storage.batches[0]?.events.map(({ kind, receivedAt }) => [kind, receivedAt]),
            [
                ['vital', 1_000_000],
                ['timing', 1_003_000],
            ],
        );
        assert.match(storage.batches[0]?.id ?? '', /^[0-9a-f]{32}$/);
        assert.deepEqual(statsOf(), {
            sink: 'storage',
            waiting: 0,
            written: 2,
            dropped: none,
        });
    });

    it('a full batch goes at once, and what is left waits its time', async () => {
        const storage = createStorage();
        const { record } = createPipeline([storage.sink], { maxBatch: 10 });

        record(25);
        await settle();
        assert.deepEqual(storage.sizes(), [10, 10]);
        await pass(5000);
        assert.deepEqual(storage.sizes(), [10, 10, 5]);
    });

    it('a sink with `flushInterval: 0` has the event before `record` returns', () => {
        const storage = createStorage();
        const { record } = createPipeline([{ ...storage.sink, flushInterval: 0 }]);

        record(1);
        assert.deepEqual(storage.sizes(), [1]);
    });

    it('one write at a time: the next waits for the end of the last', async () => {
        const storage = createStorage();
        const { record } = createPipeline([storage.sink], { maxBatch: 5 });
        const ends: (() => void)[] = [];

        storage.answerWith(() => new Promise((resolve) => ends.push(() => resolve())));
        record(20);
        await settle();
        assert.equal(storage.batches.length, 1);
        ends.shift()?.();
        await settle();
        assert.equal(storage.batches.length, 2);
    });

    it('a storage that is down: the same batch with the same id after growing pauses, then it is given up', async () => {
        mock.method(Math, 'random', () => 1);

        const storage = createStorage();
        const failures: SinkFailure[] = [];
        const { record, statsOf } = createPipeline([storage.sink], {
            maxAttempts: 3,
            onError: (failure) => failures.push(failure),
        });

        storage.answerWith(refuseForever);
        record(2);
        await pass(5000);
        assert.equal(storage.batches.length, 1);
        record(1);
        await pass(4999);
        assert.equal(storage.batches.length, 1, 'the pause is 5 s');
        await pass(1);
        assert.equal(storage.batches.length, 2);
        await pass(9999);
        assert.equal(storage.batches.length, 2, 'the next one is 10 s');
        assert.deepEqual(statsOf()?.waiting, 3);
        await pass(1);
        assert.deepEqual(storage.sizes(), [2, 2, 2]);
        assert.equal(new Set(storage.batches.map(({ id }) => id)).size, 1);
        assert.deepEqual(statsOf(), {
            sink: 'storage',
            waiting: 1,
            written: 0,
            dropped: { ...none, undelivered: 2 },
        });
        assert.deepEqual(
            failures.map(({ sink, events, willRetry }) => [sink, events, willRetry]),
            [
                ['storage', 2, true],
                ['storage', 2, true],
                ['storage', 2, false],
            ],
        );
        assert.match(String(failures[0]?.error), /down/);

        // It is back: the pause goes on from where it was, then all is as before.
        storage.answerWith(() => undefined);
        await pass(20_000);
        assert.deepEqual(statsOf(), {
            sink: 'storage',
            waiting: 0,
            written: 1,
            dropped: { ...none, undelivered: 2 },
        });
        record(1);
        await pass(5000);
        assert.equal(statsOf()?.written, 2);
    });

    it('during a pause a flood does not bring the next attempt closer', async () => {
        mock.method(Math, 'random', () => 1);

        for (const flushInterval of [0, 5000]) {
            const storage = createStorage();
            const { record } = createPipeline([{ ...storage.sink, flushInterval }], {
                maxBatch: 10,
            });

            storage.answerWith(refuseForever);
            record(1);
            await pass(flushInterval);
            for (let i = 0; i < 10; i += 1) {
                record(20);
                await pass(499);
            }
            assert.equal(storage.batches.length, 1);
            await pass(10);
            assert.equal(storage.batches.length, 2);
        }
    });

    it('a write that throws at once is a failure like any other, and so is a log that throws', async () => {
        const storage = createStorage();
        const { record, statsOf } = createPipeline([storage.sink], {
            onError: () => {
                throw new Error('the log is broken');
            },
        });

        storage.answerWith(() => {
            throw new Error('at once');
        });
        record(1);
        await pass(5000);
        assert.equal(statsOf()?.waiting, 1);
        storage.answerWith(() => undefined);
        await pass(5000);
        assert.equal(statsOf()?.written, 1);
    });

    it('a full queue lets the oldest event go and counts it', async () => {
        const storage = createStorage();
        const { record, statsOf } = createPipeline([storage.sink], { maxQueue: 3 });

        record(5);
        assert.deepEqual(statsOf()?.dropped, { ...none, overflow: 2 });
        await pass(5000);
        assert.deepEqual(
            storage.batches[0]?.events.map((event) => event.kind === 'vital' && event.data.value),
            [3, 4, 5],
        );
    });

    it('a storage that never answers holds up neither the other one nor the memory', async () => {
        const stuck = createStorage('stuck');
        const healthy = createStorage('healthy');
        const { record, statsOf } = createPipeline([stuck.sink, healthy.sink], {
            maxQueue: 100,
            maxBatch: 10,
        });

        stuck.answerWith(() => new Promise(() => undefined));
        for (let i = 0; i < 500; i += 1) {
            record(10);
            await settle();
        }
        assert.equal(statsOf(1)?.written, 5000);
        assert.equal(stuck.batches.length, 1);
        // The queue and the batch on its way.
        assert.equal(statsOf(0)?.waiting, 110);
        assert.equal(statsOf(0)?.dropped.overflow, 4890);
    });

    it('the signal says that the time is over, and the batch comes again', async () => {
        const storage = createStorage();
        const failures: SinkFailure[] = [];
        const { record, statsOf } = createPipeline([storage.sink], {
            timeout: 2000,
            onError: (failure) => failures.push(failure),
        });

        storage.answerWith(
            (_batch, { signal }) =>
                new Promise((_resolve, reject) =>
                    signal.addEventListener('abort', () => reject(signal.reason)),
                ),
        );
        record(1);
        await pass(5000);
        assert.equal(storage.signals[0]?.aborted, false);
        await pass(2000);
        assert.equal(storage.signals[0]?.aborted, true);
        assert.match(String(failures[0]?.error), /longer than 2000 ms/);
        storage.answerWith(() => undefined);
        await pass(5000);
        assert.equal(storage.batches[1]?.id, storage.batches[0]?.id);
        assert.equal(statsOf()?.written, 1);
        await pass(60_000);
        assert.equal(storage.signals[1]?.aborted, false, 'no timer is left after a write');
    });

    it('what is stored after the time was over is stored, not written twice', async () => {
        const storage = createStorage();
        const { record, statsOf } = createPipeline([storage.sink], { timeout: 1000 });
        let finish = () => undefined as void;

        storage.answerWith(
            () =>
                new Promise((resolve) => {
                    finish = () => resolve();
                }),
        );
        record(1);
        await pass(5000);
        await pass(60_000);
        assert.equal(storage.batches.length, 1);
        finish();
        await pass(60_000);
        assert.equal(storage.batches.length, 1);
        assert.equal(statsOf()?.written, 1);
    });

    it('events the storage turned away for good are counted and do not come again', async () => {
        const storage = createStorage();
        const { record, statsOf } = createPipeline([storage.sink]);

        storage.answerWith(() => Promise.resolve({ refused: 3 }));
        record(10);
        await pass(5000);
        await pass(60_000);
        assert.equal(storage.batches.length, 1);
        assert.deepEqual(statsOf(), {
            sink: 'storage',
            waiting: 0,
            written: 7,
            dropped: { ...none, refused: 3 },
        });
    });

    it('edge: a count that cannot be true does not make the others wrong', async () => {
        for (const [refused, written] of [
            [99, 0],
            [-5, 2],
            [Number.NaN, 2],
            [1.5, 1],
        ] as const) {
            const storage = createStorage();
            const { record, statsOf } = createPipeline([storage.sink]);

            storage.answerWith(() => ({ refused }));
            record(2);
            await pass(5000);
            assert.equal(statsOf()?.written, written, String(refused));
            assert.equal(statsOf()?.dropped.refused, 2 - written, String(refused));
        }
    });

    describe('flush and stop', () => {
        it('flush writes all that waits, also during a pause, and nothing twice', async () => {
            const storage = createStorage();
            const { metrics, record, statsOf } = createPipeline([storage.sink], { maxBatch: 10 });

            storage.answerWith(refuseForever);
            record(5);
            await metrics.flush();
            assert.equal(statsOf()?.waiting, 5);
            storage.answerWith(() => undefined);
            record(9);
            await Promise.all([metrics.flush(), metrics.flush()]);
            assert.equal(statsOf()?.written, 14);
            await pass(600_000);
            assert.deepEqual(storage.sizes(), [5, 5, 9]);
        });

        it('flush ends although new events keep coming', async () => {
            const storage = createStorage();
            const { metrics, record } = createPipeline([storage.sink], { maxBatch: 10 });

            storage.answerWith(async () => record(1));
            record(5);
            await metrics.flush();
            assert.deepEqual(storage.sizes(), [5]);
        });

        it('stop writes what waits; what comes later is counted as undelivered', async () => {
            const storage = createStorage();
            const { metrics, record, statsOf } = createPipeline([storage.sink]);

            record(3);
            await metrics.stop();
            record(2);
            await metrics.flush();
            await pass(600_000);
            assert.deepEqual(storage.sizes(), [3]);
            assert.deepEqual(statsOf(), {
                sink: 'storage',
                waiting: 0,
                written: 3,
                dropped: { ...none, undelivered: 2 },
            });
        });

        it('stop does not wait for a storage longer than `timeout`, and gives up the rest once', async () => {
            const storage = createStorage();
            const { metrics, record, statsOf } = createPipeline([storage.sink], {
                timeout: 3000,
                maxBatch: 10,
            });
            let finish = () => undefined as void;

            storage.answerWith(
                () =>
                    new Promise((resolve) => {
                        finish = () => resolve();
                    }),
            );
            record(25);

            let isOver = false;
            const over = Promise.all([metrics.stop(), metrics.stop()]).then(() => {
                isOver = true;
            });

            await pass(2999);
            assert.equal(isOver, false);
            await pass(1);
            await over;
            assert.equal(storage.signals[0]?.aborted, true);
            assert.deepEqual(statsOf()?.dropped, { ...none, undelivered: 25 });
            // Too late: these events are already counted.
            finish();
            await pass(600_000);
            assert.equal(statsOf()?.written, 0);
            assert.equal(storage.batches.length, 1);
        });

        it('stop gives a late write no more time than the whole has', async () => {
            const storage = createStorage();
            const { metrics, record } = createPipeline([storage.sink], {
                timeout: 3000,
                maxBatch: 10,
            });

            storage.answerWith(() => new Promise((resolve) => setTimeout(() => resolve(), 2000)));
            record(20);

            const over = metrics.stop();

            await pass(2000);
            assert.equal(storage.batches.length, 2);
            await pass(1000);
            await over;
            assert.equal(storage.signals[1]?.aborted, true);
        });

        it('stop with a storage that is down gives up after one attempt and leaves no timer', async () => {
            const set = mock.method(globalThis, 'setTimeout');
            const cleared = mock.method(globalThis, 'clearTimeout');
            const storage = createStorage();
            const failures: SinkFailure[] = [];
            const { metrics, record, statsOf } = createPipeline([storage.sink], {
                onError: (failure) => failures.push(failure),
            });

            storage.answerWith(refuseForever);
            record(4);
            await metrics.stop();
            assert.deepEqual(
                failures.map(({ willRetry }) => willRetry),
                [false],
            );
            assert.deepEqual(statsOf()?.dropped, { ...none, undelivered: 4 });

            // One left over would keep the process from ending for minutes.
            const over = new Set(cleared.mock.calls.map(({ arguments: [timer] }) => timer));

            assert.ok(set.mock.calls.length > 0);
            for (const { result } of set.mock.calls) assert.ok(over.has(result));
        });
    });

    describe('whose events are stored', () => {
        it('nothing of a stand, of a developer or of an unknown origin, unless asked for', async () => {
            const storage = createStorage();
            const { metrics } = createPipeline([storage.sink]);

            for (const environment of ['preview', 'development', undefined] as const) {
                const place = environment ? { environment } : {};

                metrics.recordVital(vital(place));
                metrics.recordTiming({ name: 't', duration: 1, path: '/', ...place });
                metrics.recordDropped({ counts: { overflow: 5 }, ...place });
            }
            metrics.recordError({ fields: { path: '/' } });
            await metrics.flush();
            assert.equal(storage.batches.length, 0);
            assert.deepEqual(metrics.stats().skipped, { preview: 2, development: 2, unknown: 3 });
        });

        it('`collect` names others in place of the default', async () => {
            const storage = createStorage();
            const { metrics } = createPipeline([storage.sink], { collect: ['preview'] });

            metrics.recordVital(vital({ environment: 'preview' }));
            metrics.recordVital(vital({ ...production }));
            await metrics.flush();
            assert.deepEqual(
                storage.batches[0]?.events.map(({ environment }) => environment),
                ['preview'],
            );
            assert.deepEqual(metrics.stats().skipped, { production: 1 });
        });

        it('`defaultEnvironment` is for events without an envelope only, and does not write into them', async () => {
            const storage = createStorage();
            const { metrics } = createPipeline([storage.sink], {
                defaultEnvironment: 'production',
            });

            metrics.recordVital(vital());
            metrics.recordVital(vital({ environment: 'lab' }));
            metrics.recordVital(vital({ environment: 'preview' }));
            metrics.recordDropped({ counts: { overflow: 1 } });
            await metrics.flush();
            assert.deepEqual(
                storage.batches[0]?.events.map(({ kind, environment, data }) => [
                    kind,
                    environment,
                    data.environment,
                ]),
                [
                    ['vital', 'production', undefined],
                    ['vital', 'lab', 'lab'],
                    ['dropped', 'production', undefined],
                ],
            );
            assert.deepEqual(metrics.stats().skipped, { preview: 1 });
        });

        it('edge: a `defaultEnvironment` that is not collected is counted under its name', () => {
            const { metrics } = createPipeline([createStorage().sink], {
                defaultEnvironment: 'preview',
            });

            metrics.recordVital(vital());
            assert.deepEqual(metrics.stats().skipped, { preview: 1 });
        });
    });

    it('an error goes to a sink as a place: no text, no tags but `env`, no query', async () => {
        const storage = createStorage();
        const { metrics } = createPipeline([storage.sink], { defaultEnvironment: 'production' });
        const texts = { message: 'secret one', stack: 'secret two', userId: 'secret three' };
        const envelope = {
            schema: RUM_SCHEMA,
            eventId: 'b'.repeat(32),
            environment: 'lab',
            runtime: 'browser',
            release: '1.4.0',
        } as const;

        metrics.recordError({
            fields: {
                ...texts,
                path: '/order/123456?token=secret',
                context: { env: 'ios-wkwebview', city: 'secret' },
            },
        });
        metrics.recordError({ fields: { ...texts, ...envelope, path: '/a' } });
        metrics.recordError({ fields: { path: 5, context: { env: 7 } } });
        await metrics.flush();
        assert.deepEqual(
            storage.batches[0]?.events.map(({ data }) => data),
            [
                { path: '/order/:id', context: { env: 'ios-wkwebview' } },
                { path: '/a', ...envelope },
                { path: '/' },
            ],
        );
    });

    it('refuses options it cannot work with', () => {
        const { sink } = createStorage();
        const create = (options: Partial<MetricsPipelineOptions>) => () =>
            createMetricsPipeline({ sinks: [sink], ...options });

        assert.throws(create({ sinks: [] }), /at least one/);
        assert.throws(create({ sinks: [sink, sink] }), /own `name`/);
        assert.throws(create({ sinks: [{ ...sink, name: '' }] }), /own `name`/);
        for (const name of ['maxQueue', 'maxBatch', 'timeout', 'maxAttempts'] as const) {
            assert.throws(create({ [name]: 0 }), new RegExp(`\`${name}\` must be at least 1`));
            assert.throws(create({ [name]: Number.NaN }), new RegExp(name));
        }
        assert.throws(create({ flushInterval: -1 }), /`flushInterval` must be at least 0/);
    });

    it('edge: a time no timer can hold does not become no time at all', async () => {
        const storage = createStorage();
        const { record } = createPipeline([storage.sink], {
            timeout: Infinity,
            flushInterval: Infinity,
        });

        storage.answerWith(() => new Promise(() => undefined));
        record(1);
        await pass(60_000);
        assert.equal(storage.batches.length, 0);
        record(499);
        await pass(60_000);
        assert.equal(storage.signals[0]?.aborted, false);
    });
});

const countIn = (text: string, name: string, labels = {}) =>
    sumOf(parsePrometheusText(text), name, labels);

describe('createPrometheusSink', () => {
    const PREFIXES = {
        production: 'webview_lens',
        lab: 'webview_lens_lab',
        synthetic: 'webview_lens_synthetic',
        preview: 'webview_lens_preview',
        development: 'webview_lens_development',
    };

    itKeepsTheSinkContract(() => {
        const sink = createPrometheusSink();

        return {
            sink,
            countVitals: (environment) =>
                countIn(sink.text(), `${PREFIXES[environment]}_vital_count`),
        };
    });

    it('every kind of event is counted under the names of its environment, and the text is well formed', async () => {
        const sink = createPrometheusSink();

        await sink.write(
            { id: '', events: [...eventsOf('production'), ...eventsOf('lab')] },
            { signal: AbortSignal.timeout(1000) },
        );
        for (const prefix of [PREFIXES.production, PREFIXES.lab]) {
            const count = (name: string, labels = {}) =>
                countIn(sink.text(), `${prefix}_${name}`, labels);

            assert.equal(count('vital_bucket', { name: 'LCP', le: '+Inf' }), 1);
            assert.equal(count('vital_good_total'), 1);
            assert.equal(count('timing_count', { name: 'bridge.ready' }), 1);
            assert.equal(count('client_errors_total'), 1);
            assert.equal(count('events_dropped_total', { reason: 'overflow' }), 2);
        }
    });

    it('for one environment it is the text of an aggregator with `totals` and `histogram`', async () => {
        const sink = createPrometheusSink({ maxPaths: 1, prefix: 'shop' });
        const aggregator = createRumAggregator({ maxPaths: 1, totals: true, histogram: true });

        for (const path of ['/a', '/b']) {
            const data = vital({ path, ...production });

            aggregator.recordVital(data);
            await sink.write(
                { id: '', events: [{ kind: 'vital', ...production, receivedAt: 0, data }] },
                { signal: AbortSignal.timeout(1000) },
            );
        }
        assert.equal(sink.text(), toPrometheusText(aggregator.snapshot(), 'shop'));
        assert.match(sink.text(), /path="other"/);
    });

    it('a flood of made-up pages from a lab takes no room of real users', () => {
        const sink = createPrometheusSink({ maxSeries: 2 });
        const metrics = createMetricsPipeline({ sinks: [sink] });

        for (let i = 0; i < 50; i += 1) {
            metrics.recordVital(vital({ path: `/p${i}`, environment: 'lab' }));
        }
        metrics.recordVital(vital({ ...production }));

        return metrics.flush().then(() => {
            assert.equal(countIn(sink.text(), 'webview_lens_vital_count'), 1);
            assert.equal(countIn(sink.text(), 'webview_lens_series_overflow_total'), 0);
            assert.equal(countIn(sink.text(), 'webview_lens_lab_series_overflow_total'), 48);
        });
    });

    it('shows how every sink is doing and what was not collected', async () => {
        const prometheus = createPrometheusSink();
        const broken: MetricsSink = { name: 'a "b"', write: refuseForever };
        const metrics = createMetricsPipeline({ sinks: [prometheus, broken] });

        assert.equal(
            countIn(prometheus.text(), 'webview_lens_sink_events_total'),
            0,
            'readable before the first event',
        );
        metrics.recordVital(vital({ ...production }));
        metrics.recordVital(vital({ environment: 'preview' }));
        await metrics.stop();

        const count = (name: string, labels = {}) => countIn(prometheus.text(), name, labels);

        assert.equal(
            count('webview_lens_sink_events_total', { sink: 'prometheus', outcome: 'written' }),
            1,
        );
        assert.equal(
            count('webview_lens_sink_events_total', { sink: 'a "b"', outcome: 'undelivered' }),
            1,
        );
        assert.equal(count('webview_lens_events_skipped_total', { environment: 'preview' }), 1);
        assert.equal(count('webview_lens_sink_waiting', { sink: 'a "b"' }), 0);
    });

    it('answers a scrape, and only a GET', async () => {
        const { handler } = createPrometheusSink();
        const get = await handler(new Request('http://localhost/metrics'));
        const post = await handler(new Request('http://localhost/metrics', { method: 'POST' }));

        assert.equal(get.status, 200);
        assert.equal(get.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
        assert.equal(get.headers.get('cache-control'), 'no-store');
        assert.equal(post.status, 405);
        assert.equal(post.headers.get('allow'), 'GET');
    });
});

describe('the reader of the Prometheus text in these tests', () => {
    it('refuses what Prometheus would not read, so the tests above mean something', () => {
        for (const text of [
            '# TYPE a counter\na 1',
            '# TYPE a counter\n# TYPE a counter\n',
            '# HELP a x\n# HELP a y\n',
            '# TYPE a counter\n# TYPE b counter\na 1\n',
            '# TYPE a counter\na{x="1"} 1\na{x="1"} 2\n',
            '# TYPE a counter\na{x="1"y="2"} 1\n',
            '# TYPE a counter\na{x="\\q"} 1\n',
            '# TYPE a counter\na one\n',
            '# TYPE a histogram\na_bucket{le="1"} 1\na_sum 1\na_count 1\n',
            '# TYPE a histogram\na_bucket{le="1"} 2\na_bucket{le="+Inf"} 1\na_count 1\n',
            '# TYPE a histogram\na_bucket{le="+Inf"} 1\na_count 2\n',
        ]) {
            assert.throws(() => parsePrometheusText(text), Error, text);
        }
    });
});
