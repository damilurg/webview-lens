// From the request of a page to the storages, over HTTP: the handlers, the queues and Prometheus as they
// run in a server, and a stand-in for a storage that is pushed to. Neither a real Prometheus nor a real
// database is here.

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';

import {
    createClientLogHandler,
    createMetricsPipeline,
    createPrometheusSink,
    createTimingsHandler,
    createVitalsHandler,
    type MetricsPipelineOptions,
    type MetricsSink,
    RUM_SCHEMA,
    toNodeHandler,
} from '../../src/rum/server.ts';
import { type Family, parsePrometheusText, sumOf } from '../helpers/prometheus-text.ts';
import { itKeepsTheSinkContract } from '../helpers/sink-contract.ts';

const servers: http.Server[] = [];

const listen = async (handler: http.RequestListener): Promise<string> => {
    const server = http.createServer(handler);

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

after(() => {
    for (const server of servers) {
        server.closeAllConnections();
        server.close();
    }
});

type Row = { kind: string; environment: string; name?: string };

/** A storage behind HTTP. It knows a repeated batch by its id, as a database with a key does. */
const startStorage = async () => {
    const batches = new Map<string, Row[]>();
    const state = { mode: 'up' as 'up' | 'down' | 'silent' | 'loses-the-answer', requests: 0 };
    const url = await listen(async (req, res) => {
        const chunks: Buffer[] = [];

        for await (const chunk of req) chunks.push(chunk);
        state.requests += 1;
        if (state.mode === 'silent') return;
        if (state.mode !== 'down') {
            batches.set(
                String(req.headers['x-batch-id']),
                JSON.parse(Buffer.concat(chunks).toString()),
            );
        }
        res.writeHead(state.mode === 'up' ? 204 : 503).end();
    });
    const sink: MetricsSink = {
        name: 'storage',
        write: async ({ id, events }, { signal }) => {
            const rows = events.map(({ kind, environment, data }) => ({
                kind,
                environment,
                ...('name' in data ? { name: data.name } : {}),
            }));
            const answer = await fetch(url, {
                method: 'POST',
                headers: { 'x-batch-id': id },
                body: JSON.stringify(rows),
                signal,
            });

            if (!answer.ok) throw new Error(`the storage answered ${answer.status}`);
        },
    };

    return { sink, state, batches, rows: () => [...batches.values()].flat() };
};

/** A server of the app, with every handler, as in examples/rum/self-hosted. */
const startCollector = async (
    others: readonly MetricsSink[] = [],
    options: Partial<MetricsPipelineOptions> = {},
) => {
    const prometheus = createPrometheusSink();
    const metrics = createMetricsPipeline({ sinks: [prometheus, ...others], ...options });
    const batches = { batch: true, onDropped: metrics.recordDropped };
    const routes: Record<string, ReturnType<typeof toNodeHandler>> = {
        '/api/vitals': toNodeHandler(
            createVitalsHandler({ ...batches, onMetric: metrics.recordVital }),
        ),
        '/api/timings': toNodeHandler(
            createTimingsHandler({ ...batches, onTiming: metrics.recordTiming }),
        ),
        '/api/client-log': toNodeHandler(
            createClientLogHandler({ ...batches, onLog: metrics.recordError }),
        ),
        '/metrics': toNodeHandler(prometheus.handler),
    };
    const url = await listen((req, res) => void routes[req.url ?? '']?.(req, res));

    return {
        metrics,
        statsOf: (at: number) => metrics.stats().sinks[at],
        post: async (path: string, body: unknown) =>
            (await fetch(url + path, { method: 'POST', body: JSON.stringify(body) })).status,
        scrape: async (): Promise<Family[]> =>
            parsePrometheusText(await (await fetch(`${url}/metrics`)).text()),
    };
};

let nextId = 0;

const randomId = (): string => (nextId += 1).toString(16).padStart(32, '0');

const eventOf = (fields: Record<string, unknown>) => ({
    schema: RUM_SCHEMA,
    eventId: randomId(),
    environment: 'production',
    runtime: 'android-webview',
    path: '/',
    ...fields,
});

const vitalOf = (value: number, fields: Record<string, unknown> = {}) =>
    eventOf({ name: 'LCP', value, rating: value <= 2500 ? 'good' : 'poor', ...fields });

/** As the queue of a page sends them. */
const pageBatch = (events: readonly unknown[], dropped = {}) => [
    { schema: 'webview-lens/batch-1', batchId: randomId(), dropped },
    ...events,
];

describe('a storage behind HTTP keeps the contract of a sink', () => {
    itKeepsTheSinkContract(async () => {
        const { sink, rows } = await startStorage();

        return {
            sink,
            countVitals: (environment) =>
                rows().filter((row) => row.kind === 'vital' && row.environment === environment)
                    .length,
        };
    });
});

describe('Feature: metrics of real users go to the storages the owner chose', () => {
    it('Given two servers and a storage, When pages post everything they can, Then Prometheus and the storage have the same numbers', async () => {
        const storage = await startStorage();
        const collectors = [
            await startCollector([storage.sink]),
            await startCollector([storage.sink]),
        ];

        for (const [index, { post }] of collectors.entries()) {
            const vitals = Array.from({ length: 10 * (index + 1) }, (_, i) => vitalOf(200 * i));

            assert.equal(await post('/api/vitals', pageBatch(vitals, { overflow: 2 })), 204);
            assert.equal(
                await post('/api/timings', eventOf({ name: 'bridge.ready', duration: 5 })),
                204,
            );
            assert.equal(await post('/api/client-log', eventOf({ message: 'boom' })), 204);
        }
        await Promise.all(collectors.map(({ metrics }) => metrics.flush()));

        const scrapes = (await Promise.all(collectors.map(({ scrape }) => scrape()))).flat();
        const good = sumOf(scrapes, 'webview_lens_vital_good_total', { name: 'LCP' });

        assert.equal(sumOf(scrapes, 'webview_lens_vital_count', { name: 'LCP' }), 30);
        assert.equal(good, 10 + 13);
        assert.equal(sumOf(scrapes, 'webview_lens_vital_sum'), 200 * (45 + 190));
        assert.equal(sumOf(scrapes, 'webview_lens_timing_count'), 2);
        assert.equal(sumOf(scrapes, 'webview_lens_client_errors_total'), 2);
        assert.equal(
            sumOf(scrapes, 'webview_lens_events_dropped_total', { reason: 'overflow' }),
            4,
        );

        const kinds = storage.rows().map(({ kind }) => kind);

        assert.deepEqual(
            ['vital', 'timing', 'error', 'dropped'].map(
                (kind) => kinds.filter((item) => item === kind).length,
            ),
            [30, 2, 2, 2],
        );
    });

    it('Given a storage that is down and one that loses its answers, When it is back, Then nothing is missing and nothing is twice', async () => {
        const storage = await startStorage();
        const { metrics, post, scrape, statsOf } = await startCollector([storage.sink]);

        storage.state.mode = 'down';
        assert.equal(await post('/api/vitals', pageBatch([vitalOf(1), vitalOf(2)])), 204);
        await metrics.flush();
        storage.state.mode = 'loses-the-answer';
        await metrics.flush();
        assert.equal(statsOf(1)?.waiting, 2);
        storage.state.mode = 'up';
        await post('/api/vitals', vitalOf(3));
        await metrics.flush();
        assert.equal(storage.state.requests, 4);
        assert.equal(storage.batches.size, 2);
        assert.equal(storage.rows().length, 3);
        assert.deepEqual(statsOf(1), {
            sink: 'storage',
            waiting: 0,
            written: 3,
            dropped: { overflow: 0, undelivered: 0, refused: 0 },
        });
        assert.equal(sumOf(await scrape(), 'webview_lens_vital_count'), 3);
    });

    it('Given a storage that never answers, When 20 000 events come over 20 connections, Then pages do not wait, the queue stays small and every event is accounted for', async () => {
        const storage = await startStorage();
        const { metrics, post, scrape, statsOf } = await startCollector([storage.sink], {
            maxQueue: 1000,
            maxBatch: 100,
            timeout: 1000,
        });

        storage.state.mode = 'silent';

        const sendMany = async () => {
            for (let i = 0; i < 20; i += 1) {
                const events = Array.from({ length: 50 }, (_, value) => vitalOf(value));

                assert.equal(await post('/api/vitals', pageBatch(events)), 204);
                assert.ok((statsOf(1)?.waiting ?? Infinity) <= 1100);
            }
        };

        await Promise.all(Array.from({ length: 20 }, sendMany));

        const { waiting = 0, written, dropped } = statsOf(1) ?? {};

        assert.equal(written, 0);
        assert.equal(waiting + (dropped?.overflow ?? 0), 20_000);
        assert.ok(storage.state.requests <= 2, 'one write at a time');

        const families = await scrape();

        assert.equal(sumOf(families, 'webview_lens_vital_count'), 20_000);
        assert.equal(
            sumOf(families, 'webview_lens_sink_events_total', {
                sink: 'storage',
                outcome: 'overflow',
            }),
            dropped?.overflow,
        );
        await metrics.stop();
        assert.equal(statsOf(1)?.waiting, 0);
        assert.equal(statsOf(1)?.dropped.undelivered, waiting);
    });

    it('Given pages of a stand, a developer, a lab and real users, When they post to one server, Then only the last two are stored, each under its own names', async () => {
        const storage = await startStorage();
        const { metrics, post, scrape } = await startCollector([storage.sink]);

        for (const [environment, count] of [
            ['production', 1],
            ['lab', 2],
            ['synthetic', 3],
            ['preview', 4],
            ['development', 5],
        ] as const) {
            for (let i = 0; i < count; i += 1) {
                assert.equal(await post('/api/vitals', vitalOf(100, { environment })), 204);
            }
        }
        // A client without an envelope, as in 0.4.2: nobody knows where it comes from.
        assert.equal(
            await post('/api/vitals', { name: 'LCP', value: 1, rating: 'good', path: '/' }),
            204,
        );
        await metrics.flush();

        const families = await scrape();
        const names = families.map(({ name }) => name).filter((name) => /_vital$/.test(name));

        assert.deepEqual(names, [
            'webview_lens_vital',
            'webview_lens_lab_vital',
            'webview_lens_synthetic_vital',
        ]);
        assert.deepEqual(
            names.map((name) => sumOf(families, `${name}_count`)),
            [1, 2, 3],
        );
        assert.deepEqual(
            new Set(storage.rows().map(({ environment }) => environment)),
            new Set(['production', 'lab', 'synthetic']),
        );
        assert.deepEqual(
            ['preview', 'development', 'unknown'].map((environment) =>
                sumOf(families, 'webview_lens_events_skipped_total', { environment }),
            ),
            [4, 5, 1],
        );
    });
});
