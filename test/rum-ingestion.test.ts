// What the RUM handlers turn away (src/rum/guard.ts and the pipeline of src/rum/server.ts): too much, too
// often, from another site, from a stranger, or while the storage is slow. A request that is turned away must
// leave no trace: no callback, and the same event is taken when it comes again as it should.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it, mock } from 'node:test';

import { METRIC_NAMES, PATH_PATTERN, rate, RATINGS, THRESHOLDS } from '../src/shared/thresholds.ts';
import {
    type ClientLogEntry,
    createClientLogHandler,
    createRateLimiter,
    createRumAggregator,
    createTimingsHandler,
    createVitalsHandler,
    type GuardOptions,
    parseVital,
    type RefusedReason,
    type RejectReason,
    type TimingMetric,
    toNodeHandler,
    toPrometheusText,
    type VitalMetric,
    type VitalsHandlerOptions,
} from '../src/rum/server.ts';
import recorded from './fixtures/rum-0.4.2.json' with { type: 'json' };

const SITE = 'https://shop.example.test';
const id = (digit: string) => digit.repeat(32);
const lcp = { name: 'LCP', value: 1200, rating: 'good', path: '/' };
const LCP = JSON.stringify(lcp);

const enveloped = (digit: string, fields: Record<string, unknown> = {}) => ({
    ...lcp,
    schema: 'webview-lens/1',
    eventId: id(digit),
    environment: 'production',
    runtime: 'browser',
    ...fields,
});

const batch = (digit: string, events: unknown[], header: Record<string, unknown> = {}) =>
    JSON.stringify([{ schema: 'webview-lens/batch-1', batchId: id(digit), ...header }, ...events]);

const post = (body: string, headers: Record<string, string> = {}) =>
    new Request('https://api.example.test/api/vitals', { method: 'POST', body, headers });

/** A vitals handler, and all that it did. */
const start = (options: Partial<VitalsHandlerOptions> = {}) => {
    const stored: VitalMetric[] = [];
    const rejected: RejectReason[] = [];
    const refused: RefusedReason[] = [];
    const handler = createVitalsHandler({
        onMetric: (metric) => void stored.push(metric),
        onReject: (reason) => void rejected.push(reason),
        onRefused: (reason) => void refused.push(reason),
        ...options,
    });
    const send = async (body = LCP, headers: Record<string, string> = {}) =>
        (await handler(post(body, headers))).status;

    return { handler, send, stored, rejected, refused };
};

const sender = (name: string) => ({ 'x-sender': name });
const bySender = (request: Request) => request.headers.get('x-sender');
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
});

describe('RUM ingestion: the limits are off by default', () => {
    it('any origin, any rate and a slow callback are taken', async () => {
        const { handler, stored, rejected, refused } = start({
            onMetric: async (metric) => {
                await wait(20);
                stored.push(metric);
            },
        });
        const answers = await Promise.all(
            Array.from({ length: 200 }, () =>
                handler(post(LCP, { origin: 'https://evil.example.test' })),
            ),
        );

        for (const answer of answers) {
            assert.equal(answer.status, 204);
            assert.deepEqual([...answer.headers], []);
        }
        assert.equal(stored.length, 200);
        assert.deepEqual([rejected, refused], [[], []]);
    });

    it('clients of 0.4.2 are taken as before by handlers with every limit on', async () => {
        const stored: unknown[] = [];
        const keep = (event: unknown) => void stored.push(event);
        const guard: GuardOptions = {
            onlyFrom: SITE,
            rateLimit: createRateLimiter({ max: 1000 }),
            authorize: (request) => request.headers.get('cookie') === 'sid=1',
            timeout: 1000,
        };
        const asSent = { scrubLegacy: false };
        const routes: Record<string, (request: Request) => Promise<Response>> = {
            '/api/vitals': createVitalsHandler({
                ...guard,
                ...asSent,
                recalculateRating: false,
                onMetric: keep,
            }),
            '/api/timings': createTimingsHandler({ ...guard, ...asSent, onTiming: keep }),
            '/api/client-log': createClientLogHandler({ ...guard, ...asSent, onLog: keep }),
        };
        const headers = {
            origin: SITE,
            cookie: 'sid=1',
            referer: 'https://a.example.test/user/12345?t=1',
            'user-agent': 'UA/1.0',
        };
        const statuses: (number | undefined)[] = [];

        for (const { endpoint, body } of recorded.sent) {
            statuses.push((await routes[endpoint]?.(post(JSON.stringify(body), headers)))?.status);
        }
        assert.deepEqual(statuses, recorded.statuses);
        assert.deepEqual(stored, recorded.received);
    });
});

describe('RUM ingestion: a limit on requests', () => {
    it('429 with Retry-After over it, and after that time the sender is taken again', async () => {
        mock.timers.enable({ apis: ['Date'], now: 1_798_000_000_123 });

        const { handler, send, stored, refused } = start({
            rateLimit: createRateLimiter({ max: 3, windowMs: 60_000 }),
        });

        for (let i = 0; i < 3; i += 1) assert.equal(await send(), 204);

        const over = await handler(post(LCP));

        assert.equal(over.status, 429);
        assert.equal(
            over.headers.get('retry-after'),
            '20',
            'a third of the window for one request',
        );
        assert.equal(stored.length, 3);
        assert.deepEqual(refused, ['rate-limit']);

        mock.timers.tick(19_000);
        assert.equal(await send(), 429);
        mock.timers.tick(1000);
        assert.equal(await send(), 204);
        assert.equal(await send(), 429, 'one came back, not all');
        mock.timers.tick(60_000);
        for (let i = 0; i < 3; i += 1) assert.equal(await send(), 204);
        assert.equal(await send(), 429);
    });

    it('who waited as told is never refused, whatever the numbers', () => {
        for (const max of [1, 3, 7, 13, 60, 97, 1000]) {
            for (const windowMs of [1000, 60_000, 3_600_000]) {
                mock.timers.enable({ apis: ['Date'], now: 1_798_000_000_123 });

                const limiter = createRateLimiter({ max, windowMs });
                const ask = () => Number(limiter(post('')));

                for (let i = 0; i < max; i += 1) assert.equal(ask(), 0, `${max}/${windowMs}: ${i}`);
                for (let i = 0; i < 50; i += 1) {
                    const seconds = ask();

                    if (seconds === 0) continue;
                    mock.timers.tick(seconds * 1000);
                    assert.equal(ask(), 0, `${max} in ${windowMs} ms, wait ${i}`);
                }
                mock.timers.reset();
            }
        }
    });

    it('never more than twice the limit in any one window', () => {
        mock.timers.enable({ apis: ['Date'], now: 1_798_000_000_000 });

        const limiter = createRateLimiter({ max: 10, windowMs: 10_000 });
        const passed: number[] = [];

        for (let at = 0; at < 60_000; at += 100) {
            if (limiter(post('')) === 0) passed.push(at);
            mock.timers.tick(100);
        }

        const inWindow = passed.map((from) =>
            passed.filter((at) => at >= from && at < from + 10_000),
        );

        assert.ok(Math.max(...inWindow.map(({ length }) => length)) <= 20);
        assert.ok(passed.length <= 10 + 60, `${passed.length} in six windows`);
    });

    it('each sender has its own; those without a key, or with a huge one, share one', async () => {
        const { send } = start({ rateLimit: createRateLimiter({ max: 1, key: bySender }) });

        assert.equal(await send(LCP, sender('a')), 204);
        assert.equal(await send(LCP, sender('b')), 204);
        assert.equal(await send(LCP, sender('a')), 429);
        assert.equal(await send(LCP), 204);
        assert.equal(await send(LCP), 429);
        assert.equal(await send(LCP, sender('x'.repeat(1001))), 429);
        assert.equal(await send(LCP, sender('x'.repeat(1000))), 204);
    });

    it('one limiter given to several handlers is one limit', async () => {
        const rateLimit = createRateLimiter({ max: 2 });
        const vitals = start({ rateLimit });
        const timings = createTimingsHandler({ rateLimit, onTiming: () => undefined });
        const timing = JSON.stringify({ name: 'a', duration: 1, path: '/' });

        assert.equal(await vitals.send(), 204);
        assert.equal((await timings(post(timing))).status, 204);
        assert.equal(await vitals.send(), 429);
    });

    it('broken bodies count too, a batch counts as one, GET and a preflight do not', async () => {
        const { handler, send, stored } = start({
            batch: true,
            allowOrigin: SITE,
            rateLimit: createRateLimiter({ max: 3 }),
        });

        for (const method of ['GET', 'GET', 'GET', 'GET']) {
            const asked = await handler(new Request('https://api.example.test/', { method }));

            assert.equal(asked.status, 405);
        }
        for (let i = 0; i < 4; i += 1) {
            const asked = await handler(
                new Request('https://api.example.test/', {
                    method: 'OPTIONS',
                    headers: { origin: SITE },
                }),
            );

            assert.equal(asked.status, 204);
        }
        assert.equal(await send('{'), 400);
        assert.equal(await send(batch('b', [enveloped('1'), enveloped('2')])), 204);
        assert.equal(await send(), 204);
        assert.equal(await send(), 429);
        assert.equal(stored.length, 3);
    });

    it('remembers a bounded number of senders and forgets the one not seen for the longest', () => {
        const limiter = createRateLimiter({ max: 1, key: bySender, maxKeys: 2 });
        const ask = (name: string) => limiter(post('', sender(name)));

        assert.equal(ask('a'), 0);
        assert.equal(ask('b'), 0);
        assert.notEqual(ask('a'), 0, 'seen again: now `b` is the oldest');
        assert.equal(ask('c'), 0);
        assert.notEqual(ask('a'), 0);
        assert.equal(ask('b'), 0, 'forgotten');
    });

    it('a clock that was set back does not lock anyone out for longer than a window', () => {
        mock.timers.enable({ apis: ['Date'], now: 1_798_000_000_000 });

        const limiter = createRateLimiter({ max: 2, windowMs: 1000 });

        limiter(post(''));
        limiter(post(''));
        mock.timers.setTime(1_797_000_000_000);
        assert.ok(Number(limiter(post(''))) <= 1);
        mock.timers.tick(1000);
        assert.equal(limiter(post('')), 0);
    });

    it('a limiter of the app, over a shared storage: a promise of seconds', async () => {
        let seconds = 0;
        const { handler, send } = start({ rateLimit: async () => seconds });

        assert.equal(await send(), 204);
        seconds = 1.2;

        const over = await handler(post(LCP));

        assert.equal(over.status, 429);
        assert.equal(over.headers.get('retry-after'), '2');
        seconds = Infinity;

        const never = await handler(post(LCP));

        assert.equal(never.status, 429);
        assert.equal(never.headers.get('retry-after'), null);
    });

    it('a page of another origin may read Retry-After', async () => {
        const { handler } = start({ allowOrigin: SITE, rateLimit: () => 5 });
        const { headers } = await handler(post(LCP, { origin: SITE }));

        assert.equal(headers.get('access-control-allow-origin'), SITE);
        assert.equal(headers.get('access-control-expose-headers'), 'retry-after');
    });

    it('a limit that cannot be one is an error at the start, not a server without a limit', () => {
        for (const options of [
            { max: 0 },
            { max: NaN },
            { max: Infinity },
            { max: 5, windowMs: 0 },
            { max: 5, windowMs: NaN },
        ]) {
            assert.throws(() => createRateLimiter(options), /`max` must be at least 1/);
        }
    });
});

describe('RUM ingestion: all three handlers', () => {
    const cases: [string, GuardOptions, number][] = [
        ['origin', { onlyFrom: SITE }, 403],
        ['rate-limit', { rateLimit: () => 1 }, 429],
        ['unauthorized', { authorize: () => false }, 403],
        ['timeout', { timeout: 10 }, 503],
    ];

    for (const [reason, options, status] of cases) {
        it(`${reason}: ${status} from vitals, timings and the client log`, async () => {
            const refused: string[] = [];
            const guard: GuardOptions = { ...options, onRefused: (why) => void refused.push(why) };
            const hang = () => new Promise<void>(() => undefined);
            const timing = JSON.stringify({ name: 'a', duration: 1, path: '/' });
            const answers = [
                await createVitalsHandler({ ...guard, onMetric: hang })(post(LCP)),
                await createTimingsHandler({ ...guard, onTiming: hang })(post(timing)),
                await createClientLogHandler({ ...guard, onLog: hang })(post('{}')),
            ];

            assert.deepEqual(
                answers.map((answer) => answer.status),
                [status, status, status],
            );
            assert.deepEqual(refused, [reason, reason, reason]);
        });
    }
});

describe('RUM ingestion: whose pages are listened to', () => {
    it('`onlyFrom`: 403 for another site, `null` and no origin at all', async () => {
        const { send, stored, refused } = start({
            onlyFrom: [SITE, 'https://m.example.test'],
        });

        assert.equal(await send(LCP, { origin: SITE }), 204);
        assert.equal(await send(LCP, { origin: 'https://m.example.test' }), 204);
        for (const origin of [
            'https://evil.example.test',
            `${SITE}.evil.example.test`,
            'http://shop.example.test',
            'null',
        ]) {
            assert.equal(await send(LCP, { origin }), 403, origin);
        }
        assert.equal(await send(), 403);
        assert.equal(stored.length, 2);
        assert.deepEqual(new Set(refused), new Set(['origin']));
    });

    it('is not CORS: each of the two works without the other', async () => {
        const readable = start({ allowOrigin: SITE });
        const taken = start({ onlyFrom: SITE });
        const other = 'https://evil.example.test';

        // `allowOrigin` says who may read the answer, and keeps nobody from posting.
        assert.equal(await readable.send(LCP, { origin: other }), 204);

        const answer = await taken.handler(post(LCP, { origin: SITE }));

        assert.equal(answer.status, 204);
        assert.equal(answer.headers.get('access-control-allow-origin'), null);

        const both = start({ allowOrigin: '*', onlyFrom: SITE });
        const refusal = await both.handler(post(LCP, { origin: other }));

        assert.equal(refusal.status, 403);
        assert.equal(refusal.headers.get('access-control-allow-origin'), other);
    });

    it('a predicate and `*`; an empty string or list lets nobody in', async () => {
        const origin = 'https://a.preview.example.test';
        const cases: [NonNullable<GuardOptions['onlyFrom']>, number][] = [
            [(given) => given.endsWith('.preview.example.test'), 204],
            ['*', 204],
            ['', 403],
            [[], 403],
        ];

        for (const [onlyFrom, status] of cases) {
            assert.equal(await start({ onlyFrom }).send(LCP, { origin }), status);
        }
        assert.equal(await start({ onlyFrom: '*' }).send(), 403, 'it must still name one');
    });

    it('another site does not use up the limit of the real pages', async () => {
        const { send } = start({ onlyFrom: SITE, rateLimit: createRateLimiter({ max: 1 }) });

        for (let i = 0; i < 5; i += 1) {
            assert.equal(await send(LCP, { origin: 'https://evil.example.test' }), 403);
        }
        assert.equal(await send(LCP, { origin: SITE }), 204);
    });
});

describe('RUM ingestion: the check of the app', () => {
    it('`authorize`: anything but true is 403, a promise too', async () => {
        const { send, stored, refused } = start({
            authorize: async (request) => request.headers.get('cookie') === 'sid=1',
        });

        assert.equal(await send(), 403);
        assert.equal(await send(LCP, { cookie: 'sid=1' }), 204);
        assert.equal(stored.length, 1);
        assert.deepEqual(refused, ['unauthorized']);

        // From JavaScript: a session that was not found.
        const found: unknown = undefined;
        const careless = start({ authorize: () => found as boolean });

        assert.equal(await careless.send(), 403);
    });

    it('a flood does not reach it, and a broken body is not read before it', async () => {
        const asked: string[] = [];
        const { send, rejected } = start({
            rateLimit: createRateLimiter({ max: 2 }),
            authorize: () => {
                asked.push('?');

                return false;
            },
        });

        for (let i = 0; i < 10; i += 1) await send('{');
        assert.equal(asked.length, 2);
        assert.deepEqual(rejected, []);
    });

    it('one that throws stores nothing, and the error is seen as that of a callback is', async () => {
        const { handler, stored } = start({
            authorize: () => {
                throw new Error('the session store is down');
            },
        });

        await assert.rejects(handler(post(LCP)), /session store/);
        assert.deepEqual(stored, []);
    });
});

describe('RUM ingestion: a slow storage', () => {
    it('503 after `timeout`, and a late failure takes nothing down', async () => {
        const { send, refused } = start({
            timeout: 20,
            onMetric: async () => {
                await wait(60);
                throw new Error('too late');
            },
        });

        assert.equal(await send(), 503);
        assert.deepEqual(refused, ['timeout']);
        // An unhandled rejection would fail this file.
        await wait(80);
    });

    it('a quick callback is not touched, and one that throws is still an error', async () => {
        const quick = start({ timeout: 1000 });

        assert.equal(await quick.send(), 204);
        for (const timeout of [Infinity, 2 ** 40]) {
            const patient = start({ timeout, onMetric: () => wait(20) });

            assert.equal(
                await patient.send(),
                204,
                'a timer cannot wait so long: it must not be 0',
            );
        }

        const failing = start({
            timeout: 1000,
            onMetric: () => {
                throw new Error('storage down');
            },
        });

        await assert.rejects(failing.send(), /storage down/);
    });

    it('its waits share one time: quick ones pass together, two slow halves do not', async () => {
        const options = (ms: number) => ({
            timeout: 400,
            rateLimit: async () => {
                await wait(ms);

                return 0;
            },
            authorize: async () => {
                await wait(ms);

                return true;
            },
            onMetric: () => wait(ms),
        });

        assert.equal(await start(options(5)).send(), 204);

        const slow = start(options(250));

        assert.equal(await slow.send(), 503);
        assert.deepEqual(slow.refused, ['timeout']);
    });

    it('`authorize` and `rateLimit` that hang are held to it as well', async () => {
        const never = new Promise<never>(() => undefined);

        for (const options of [{ authorize: () => never }, { rateLimit: () => never }]) {
            const { send, stored, refused } = start({ ...options, timeout: 20 });

            assert.equal(await send(), 503);
            assert.deepEqual([stored, refused], [[], ['timeout']]);
        }
    });

    it('`onDropped` that hangs is held to it, and the events are not stored twice', async () => {
        const { send, stored } = start({
            batch: true,
            timeout: 20,
            onDropped: () => new Promise(() => undefined),
        });
        const body = batch('b', [enveloped('1')], { dropped: { overflow: 1 } });

        assert.equal(await send(body), 503);
        assert.equal(await send(body), 503);
        assert.equal(stored.length, 1);
    });

    it('a batch has one time for all its events, and starts none after it', async () => {
        const started: string[] = [];
        const { send } = start({
            batch: { maxEvents: 50 },
            timeout: 100,
            onMetric: async ({ path }) => {
                started.push(path);
                await wait(40);
            },
        });
        const events = Array.from({ length: 20 }, (_, index) => ({ ...lcp, path: `/p${index}` }));

        assert.equal(await send(batch('b', events)), 503);

        const count = started.length;

        assert.ok(count >= 1 && count <= 4, `${count} started in 100 ms`);
        await wait(100);
        assert.equal(started.length, count);
    });

    it('sent again, a batch goes on where it was, and what came late is not stored twice', async () => {
        const stored: string[] = [];
        let delay = 60;
        const { send } = start({
            batch: true,
            timeout: 30,
            onMetric: async ({ path }) => {
                await wait(delay);
                stored.push(path);
            },
        });
        const body = batch('b', [enveloped('1', { path: '/a' }), enveloped('2', { path: '/b' })]);

        assert.equal(await send(body), 503);
        delay = 0;
        // The first event is still on its way to the storage; it is waited for, not stored again.
        await wait(40);
        assert.equal(await send(body), 204);
        assert.deepEqual(stored, ['/a', '/b']);
    });
});

describe('RUM ingestion: the rating', () => {
    it('is that of the value, at and around each threshold, in a batch too', async () => {
        const { send, stored } = start({ batch: true });
        const values = METRIC_NAMES.flatMap((name) => {
            const [good, poor] = THRESHOLDS[name];

            return [0, good, good * 1.001, poor, poor * 1.001].map((value) => ({ name, value }));
        });
        const events = values.flatMap((event) =>
            RATINGS.map((rating) => ({ ...event, rating, path: '/' })),
        );

        for (const event of events) assert.equal(await send(JSON.stringify(event)), 204);
        assert.equal(await send(batch('b', events.slice(0, 50))), 204);
        assert.equal(stored.length, events.length + 50);
        for (const { name, value, rating } of stored) assert.equal(rating, rate(name, value));
        assert.deepEqual(
            stored.slice(0, 15).map(({ rating }) => rating),
            [
                ...Array<string>(6).fill('good'),
                ...Array<string>(6).fill('needs-improvement'),
                ...Array<string>(3).fill('poor'),
            ],
        );
    });

    it('a body without a known rating is still broken', () => {
        const { rating: _rating, ...rest } = lcp;

        for (const body of [rest, { ...rest, rating: 'great' }]) {
            assert.equal(parseVital(body), null);
        }
    });

    it('`recalculateRating: false` keeps the rating of the page', async () => {
        const slow = { ...lcp, value: 9000, rating: 'good' };
        const { send, stored } = start({ recalculateRating: false });

        assert.equal(await send(JSON.stringify(slow)), 204);
        assert.equal(stored[0]?.rating, 'good');
        assert.equal(parseVital(slow, { recalculateRating: false })?.rating, 'good');
        assert.equal(parseVital(slow)?.rating, 'poor');
    });
});

describe('RUM ingestion: what was turned away leaves no trace', () => {
    const event = enveloped('1');
    const good = { origin: SITE, cookie: 'sid=1' };
    const cases: Record<
        string,
        { body: string; headers?: Record<string, string>; status: number }
    > = {
        'not JSON': { body: '{', status: 400 },
        'a wrong value': { body: JSON.stringify({ ...event, value: -1 }), status: 400 },
        'a batch with a broken header': { body: JSON.stringify([{}, event]), status: 400 },
        'too big': { body: JSON.stringify({ ...event, pad: 'x'.repeat(3000) }), status: 413 },
        'too many events': { body: batch('b', [event, event, event, event]), status: 413 },
        'another site': {
            body: JSON.stringify(event),
            headers: { ...good, origin: 'https://evil.example.test' },
            status: 403,
        },
        'a stranger': { body: JSON.stringify(event), headers: { origin: SITE }, status: 403 },
        'too often': {
            body: batch('b', [event], { dropped: { overflow: 5 } }),
            headers: { ...good, ...sender('busy') },
            status: 429,
        },
    };

    for (const [what, { body, headers = good, status }] of Object.entries(cases)) {
        it(`${what}: ${status}, no callback, and the event is taken when it comes as it should`, async () => {
            const lost: unknown[] = [];
            const { send, stored } = start({
                batch: { maxEvents: 3 },
                onlyFrom: SITE,
                rateLimit: (request) => (bySender(request) === 'busy' ? 1 : 0),
                authorize: (request) => request.headers.get('cookie') === 'sid=1',
                timeout: 1000,
                onDropped: (dropped) => void lost.push(dropped),
            });

            assert.equal(await send(body, headers), status);
            assert.deepEqual([stored, lost], [[], []]);
            assert.equal(await send(JSON.stringify(event), good), 204);
            assert.equal(stored.length, 1);
        });
    }
});

/** A small generator with a seed, so that a failure can be run again. */
const createRandom = (seed: number) => {
    let state = seed;

    return () => {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

        return state / 2_147_483_648;
    };
};

describe('RUM ingestion: fuzz', () => {
    const nested = '['.repeat(20_000) + ']'.repeat(20_000);
    const ODD: readonly unknown[] = [
        null,
        true,
        -1,
        -0,
        1e308,
        '',
        '\0',
        '\u{d800}',
        '__proto__',
        'constructor',
        '/%00/../x?y#z',
        'a"} 1\nfake_metric 1',
        'x'.repeat(5000),
        [],
        [[[]]],
        {},
        { toString: 1 },
        { length: -1 },
    ];

    const ODD_KEYS = ['', '\0', '__proto__', 'constructor', 'schema', 'x'.repeat(50)];

    const createFuzzer = (random: () => number) => {
        const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
        const mutate = (value: unknown, depth = 0): unknown => {
            if (random() < 0.12) return pick(ODD);
            if (typeof value !== 'object' || value === null || depth > 4) return value;
            if (Array.isArray(value)) return value.map((item) => mutate(item, depth + 1));

            const entries = Object.entries(value)
                .filter(() => random() > 0.04)
                .map(([key, item]) => [
                    random() < 0.03 ? pick(ODD_KEYS) : key,
                    mutate(item, depth + 1),
                ]);

            return Object.fromEntries(entries);
        };
        /** Characters lost, doubled or changed, and the end cut off. */
        const damage = (text: string): string => {
            const at = Math.floor(random() * text.length);
            const char = String.fromCharCode(Math.floor(random() * 0x250));

            return pick([
                text.slice(0, at),
                text.slice(0, at) + text.slice(at + 1),
                text.slice(0, at) + char + text.slice(at),
                text.slice(0, at) + char + text.slice(at + 1),
                text + text,
                text.slice(0, at) + nested + text.slice(at),
            ]);
        };

        return { pick, mutate, damage };
    };

    const checkPage = ({ path, context }: VitalMetric | TimingMetric) => {
        assert.ok(PATH_PATTERN.test(path) && path.length <= 200, path);
        for (const [key, value] of Object.entries(context ?? {})) {
            assert.match(key, /^[\w.-]{1,40}$/);
            assert.ok(typeof value === 'string' && value.length <= 120);
        }
    };

    for (const seed of [1, 2, 3, 4]) {
        it(`2000 broken and odd bodies, seed ${seed}: 204, 400 or 413, and only checked fields come through`, async () => {
            const { pick, mutate, damage } = createFuzzer(createRandom(seed));
            const rum = createRumAggregator({ maxSeries: 50 });
            const calls = { count: 0 };
            const options = { batch: { maxBytes: 64 * 1024 }, scrubLegacy: seed % 2 === 0 };
            const routes: Record<string, (request: Request) => Promise<Response>> = {
                '/api/vitals': createVitalsHandler({
                    ...options,
                    recalculateRating: true,
                    onMetric: (metric) => {
                        calls.count += 1;
                        checkPage(metric);
                        assert.ok(METRIC_NAMES.includes(metric.name));
                        assert.ok(Number.isFinite(metric.value) && metric.value >= 0);
                        assert.equal(metric.rating, rate(metric.name, metric.value));
                        rum.recordVital(metric);
                    },
                }),
                '/api/timings': createTimingsHandler({
                    ...options,
                    onTiming: (timing) => {
                        calls.count += 1;
                        checkPage(timing);
                        assert.match(timing.name, /^[\w.-]{1,64}$/);
                        assert.ok(Number.isFinite(timing.duration) && timing.duration >= 0);
                        rum.recordTiming(timing);
                    },
                }),
                '/api/client-log': createClientLogHandler({
                    ...options,
                    onLog: (entry: ClientLogEntry) => {
                        calls.count += 1;
                        assert.ok(entry.message.length <= 1001);
                        assert.ok(Object.keys(entry.fields).length <= 20);
                        rum.recordError(entry);
                    },
                }),
            };
            const seen: Record<number, number> = {};

            for (let index = 0; index < 2000; index += 1) {
                const { endpoint, body } = pick(recorded.sent);
                const isEnveloped = index % 3 === 0;
                const event = isEnveloped
                    ? { ...body, ...enveloped('0', body), eventId: String(index).padStart(32, '0') }
                    : body;
                const isBatch = index % 4 === 0;
                const whole = isBatch
                    ? [
                          {
                              schema: 'webview-lens/batch-1',
                              batchId: String(index).padStart(32, 'a'),
                          },
                          mutate(event),
                          event,
                          mutate(event),
                      ]
                    : event;
                const text = JSON.stringify(index % 2 === 0 ? mutate(whole) : whole) ?? '';
                const sent = index % 5 === 0 ? damage(text) : text;
                const before = calls.count;
                const answer = await routes[endpoint]?.(post(sent));
                const status = answer?.status ?? 0;
                const taken = calls.count - before;

                seen[status] = (seen[status] ?? 0) + 1;
                assert.ok([204, 400, 413].includes(status), `${status}: ${sent.slice(0, 300)}`);
                if (status !== 204) assert.equal(taken, 0, sent.slice(0, 300));
                if (status === 204 && !sent.startsWith('[')) assert.equal(taken, 1);
            }

            for (const status of [204, 400, 413]) assert.ok((seen[status] ?? 0) > 20, `${status}`);
            for (const line of toPrometheusText(rum.snapshot()).trimEnd().split('\n')) {
                assert.match(
                    line,
                    /^(?:# (?:HELP|TYPE) webview_lens_|webview_lens_\w+\{.*\} [\d.e+-]+$)/,
                );
            }
            assert.equal(Object.keys(Object.prototype).length, 0);
        });
    }

    it('lists in lists by the thousand: that event is refused, the others of the batch are taken', async () => {
        const { send, stored, rejected } = start({ batch: true });
        const header = JSON.stringify({ schema: 'webview-lens/batch-1', batchId: id('b') });

        assert.equal(await send(`[${header},${nested},${LCP}]`), 204);
        assert.equal(stored.length, 1);
        assert.deepEqual(rejected, ['too-large']);
    });
});

describe('RUM ingestion: load, over a real node:http server', () => {
    const serve = async (handler: ReturnType<typeof toNodeHandler>) => {
        const server = http.createServer((req, res) => void handler(req, res));

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

        const { port } = server.address() as AddressInfo;
        const agent = new http.Agent({ keepAlive: true, maxSockets: 50 });
        const send = (body: string, headers: Record<string, string> = {}) =>
            new Promise<{ status: number; retryAfter: string | undefined }>((resolve, reject) => {
                const request = http.request(
                    { port, host: '127.0.0.1', method: 'POST', path: '/', agent, headers },
                    (response) => {
                        response.resume();
                        response.on('end', () =>
                            resolve({
                                status: response.statusCode ?? 0,
                                retryAfter: response.headers['retry-after'],
                            }),
                        );
                    },
                );

                request.on('error', reject);
                request.end(body);
            });

        return {
            send,
            close: () => {
                agent.destroy();
                server.closeAllConnections();

                return new Promise((resolve) => server.close(resolve));
            },
        };
    };

    it('3000 requests of 10 senders: each gets its share, the rest 429, and nothing else is stored', async () => {
        const stored: VitalMetric[] = [];
        const { send, close } = await serve(
            toNodeHandler(
                createVitalsHandler({
                    // An hour, so that nothing comes back while the test runs on a slow computer.
                    rateLimit: createRateLimiter({ max: 20, windowMs: 3_600_000, key: bySender }),
                    onMetric: (metric) => void stored.push(metric),
                }),
            ),
        );

        try {
            const answers = await Promise.all(
                Array.from({ length: 3000 }, (_, index) => send(LCP, sender(`s${index % 10}`))),
            );
            const over = answers.filter(({ status }) => status === 429);

            assert.equal(answers.filter(({ status }) => status === 204).length, 200);
            assert.equal(over.length, 2800);
            assert.ok(over.every(({ retryAfter }) => Number(retryAfter) > 0));
            assert.equal(stored.length, 200);
        } finally {
            await close();
        }
    });

    it('a storage that hangs: 200 requests at once all get their 503', async () => {
        const { send, close } = await serve(
            toNodeHandler(
                createVitalsHandler({
                    timeout: 50,
                    onMetric: () => new Promise(() => undefined),
                }),
            ),
        );

        try {
            const answers = await Promise.all(Array.from({ length: 200 }, () => send(LCP)));

            assert.ok(answers.every(({ status }) => status === 503));
        } finally {
            await close();
        }
    });

    it('`addressHeader`: the address of the connection, not what the client wrote', async () => {
        const seen: (string | null)[] = [];
        const handler = createVitalsHandler({
            onMetric: (_metric, request) => void seen.push(request.headers.get('x-address')),
        });
        const known = await serve(toNodeHandler(handler, { addressHeader: 'x-address' }));
        const plain = await serve(toNodeHandler(handler));

        try {
            await known.send(LCP, { 'x-address': '10.0.0.1' });
            await plain.send(LCP, { 'x-address': '10.0.0.1' });
            assert.deepEqual(seen, ['127.0.0.1', '10.0.0.1']);
        } finally {
            await known.close();
            await plain.close();
        }
    });
});
