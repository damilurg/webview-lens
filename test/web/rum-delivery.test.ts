// The queue of RUM events (src/rum/delivery.ts) and the batches the handlers take (`batch: true`): a page
// that is hidden or closed, a network that is gone, a server that is down or is older than the page. The
// page is a stand-in and the clock is a mock; the handlers of the server are the real ones.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { DROP_REASONS } from '../../src/rum/batch.ts';
import {
    type Answer as PageAnswer,
    createDeliveryIn,
    type DeliveryPage,
} from '../../src/rum/delivery.ts';
import {
    createDelivery,
    createErrorReporter,
    createTimingReporter,
    createVitalsReporter,
    type DeliveryOptions,
    type EnvelopeOptions,
} from '../../src/rum/index.ts';
import {
    type BatchOptions,
    type ClientLogEntry,
    createClientLogHandler,
    createRateLimiter,
    createRumAggregator,
    createTimingsHandler,
    createVitalsHandler,
    type DroppedEvents,
    type ParseOptions,
    type RejectReason,
    type TimingMetric,
    toPrometheusText,
    type VitalMetric,
} from '../../src/rum/server.ts';
import recorded from '../fixtures/rum-0.4.2.json' with { type: 'json' };

const TIMINGS = '/api/timings';
const MINUTE = 60_000;
const envelope: EnvelopeOptions = { environment: 'production', release: '1.4.0' };

type Stored = VitalMetric | TimingMetric | ClientLogEntry;

/** The three handlers with an aggregator, and what their callbacks got. */
const createServer = ({
    batch = true,
    scrubLegacy = true,
}: Pick<BatchOptions, 'batch'> & ParseOptions = {}) => {
    const stored: Stored[] = [];
    const dropped: DroppedEvents[] = [];
    const rejected: RejectReason[] = [];
    const rum = createRumAggregator();
    const failing = { times: 0 };
    const keep = (event: Stored) => {
        if (failing.times > 0) {
            failing.times -= 1;
            throw new Error('the database is down');
        }
        stored.push(event);
    };
    const options = {
        batch,
        scrubLegacy,
        onReject: (reason: RejectReason) => void rejected.push(reason),
        onDropped: (lost: DroppedEvents) => {
            dropped.push(lost);
            rum.recordDropped(lost);
        },
    };
    const routes: Record<string, (request: Request) => Promise<Response>> = {
        '/api/vitals': createVitalsHandler({
            ...options,
            onMetric: (metric) => {
                keep(metric);
                rum.recordVital(metric);
            },
        }),
        [TIMINGS]: createTimingsHandler({
            ...options,
            onTiming: (timing) => {
                keep(timing);
                rum.recordTiming(timing);
            },
        }),
        '/api/client-log': createClientLogHandler({
            ...options,
            onLog: (entry) => {
                keep(entry);
                rum.recordError(entry);
            },
        }),
    };
    const post = async (
        endpoint: string,
        body: string,
        headers: Record<string, string> = {},
    ): Promise<number> => {
        const request = new Request(`https://a.example.test${endpoint}`, {
            method: 'POST',
            body,
            headers,
        });

        // As toNodeHandler and the frameworks do with a callback that throws.
        const response = await routes[endpoint]?.(request).catch(
            () => new Response(null, { status: 500 }),
        );

        return response?.status ?? 404;
    };
    const names = () => stored.map((event) => ('name' in event ? event.name : event.message));

    return { post, stored, dropped, rejected, failing, names, rum };
};

interface Hit {
    endpoint: string;
    body: string;
}

type Answer = (hit: Hit) => number | PageAnswer | Promise<number | PageAnswer>;

/** A page whose network, screen and closing the test decides. */
const createPage = (answer: Answer) => {
    const posts: Hit[] = [];
    const beacons: Hit[] = [];
    const state = { isHidden: false, isOffline: false, isBeaconTaken: true, answer };
    let handlers: Parameters<DeliveryPage['listen']>[0] | undefined;
    const page: DeliveryPage = {
        isHidden: () => state.isHidden,
        isOffline: () => state.isOffline,
        beacon: (endpoint, body) => {
            if (state.isBeaconTaken) beacons.push({ endpoint, body });

            return state.isBeaconTaken;
        },
        post: async (endpoint, body) => {
            posts.push({ endpoint, body });
            if (state.isOffline) throw new TypeError('Failed to fetch');

            const answer = await state.answer({ endpoint, body });

            return typeof answer === 'number' ? { status: answer } : answer;
        },
        listen: (given) => {
            handlers = given;

            return () => {
                handlers = undefined;
            };
        },
    };

    return {
        page,
        posts,
        beacons,
        state,
        isListening: () => handlers !== undefined,
        hide: () => {
            state.isHidden = true;
            handlers?.onLeave();
        },
        show: () => {
            state.isHidden = false;
        },
        goOnline: () => {
            state.isOffline = false;
            handlers?.onOnline();
        },
    };
};

/** Lets answers arrive: the handlers read bodies as streams. */
const settle = async (turns = 12): Promise<void> => {
    for (let turn = 0; turn < turns; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
};

const pass = async (ms: number): Promise<void> => {
    mock.timers.tick(ms);
    await settle();
};

const eventsOf = ({ body }: Hit): Record<string, unknown>[] => {
    const parsed = JSON.parse(body) as Record<string, unknown> | Record<string, unknown>[];

    return Array.isArray(parsed) ? parsed.slice(1) : [parsed];
};

const namesOf = (hit: Hit) => eventsOf(hit).map(({ name }) => name);

const start = (answer: Answer, options: DeliveryOptions = {}) => {
    const web = createPage(answer);
    const delivery = createDeliveryIn(web.page, options);
    const report = createTimingReporter({
        transport: delivery.transport,
        envelope,
        path: () => '/',
    });

    return { ...web, delivery, report: (name: string) => report(name, 1) };
};

const NOTHING_DROPPED = { overflow: 0, oversize: 0, refused: 0, undelivered: 0 };

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
});

describe('RUM delivery: batches', () => {
    it('events of five seconds go in one request for each endpoint, and each reaches its callback', async () => {
        const server = createServer();
        const { delivery, page, posts } = start(({ endpoint, body }) =>
            server.post(endpoint, body),
        );
        const shared = { transport: delivery.transport, envelope, path: () => '/cart' };

        assert.ok(page);
        createVitalsReporter(shared)({ name: 'LCP', value: 1200 });
        createTimingReporter(shared)('bridge.init', 40);
        createTimingReporter(shared)('hydration', 90);
        createErrorReporter(shared)({ source: 'window.error', message: 'boom' });

        await pass(4999);
        assert.equal(posts.length, 0);
        assert.equal(delivery.stats().waiting, 4);
        await pass(1);

        assert.deepEqual(
            posts.map(({ endpoint }) => endpoint),
            ['/api/vitals', TIMINGS, '/api/client-log'],
        );
        assert.deepEqual(server.names().sort(), ['LCP', 'boom', 'bridge.init', 'hydration']);
        assert.deepEqual(delivery.stats(), {
            waiting: 0,
            delivered: 4,
            unconfirmed: 0,
            dropped: NOTHING_DROPPED,
        });
        await pass(60 * MINUTE);
        assert.equal(posts.length, 3, 'a page that reports nothing asks for nothing');
    });

    it('a full batch goes at once; a batch keeps to its count and its size', async () => {
        const server = createServer();
        const byCount = start(({ endpoint, body }) => server.post(endpoint, body), { maxBatch: 3 });

        for (const name of ['a', 'b', 'c', 'd']) byCount.report(name);
        await settle();
        assert.deepEqual(byCount.posts.map(namesOf), [['a', 'b', 'c']]);

        const bySize = start(() => 204, { maxBatchBytes: 1024 });

        for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) bySize.report(name);
        await pass(20_000);
        await pass(20_000);
        await pass(20_000);
        assert.ok(bySize.posts.length > 1);
        for (const { body } of bySize.posts) assert.ok(Buffer.byteLength(body) <= 1024);
        assert.deepEqual(bySize.posts.flatMap(namesOf), ['a', 'b', 'c', 'd', 'e', 'f']);
    });

    it('one request at a time: what comes meanwhile waits', async () => {
        let answer = (_status: number) => undefined as void;
        const { report, posts } = start(
            () => new Promise<number>((resolve) => (answer = resolve)),
            {
                maxBatch: 1,
            },
        );

        report('a');
        report('b');
        report('c');
        await settle();
        assert.equal(posts.length, 1);
        answer(204);
        await settle();
        assert.deepEqual(posts.map(namesOf), [['a'], ['b']]);
    });

    it('odd limits do not hang the page', async () => {
        const { report, posts } = start(() => 204, { maxBatch: 0, maxQueue: 0, flushInterval: 0 });

        report('a');
        report('b');
        await pass(1);
        assert.ok(posts.length > 0);
    });
});

describe('RUM delivery: what was given up is counted, on the page and on the server', () => {
    it('a full queue lets the oldest go; an event bigger than a batch is not sent', async () => {
        const server = createServer();
        const { delivery, report } = start(({ endpoint, body }) => server.post(endpoint, body), {
            maxQueue: 2,
        });

        delivery.transport(TIMINGS, JSON.stringify({ name: 'x'.repeat(17 * 1024) }));
        for (const name of ['a', 'b', 'c', 'd']) report(name);

        assert.deepEqual(delivery.stats().dropped, {
            ...NOTHING_DROPPED,
            overflow: 2,
            oversize: 1,
        });
        await pass(5000);
        assert.deepEqual(server.names(), ['c', 'd']);
        assert.deepEqual(server.dropped, [
            {
                counts: { overflow: 2, oversize: 1 },
                environment: 'production',
                runtime: 'browser',
            },
        ]);
        assert.match(
            toPrometheusText(server.rum.snapshot()),
            /^webview_lens_events_dropped_total\{reason="overflow",env="browser",environment="production"\} 2$/m,
        );

        report('e');
        await pass(5000);
        assert.equal(server.dropped.length, 1, 'told once');
    });

    it('the count is told once, also when the batch that tells it is sent again', async () => {
        const server = createServer();
        let isAnswerLost = true;
        const { report } = start(
            async ({ endpoint, body }) => {
                const status = await server.post(endpoint, body);

                if (isAnswerLost) throw new TypeError('Load failed');

                return status;
            },
            { maxQueue: 1 },
        );

        report('a');
        report('b');
        await pass(5000);
        isAnswerLost = false;
        await pass(MINUTE);
        assert.deepEqual(
            server.dropped.map(({ counts }) => counts),
            [{ overflow: 1 }],
        );
        assert.equal(server.rum.snapshot().dropped?.[0]?.count, 1);
    });

    for (const status of [403, 500]) {
        it(`a batch given up after ${status} takes its own count back to the next one`, async () => {
            const server = createServer();
            const { report, state } = start(() => status, { maxQueue: 1 });

            report('a');
            report('b');
            for (let i = 0; i < 20; i += 1) await pass(MINUTE);
            state.answer = ({ endpoint, body }) => server.post(endpoint, body);
            report('c');
            for (let i = 0; i < 5; i += 1) await pass(MINUTE);
            assert.deepEqual(
                server.dropped.map(({ counts }) => counts),
                [{ overflow: 1, [status === 403 ? 'refused' : 'undelivered']: 1 }],
            );
        });
    }

    it('nothing about it in the snapshot and /metrics of a server that was told nothing', () => {
        const { rum } = createServer();

        rum.recordDropped({ counts: {} });
        assert.equal('dropped' in rum.snapshot(), false);
        assert.doesNotMatch(toPrometheusText(rum.snapshot()), /_dropped_total/);
        rum.recordDropped({ counts: { refused: 2 } });
        rum.recordDropped({ counts: { refused: 3 } });
        assert.deepEqual(rum.snapshot().dropped, [{ reason: 'refused', env: 'unknown', count: 5 }]);
        rum.reset();
        assert.equal('dropped' in rum.snapshot(), false);
    });
});

describe('RUM delivery: a server that is down', () => {
    const down: Record<string, Answer> = {
        'answers 503': () => 503,
        'does not answer': () => Promise.reject(new TypeError('Failed to fetch')),
        'has too many requests': () => 429,
    };

    for (const [what, answer] of Object.entries(down)) {
        it(`${what}: no storm of attempts in an hour of a busy page, and a queue that does not grow`, async () => {
            const { report, posts, delivery } = start(answer);
            const minutes: number[] = [];

            // An event a second: 3600 requests of a reporter without a queue.
            for (let second = 0; second < 3600; second += 1) {
                report('tick');
                mock.timers.tick(1000);
                await settle(2);
                if (second % 60 === 59) minutes.push(posts.length);
            }

            assert.ok(posts.length <= 40, `${posts.length} requests in an hour`);
            assert.ok((minutes[0] ?? 0) <= 6, `${minutes[0]} requests in the first minute`);
            assert.ok(delivery.stats().waiting <= 120, 'the queue and one batch on its way');

            const { waiting, dropped } = delivery.stats();
            const lost = Object.values(dropped).reduce((sum, count) => sum + count, 0);

            assert.equal(waiting + lost, 3600, 'each event is somewhere');
        });
    }

    it('pauses grow to five minutes, and pages do not come back at the same moment', async () => {
        const pausesOf = async (random: number) => {
            const pauses: number[] = [];
            let at = 0;
            let last = 0;

            mock.method(Math, 'random', () => random);

            const { delivery } = start(() => {
                pauses.push(at - last);
                last = at;

                return 500;
            });

            delivery.transport(TIMINGS, '{}');
            while (at < 30 * MINUTE) {
                at += 500;
                mock.timers.tick(500);
                await settle(2);
            }
            mock.restoreAll();

            return pauses.slice(1);
        };

        assert.deepEqual(await pausesOf(0), [2500, 5000, 10_000, 20_000, 40_000, 80_000, 150_000]);
        assert.deepEqual(
            await pausesOf(1),
            [5000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000],
        );
    });

    it('back after a while: the queue arrives whole, in order, each event once', async () => {
        const server = createServer();
        let isDown = true;
        const { report, delivery } = start(({ endpoint, body }) =>
            isDown ? 502 : server.post(endpoint, body),
        );
        const names = Array.from({ length: 50 }, (_, index) => `t${index}`);

        for (const name of names) report(name);
        await pass(MINUTE);
        isDown = false;
        for (let i = 0; i < 6; i += 1) await pass(MINUTE);

        assert.deepEqual(server.names(), names);
        assert.deepEqual(delivery.stats(), {
            waiting: 0,
            delivered: 50,
            unconfirmed: 0,
            dropped: NOTHING_DROPPED,
        });
    });

    it('a batch the server fails on every time is given up, and the next one goes', async () => {
        const server = createServer();
        const { report, delivery } = start(({ endpoint, body }) =>
            body.includes('poison') ? 500 : server.post(endpoint, body),
        );

        report('poison');
        await pass(5000);
        report('fine');
        for (let i = 0; i < 20; i += 1) await pass(MINUTE);

        assert.deepEqual(server.names(), ['fine']);
        assert.equal(delivery.stats().dropped.undelivered, 1);
        assert.deepEqual(server.dropped[0]?.counts, { undelivered: 1 });
    });

    it('an answer that no attempt changes (403, 404) is final: counted, not repeated', async () => {
        const { report, posts, delivery } = start(() => 404);

        report('a');
        for (let i = 0; i < 10; i += 1) await pass(MINUTE);
        assert.equal(posts.length, 1);
        assert.equal(delivery.stats().dropped.refused, 1);
    });

    it('one broken endpoint does not hold up the others', async () => {
        const server = createServer();
        const { report, delivery } = start(({ endpoint, body }) =>
            endpoint === TIMINGS ? 500 : server.post(endpoint, body),
        );

        report('a');
        createErrorReporter({ transport: delivery.transport, envelope })({ message: 'boom' });
        await pass(5000);
        assert.deepEqual(server.names(), ['boom']);
    });
});

describe('RUM delivery: a server that says when to come back', () => {
    const busy = (seconds: number) => () => ({ status: 429, retryAfterMs: seconds * 1000 });

    it('waits that long, and its own pause on top, so that pages do not come back together', async () => {
        for (const random of [0, 1]) {
            mock.method(Math, 'random', () => random);

            const { posts, state, delivery } = start(busy(120));

            delivery.transport(TIMINGS, '{}');
            await pass(5000);
            assert.equal(posts.length, 1);
            state.answer = () => 204;
            await pass(120_000);
            assert.equal(posts.length, 1);
            await pass(random === 0 ? 2500 : 5000);
            assert.equal(posts.length, 2);
            assert.equal(delivery.stats().delivered, 1);
            mock.restoreAll();
        }
    });

    it('`online` does not cut it short; without such an answer it does', async () => {
        const { report, posts, state, goOnline } = start(busy(120));

        report('a');
        await pass(5000);
        goOnline();
        await settle();
        assert.equal(posts.length, 1);

        state.answer = () => 503;
        await pass(125_000);
        assert.equal(posts.length, 2);
        goOnline();
        await settle();
        assert.equal(posts.length, 3);
    });

    it('with the limiter of the handlers: a page over the limit gets all its events in, each once', async () => {
        mock.timers.reset();
        mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_798_000_000_000 });

        const stored: string[] = [];
        const statuses: number[] = [];
        const handler = createTimingsHandler({
            batch: true,
            rateLimit: createRateLimiter({ max: 2, windowMs: MINUTE }),
            onTiming: ({ name }) => void stored.push(name),
        });
        const { report, delivery } = start(async ({ endpoint, body }) => {
            const answer = await handler(
                new Request(`https://a.example.test${endpoint}`, { method: 'POST', body }),
            );
            const seconds = Number(answer.headers.get('retry-after') ?? 0);

            statuses.push(answer.status);

            return { status: answer.status, retryAfterMs: seconds * 1000 };
        });
        const names = Array.from({ length: 60 }, (_, index) => `t${index}`);

        // Five minutes of a busy page.
        for (const name of names) {
            report(name);
            await pass(5000);
        }
        for (let i = 0; i < 5; i += 1) await pass(MINUTE);

        assert.deepEqual(stored, names);
        assert.ok(statuses.includes(429));
        assert.equal(delivery.stats().delivered, names.length);
    });

    it('is given up after the same eight attempts, and events are counted', async () => {
        const { report, posts, delivery } = start(busy(1));

        report('a');
        for (let i = 0; i < 20; i += 1) await pass(6 * MINUTE);
        assert.equal(posts.length, 8);
        assert.equal(delivery.stats().dropped.undelivered, 1);
    });
});

describe('RUM delivery: an event sent twice is stored once', () => {
    const loseFirstAnswer = (server: ReturnType<typeof createServer>): Answer => {
        let isLost = false;

        return async ({ endpoint, body }) => {
            const status = await server.post(endpoint, body);

            if (isLost) return status;
            isLost = true;
            throw new TypeError('The network connection was lost.');
        };
    };

    it('the answer was lost on the way: the same batch again, the callbacks run once', async () => {
        const server = createServer();
        const { report, posts, delivery } = start(loseFirstAnswer(server));

        report('a');
        report('b');
        await pass(5000);
        await pass(MINUTE);
        assert.equal(posts.length, 2);
        assert.equal(posts[0]?.body, posts[1]?.body);
        assert.deepEqual(server.names(), ['a', 'b']);
        assert.equal(delivery.stats().delivered, 2);
    });

    it('also events without an envelope, which have no id of their own', async () => {
        const server = createServer();
        const { page } = createPage(loseFirstAnswer(server));
        const { transport } = createDeliveryIn(page);
        const report = createTimingReporter({ transport, path: () => '/' });

        report('same', 1);
        report('same', 1);
        await pass(5000);
        await pass(MINUTE);
        assert.deepEqual(server.names(), ['same', 'same']);
    });

    it('an event in two batches, or in a batch and alone, is told by its id', async () => {
        const server = createServer();
        const old = createServer({ batch: false });
        const { report, posts } = start(() => 204);

        report('a');
        await pass(5000);

        const [event] = posts.map(eventsOf)[0] ?? [];
        const alone = JSON.stringify(event);
        const listOf = (digit: string) =>
            JSON.stringify([{ schema: 'webview-lens/batch-1', batchId: digit.repeat(32) }, event]);

        for (const body of [listOf('1'), listOf('2'), alone, alone]) {
            assert.equal(await server.post(TIMINGS, body), 204);
        }
        assert.deepEqual(server.names(), ['a']);

        // Without `batch` a handler remembers nothing, as before.
        for (const body of [alone, alone]) await old.post(TIMINGS, body);
        assert.deepEqual(old.names(), ['a', 'a']);
    });

    it('a callback that failed half way gets only the rest', async () => {
        const server = createServer();
        const { report } = start(({ endpoint, body }) => server.post(endpoint, body));
        const { post } = server;

        report('a');
        report('b');
        report('c');
        server.failing.times = 1;
        await pass(5000);
        assert.deepEqual(server.names(), []);
        await pass(MINUTE);
        assert.deepEqual(server.names(), ['a', 'b', 'c']);

        // The first was stored, the second failed.
        const keep = createTimingsHandler({
            batch: true,
            onTiming: ({ name }) => {
                calls.push(name);
                if (name === 'e' && calls.length === 2) throw new Error('down');
            },
        });
        const calls: string[] = [];
        const id = (digit: string) => digit.repeat(32);
        const event = (name: string, digit: string) => ({
            name,
            duration: 1,
            path: '/',
            schema: 'webview-lens/1',
            eventId: id(digit),
            environment: 'production',
            runtime: 'browser',
        });
        const body = JSON.stringify([
            { schema: 'webview-lens/batch-1', batchId: id('f') },
            event('d', '1'),
            event('e', '2'),
        ]);
        const send = () => keep(new Request('https://a.test/', { method: 'POST', body }));

        assert.ok(post);
        await assert.rejects(send(), /down/);
        assert.equal((await send()).status, 204);
        assert.deepEqual(calls, ['d', 'e', 'e']);
    });

    it('the second copy waits for the first: it is not told 204 for an event that was then lost', async () => {
        let fail = (_error: Error) => undefined as void;
        let calls = 0;
        const handler = createTimingsHandler({
            batch: true,
            onTiming: () => {
                calls += 1;

                return calls === 1 ? new Promise<void>((_, reject) => (fail = reject)) : undefined;
            },
        });
        const { posts, report } = start(() => 500);

        report('a');
        await pass(5000);

        const send = () =>
            handler(
                new Request('https://a.test/', { method: 'POST', body: posts[0]?.body ?? '' }),
            ).then(
                ({ status }) => status,
                () => 500,
            );
        const both = [send(), send()];

        await settle();
        fail(new Error('down'));
        assert.deepEqual(await Promise.all(both), [500, 500]);
        assert.equal(await send(), 204);
        assert.equal(calls, 2);
    });
});

describe('RUM delivery: the page is hidden or closed', () => {
    it('everything goes to sendBeacon at once, and is not called delivered', async () => {
        const server = createServer();
        const { report, hide, beacons, posts, delivery } = start(({ endpoint, body }) =>
            server.post(endpoint, body),
        );

        report('first');
        await pass(5000);
        report('a');
        report('b');
        hide();

        assert.deepEqual(beacons.map(namesOf), [['a', 'b']], 'synchronously: the page may be gone');
        assert.deepEqual(delivery.stats(), {
            waiting: 0,
            delivered: 1,
            unconfirmed: 2,
            dropped: NOTHING_DROPPED,
        });
        await pass(60 * MINUTE);
        assert.equal(posts.length, 1);
        assert.equal(beacons.length, 1);
    });

    it('CLS and INP, which come when the page is already hidden, go at once', () => {
        const { hide, beacons, delivery } = start(() => 204);
        const report = createVitalsReporter({ transport: delivery.transport, envelope });

        hide();
        report({ name: 'CLS', value: 0.05 });
        report({ name: 'INP', value: 120 });
        assert.deepEqual(beacons.flatMap(namesOf), ['CLS', 'INP']);
    });

    it('before the first answer events go one by one, so that no server of any version loses them', async () => {
        const old = createServer({ batch: false });
        const { report, hide, beacons } = start(() => 204);

        report('a');
        report('b');
        hide();
        for (const { endpoint, body } of beacons) {
            assert.equal(await old.post(endpoint, body), 204);
        }
        assert.deepEqual(old.names(), ['a', 'b']);
    });

    it('a request on its way is left to finish and not sent again', async () => {
        const { report, hide, beacons, delivery } = start(() => new Promise<number>(() => {}));

        report('a');
        await pass(5000);
        report('b');
        hide();
        assert.deepEqual(beacons.flatMap(namesOf), ['b']);
        assert.equal(delivery.stats().waiting, 1);
    });

    it('a batch between two attempts goes as it was, so the server knows it', async () => {
        const server = createServer();
        let status = 204;
        const { report, hide, beacons, posts } = start(({ endpoint, body }) =>
            status === 204 ? server.post(endpoint, body) : status,
        );

        report('first');
        await pass(5000);
        status = 503;
        report('a');
        await pass(5000);
        hide();
        assert.equal(beacons[0]?.body, posts[1]?.body);
    });

    it('a beacon the browser does not take (its 64 KiB are full) is tried as a request and kept', async () => {
        const { report, hide, show, posts, state, delivery } = start(() => 503);

        state.isBeaconTaken = false;
        report('a');
        hide();
        await settle();
        assert.equal(posts.length, 1);
        assert.deepEqual(delivery.stats().unconfirmed, 0);
        assert.equal(delivery.stats().waiting, 1);
        show();
        state.answer = () => 204;
        await pass(MINUTE);
        assert.equal(delivery.stats().delivered, 1);
    });

    it('a page that comes back goes on', async () => {
        const server = createServer();
        const { report, hide, show } = start(({ endpoint, body }) => server.post(endpoint, body));

        hide();
        show();
        report('after');
        await pass(5000);
        assert.deepEqual(server.names(), ['after']);
    });

    it('`flush` does the same for an app that closes the WebView itself; `stop` ends it', async () => {
        const { report, delivery, beacons, posts, isListening } = start(() => 204);

        report('a');
        delivery.flush();
        assert.equal(beacons.length, 1);
        report('b');
        delivery.stop();
        assert.equal(beacons.length, 2);
        assert.equal(isListening(), false);
        report('c');
        await pass(MINUTE);
        assert.equal(posts.length, 0);
        assert.equal(delivery.stats().waiting, 0);
    });
});

describe('RUM delivery: no network', () => {
    it('keeps events while offline, also when the app goes to the background, and sends them after', async () => {
        const server = createServer();
        const { report, state, hide, show, goOnline, beacons, posts, delivery } = start(
            ({ endpoint, body }) => server.post(endpoint, body),
        );

        state.isOffline = true;
        report('a');
        hide();
        await settle();
        assert.equal(beacons.length, 0, 'a beacon would be lost');
        show();
        report('b');
        // Longer than the attempts at a server that is down would last.
        for (let i = 0; i < 90; i += 1) await pass(MINUTE);
        assert.ok(posts.length <= 40, `${posts.length} attempts in an hour and a half`);
        assert.equal(delivery.stats().waiting, 2);

        goOnline();
        await settle();
        await pass(5000);
        assert.deepEqual(server.names(), ['a', 'b']);
        assert.deepEqual(delivery.stats().dropped, NOTHING_DROPPED);
    });

    it('a WebView that always says it is offline still sends', async () => {
        const server = createServer();
        const web = createPage(() => 204);
        const { transport } = createDeliveryIn({
            ...web.page,
            isOffline: () => true,
            post: async (endpoint, body) => ({ status: await server.post(endpoint, body) }),
        });
        const report = createTimingReporter({ transport, envelope });

        report('a', 1);
        await pass(5000);
        report('b', 1);
        web.hide();
        await settle();
        assert.deepEqual(server.names(), ['a', 'b']);
    });
});

describe('RUM delivery: servers and clients of 0.4.2', () => {
    /** What the handlers of 0.4.2 do with a list: no size over 2 KiB for metrics, no fields in it. */
    it('a server without batches refuses the first one and gets the same events one by one', async () => {
        const old = createServer({ batch: false });
        const { delivery, posts } = start(({ endpoint, body }) => old.post(endpoint, body));
        const shared = { transport: delivery.transport, envelope, path: () => '/' };
        const names = Array.from({ length: 12 }, (_, index) => `t${index}`);

        for (const name of names) createTimingReporter(shared)(name, 1);
        createErrorReporter(shared)({ message: 'boom' });
        await pass(5000);
        await settle(200);

        // 413 for a long list of timings, 400 for a short one of errors.
        assert.deepEqual(old.rejected.sort(), ['invalid', 'too-large']);
        assert.deepEqual(old.names().sort(), [...names, 'boom'].sort());
        assert.equal(posts.length, 2 + 13);

        createTimingReporter(shared)('later', 1);
        await settle();
        assert.ok(old.names().includes('later'));
        assert.equal(old.rejected.length, 2, 'it does not ask again');
        assert.deepEqual(delivery.stats().dropped, NOTHING_DROPPED);
    });

    it('such a server gets an event once: it would not know a second copy', async () => {
        const old = createServer({ batch: false });
        const { report, posts, state, delivery } = start(({ endpoint, body }) =>
            old.post(endpoint, body),
        );

        report('a');
        await pass(5000);
        state.answer = () => 502;
        report('b');
        for (let i = 0; i < 10; i += 1) await pass(MINUTE);
        assert.deepEqual(posts.filter(({ body }) => body.includes('"b"')).length, 1);
        assert.equal(delivery.stats().dropped.undelivered, 1);
    });

    it('a server with `batch` answers clients of 0.4.2 as it always did', async () => {
        const server = createServer({ scrubLegacy: false });
        const headers = {
            referer: 'https://a.example.test/user/12345?t=1',
            'user-agent': 'UA/1.0',
        };
        const statuses: number[] = [];

        // Twice: equal events of a client without ids are different events.
        for (const { endpoint, body } of [...recorded.sent, ...recorded.sent]) {
            statuses.push(await server.post(endpoint, JSON.stringify(body), headers));
        }
        assert.deepEqual(statuses, [...recorded.statuses, ...recorded.statuses]);
        assert.deepEqual(server.stored, [...recorded.received, ...recorded.received]);
    });

    it('a single event keeps its own limit of size on a server with `batch`', async () => {
        const { post, rejected } = createServer();
        const big = { name: 'a', duration: 1, path: '/', pad: 'x'.repeat(3000) };

        assert.equal(await post(TIMINGS, JSON.stringify(big)), 413);
        assert.deepEqual(rejected, ['too-large']);
    });
});

describe('RUM delivery: a batch on the server is input from anyone', () => {
    const header = { schema: 'webview-lens/batch-1', batchId: '0'.repeat(32) };
    const timing = { name: 'a', duration: 1, path: '/' };
    const post = (server: ReturnType<typeof createServer>, body: unknown) =>
        server.post(TIMINGS, JSON.stringify(body));

    it('a list without a header it knows is refused', async () => {
        const server = createServer();

        for (const body of [
            [],
            [timing],
            [null, timing],
            [{ ...header, schema: 'webview-lens/batch-2' }, timing],
            [{ ...header, batchId: 'x' }, timing],
            [{ ...header, batchId: undefined }, timing],
            [{ ...header, dropped: 5 }, timing],
        ]) {
            assert.equal(await post(server, body), 400, JSON.stringify(body));
        }
        assert.deepEqual(server.stored, []);
    });

    it('each event is checked: a broken or a big one is told to onReject, the others are taken', async () => {
        const server = createServer();
        const events = [
            timing,
            { ...timing, duration: -1 },
            7,
            { ...timing, pad: 'x'.repeat(3000) },
        ];

        assert.equal(await post(server, [header, ...events, { ...timing, name: 'z' }]), 204);
        assert.deepEqual(server.names(), ['a', 'z']);
        assert.deepEqual(server.rejected, ['invalid', 'invalid', 'too-large']);
    });

    it('limits of size and count, its own ones too', async () => {
        const server = createServer();
        const many = Array.from({ length: 51 }, () => timing);

        assert.equal(await post(server, [header, ...many]), 413);
        assert.equal(await post(server, [header, { pad: 'x'.repeat(65 * 1024) }]), 413);
        assert.equal(
            await post(createServer({ batch: { maxEvents: 1 } }), [header, timing, timing]),
            413,
        );
        assert.equal(
            await post(createServer({ batch: { maxEvents: 51 } }), [header, ...many]),
            204,
        );
    });

    it('remembers the last 10 000 events, not all of them', async () => {
        const seen: string[] = [];
        const handler = createTimingsHandler({
            batch: { maxBytes: 1e6, maxEvents: 1e4 },
            onTiming: ({ name }) => void seen.push(name),
        });
        const send = (batchId: string, count: number) => {
            const events = Array.from({ length: count }, (_, at) => ({
                ...timing,
                name: `t${at}`,
            }));
            const body = JSON.stringify([{ ...header, batchId }, ...events]);

            return handler(new Request('https://a.test/', { method: 'POST', body }));
        };

        await send('1'.repeat(32), 1);
        await send('2'.repeat(32), 9999);
        await send('1'.repeat(32), 1);
        assert.equal(seen.length, 10_000);
        await send('3'.repeat(32), 1);
        await send('1'.repeat(32), 1);
        assert.equal(seen.length, 10_002);
    });

    it('counts of what was dropped: only known reasons and sane numbers', async () => {
        const server = createServer();
        const dropped = { overflow: 1e9, refused: -4, oversize: 'x', undelivered: 2.7, other: 5 };

        assert.equal(await post(server, [{ ...header, dropped }, timing]), 204);
        assert.deepEqual(server.dropped, [{ counts: { overflow: 10_000, undelivered: 2 } }]);
    });

    it('events of a batch are cleaned as single ones are', async () => {
        const server = createServer();
        const [first] = recorded.sent;

        assert.ok(first);
        await server.post(
            '/api/client-log',
            JSON.stringify([
                header,
                {
                    schema: 'webview-lens/1',
                    eventId: '1'.repeat(32),
                    environment: 'production',
                    runtime: 'browser',
                    path: '/u/996700123456',
                    message: 'token=SYNTH a@b.example.test',
                },
            ]),
        );
        assert.equal(server.stored.length, 1);
        assert.doesNotMatch(JSON.stringify(server.stored), /SYNTH|a@b|996700/);
    });
});

describe('RUM delivery: every event is accounted for', () => {
    /** A small generator with a seed, so that a failure can be run again. */
    const createRandom = (seed: number) => {
        let state = seed;

        return () => {
            state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

            return state / 2_147_483_648;
        };
    };

    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
        it(`random losses, hiding and offline, seed ${seed}: stored at most once, none vanishes`, async () => {
            const random = createRandom(seed);

            // The pauses too: the same run each time.
            mock.method(Math, 'random', random);
            const server = createServer({ batch: seed % 4 !== 0 });
            const web = start(
                async ({ endpoint, body }) => {
                    if (random() < 0.2) return 503;
                    const status = await server.post(endpoint, body);

                    if (random() < 0.2) throw new TypeError('lost');

                    return status;
                },
                { maxQueue: 10, maxBatch: 4 },
            );
            const { report, delivery, state, hide, show, goOnline, beacons } = web;
            const count = 200;

            for (let index = 0; index < count; index += 1) {
                report(`t${index}`);
                const dice = random();

                if (dice < 0.1) hide();
                if (dice > 0.1 && dice < 0.3) show();
                if (dice > 0.3 && dice < 0.35) state.isOffline = true;
                if (dice > 0.35 && dice < 0.45) goOnline();
                await pass(random() * 10_000);
            }

            const { waiting, delivered, unconfirmed, dropped } = delivery.stats();
            const lost = DROP_REASONS.reduce((sum, reason) => sum + dropped[reason], 0);

            assert.equal(waiting + delivered + unconfirmed + lost, count);
            assert.ok(delivered > 0 && unconfirmed > 0);

            for (const { endpoint, body } of beacons) await server.post(endpoint, body);

            const names = server.names();

            assert.equal(new Set(names).size, names.length, 'no event is stored twice');
            assert.ok(names.length >= delivered + unconfirmed, 'what is called delivered is there');
        });
    }
});

/** `document`, `window` and `navigator` of a page, with traps where something could be stored. */
const createBrowser = () => {
    const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const window = new EventTarget();
    const beacons: string[] = [];
    const fetched: RequestInit[] = [];
    const touched: string[] = [];
    const network = { answer: () => Promise.resolve(new Response(null, { status: 204 })) };
    const trap = (name: string) => ({
        configurable: true,
        get: () => {
            touched.push(name);

            return undefined;
        },
    });

    Object.defineProperty(document, 'cookie', trap('cookie'));

    const replaced: Record<string, PropertyDescriptor> = {
        document: { configurable: true, value: document },
        window: { configurable: true, value: window },
        navigator: {
            configurable: true,
            value: {
                onLine: true,
                userAgent: '',
                sendBeacon: (endpoint: string) => {
                    if (endpoint === 'broken') throw new TypeError('invalid URL');
                    beacons.push(endpoint);

                    return true;
                },
            },
        },
        fetch: {
            configurable: true,
            value: (_endpoint: string, init: RequestInit) => {
                fetched.push(init);

                return network.answer();
            },
        },
        localStorage: trap('localStorage'),
        sessionStorage: trap('sessionStorage'),
        indexedDB: trap('indexedDB'),
        caches: trap('caches'),
    };
    const real = Object.keys(replaced).map(
        (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
    );

    Object.defineProperties(globalThis, replaced);

    return {
        document,
        window,
        beacons,
        fetched,
        touched,
        network,
        restore: () => {
            for (const [name, descriptor] of real) {
                Reflect.deleteProperty(globalThis, name);
                if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            }
        },
    };
};

describe('createDelivery in a browser', () => {
    let browser: ReturnType<typeof createBrowser>;

    beforeEach(() => {
        browser = createBrowser();
    });
    afterEach(() => browser.restore());

    it('a request that outlives the page, sendBeacon when it is hidden or left; nothing is stored', async () => {
        const { document, window, beacons, fetched, touched } = browser;
        const delivery = createDelivery();
        const report = createTimingReporter({ transport: delivery.transport, envelope });

        report('a', 1);
        await pass(5000);
        assert.equal(fetched.length, 1);
        assert.equal(fetched[0]?.keepalive, true);
        assert.equal(delivery.stats().delivered, 1);

        report('b', 1);
        document.visibilityState = 'hidden';
        document.dispatchEvent(new Event('visibilitychange'));
        assert.equal(beacons.length, 1);

        document.visibilityState = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
        report('c', 1);
        // Older WebKit: the page is left without `visibilitychange`, and INP comes after that.
        window.dispatchEvent(new Event('pagehide'));
        report('d', 1);
        assert.equal(beacons.length, 3);

        window.dispatchEvent(new Event('pageshow'));
        report('e', 1);
        assert.equal(beacons.length, 3);
        assert.equal(delivery.stats().waiting, 1);

        delivery.stop();
        assert.deepEqual(touched, [], 'no storage, no cookies');
    });

    it('a server that says nothing for 15 s counts as no answer', async () => {
        browser.network.answer = () =>
            new Promise((_, reject) => {
                browser.fetched
                    .at(-1)
                    ?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            });

        const delivery = createDelivery();

        createTimingReporter({ transport: delivery.transport, envelope })('a', 1);
        await pass(5000);
        await pass(14_999);
        assert.equal(browser.fetched.length, 1);
        await pass(1);
        await pass(5000);
        assert.equal(browser.fetched.length, 2);
        delivery.stop();
    });

    it('reads `Retry-After` in seconds, an hour at most; not a date and not nonsense', async () => {
        for (const [value, seconds] of [
            ['60', 60],
            ['999999999999999999999', 3600],
            ['Fri, 25 Dec 2026 10:00:00 GMT', 0],
            ['-5', 0],
            ['', 0],
        ] as const) {
            const { fetched, network } = browser;

            fetched.length = 0;
            network.answer = () =>
                Promise.resolve(
                    new Response(null, { status: 429, headers: { 'retry-after': value } }),
                );

            const delivery = createDelivery();

            createTimingReporter({ transport: delivery.transport, envelope })('a', 1);
            await pass(5000);
            if (seconds > 0) await pass(seconds * 1000);
            assert.equal(fetched.length, 1, value);
            await pass(5000);
            assert.equal(fetched.length, 2, value);
            delivery.stop();
        }
    });

    it('back online: what waits goes at once', async () => {
        browser.network.answer = () => Promise.reject(new TypeError('Failed to fetch'));

        const delivery = createDelivery();

        createTimingReporter({ transport: delivery.transport, envelope })('a', 1);
        await pass(5000);
        browser.network.answer = () => Promise.resolve(new Response(null, { status: 204 }));
        browser.window.dispatchEvent(new Event('online'));
        await settle();
        assert.equal(delivery.stats().delivered, 1);
        delivery.stop();
    });

    it('no error of the queue reaches the app, whatever the browser throws', async () => {
        const delivery = createDelivery();

        browser.network.answer = () => {
            throw new Error('a patched fetch');
        };
        delivery.transport('broken', '{}');
        delivery.transport('/api/x', 'not JSON');
        delivery.flush();
        await pass(5000);
        for (let i = 0; i < 20; i += 1) await pass(MINUTE);
        assert.equal(delivery.stats().dropped.undelivered, 1);
        delivery.stop();
    });

    it('one decision for all reporters of a page load; a page out of the sample is silent', async () => {
        const { fetched, beacons, touched } = browser;
        const random = mock.method(Math, 'random', () => 0.3);
        const inside = createDelivery({ sampleRate: 0.31 });

        assert.equal(random.mock.callCount(), 1);
        assert.equal(inside.isSampled, true);
        inside.stop();

        const listen = mock.method(browser.window, 'addEventListener');
        const outside = createDelivery({ sampleRate: 0.3 });
        const shared = { transport: outside.transport, envelope };

        createVitalsReporter(shared)({ name: 'LCP', value: 1 });
        createTimingReporter(shared)('a', 1);
        createErrorReporter(shared)({ message: 'boom' });
        outside.flush();
        await pass(MINUTE);
        outside.stop();

        assert.equal(outside.isSampled, false);
        assert.equal(listen.mock.callCount(), 0);
        assert.deepEqual([fetched, beacons, touched], [[], [], []]);
        assert.deepEqual(outside.stats(), {
            waiting: 0,
            delivered: 0,
            unconfirmed: 0,
            dropped: NOTHING_DROPPED,
        });
    });
});

describe('`rememberSampling`: one decision for a session', () => {
    let browser: ReturnType<typeof createBrowser>;

    beforeEach(() => {
        browser = createBrowser();
    });
    afterEach(() => browser.restore());

    /** The storage of a session, or whatever a WebView has in its place. */
    const setStorage = (get: () => unknown) =>
        Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get });

    const createStorage = (marks: Record<string, string> = {}) => ({
        marks,
        getItem: (name: string) => marks[name] ?? null,
        setItem: (name: string, value: string) => {
            marks[name] = value;
        },
    });

    /** Whether each of the next page loads reports, with what `Math.random` gives for it. */
    const loadPages = (randoms: readonly number[], options: DeliveryOptions): boolean[] =>
        randoms.map((random) => {
            const dice = mock.method(Math, 'random', () => random);
            const { isSampled, stop } = createDelivery(options);

            stop();
            dice.mock.restore();

            return isSampled;
        });

    it('the first page load decides for the next ones, either way', () => {
        for (const [first, isSampled, mark] of [
            [0.05, true, '1'],
            [0.5, false, '0'],
        ] as const) {
            const storage = createStorage();

            setStorage(() => storage);
            assert.deepEqual(
                loadPages([first, 0.01, 0.99], { sampleRate: 0.1, rememberSampling: true }),
                [isSampled, isSampled, isSampled],
            );
            // One mark of one character: nothing about the user or the page.
            assert.deepEqual(storage.marks, { 'webview-lens-sampled-0.1': mark });
        }
    });

    it('is off by default: each page load decides, and the storage is not touched', () => {
        for (const options of [{ sampleRate: 0.1 }, { sampleRate: 0.1, rememberSampling: false }]) {
            assert.deepEqual(loadPages([0.05, 0.5, 0.01], options), [true, false, true]);
        }
        assert.deepEqual(browser.touched, []);
    });

    it('nothing is stored where there is nothing to decide', () => {
        const pages = [0.05, 0.99];

        assert.deepEqual(loadPages(pages, { rememberSampling: true }), [true, true]);
        assert.deepEqual(loadPages(pages, { sampleRate: 0, rememberSampling: true }), [
            false,
            false,
        ]);
        assert.deepEqual(browser.touched, []);
    });

    it('another share decides anew, so a delivery for errors keeps its own', () => {
        const storage = createStorage();

        setStorage(() => storage);
        assert.deepEqual(loadPages([0.3], { sampleRate: 0.1, rememberSampling: true }), [false]);
        assert.deepEqual(loadPages([0.3], { sampleRate: 0.5, rememberSampling: true }), [true]);
        assert.deepEqual(loadPages([0.9], { sampleRate: 0.5, rememberSampling: true }), [true]);
    });

    it('a mark that is not ours is replaced', () => {
        const storage = createStorage({ 'webview-lens-sampled-0.1': 'yes' });

        setStorage(() => storage);
        loadPages([0.5], { sampleRate: 0.1, rememberSampling: true });
        assert.deepEqual(storage.marks, { 'webview-lens-sampled-0.1': '0' });
    });

    it('without a storage, or with a full or a forbidden one, each page load decides', () => {
        const refuse = () => {
            throw new Error('refused');
        };

        for (const get of [
            // A WebView without DOM storage.
            () => null,
            () => undefined,
            refuse,
            () => ({ ...createStorage(), getItem: refuse }),
            () => ({ ...createStorage(), setItem: refuse }),
        ]) {
            setStorage(get);
            assert.deepEqual(
                loadPages([0.05, 0.5, 0.01], { sampleRate: 0.1, rememberSampling: true }),
                [true, false, true],
            );
        }
    });
});

describe('createDelivery elsewhere', () => {
    it('is silent on the server, so it can be created in code shared with SSR', () => {
        const delivery = createDelivery({ sampleRate: 0.99, rememberSampling: true });

        delivery.transport(TIMINGS, '{}');
        delivery.flush();
        assert.equal(delivery.isSampled, false);
        assert.equal(delivery.stats().waiting, 0);
        delivery.stop();
    });

    it('costs a page without it nothing: no other module of the browser part imports it', () => {
        const read = (name: string) =>
            fs.readFileSync(new URL(`../../src/rum/${name}.ts`, import.meta.url), 'utf8');

        for (const name of ['index', 'beacon', 'context', 'envelope', 'scrub']) {
            assert.doesNotMatch(read(name), /^import [^;]*'\.\/(?:delivery|batch)\.ts'/m, name);
        }
    });
});
