// The envelope of RUM events (src/rum/envelope.ts): what a page sends with it, what the server keeps, and
// that clients and servers of 0.4.2 go on working. The fixture was recorded with the code of the tag
// v0.4.2: its reporters, then its handlers and aggregator. Every secret here is synthetic.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
    captureGlobalErrors,
    createErrorReporter,
    createTimingReporter,
    createVitalsReporter,
    type EnvelopeOptions,
    type RumEnvironment,
} from '../../src/rum/index.ts';
import { missingMetrics } from '../../src/rum/context.ts';
import {
    type ClientLogEntry,
    createClientLogHandler,
    createRumAggregator,
    createTimingsHandler,
    createVitalsHandler,
    parseTiming,
    parseVital,
    type RejectReason,
    type RumAggregatorOptions,
    type TimingMetric,
    toPrometheusText,
    type VitalMetric,
    type VitalParseOptions,
} from '../../src/rum/server.ts';
import recorded from '../fixtures/rum-0.4.2.json' with { type: 'json' };

interface Sent {
    endpoint: string;
    body: Record<string, unknown>;
}

const spy = () => {
    const sent: Sent[] = [];

    return {
        sent,
        transport: (endpoint: string, body: string) =>
            void sent.push({ endpoint, body: JSON.parse(body) as Record<string, unknown> }),
    };
};

type ServerOptions = VitalParseOptions & Pick<RumAggregatorOptions, 'totals'>;

/** What the guide tells to set for a server that stores and shows what 0.4.2 did. */
const AS_IN_0_4_2: ServerOptions = { scrubLegacy: false, recalculateRating: false, totals: false };

/** A server with an aggregator, as in examples/rum/server.ts, that also keeps what its callbacks got. */
const createServer = ({ totals, recalculateRating, ...options }: ServerOptions = {}) => {
    const stored: (VitalMetric | TimingMetric | ClientLogEntry)[] = [];
    const rejected: RejectReason[] = [];
    const rum = createRumAggregator(totals === undefined ? {} : { totals });
    const onReject = (reason: RejectReason) => void rejected.push(reason);
    const routes: Record<string, (request: Request) => Promise<Response>> = {
        '/api/vitals': createVitalsHandler({
            ...options,
            ...(recalculateRating === undefined ? {} : { recalculateRating }),
            onReject,
            onMetric: (metric) => {
                stored.push(metric);
                rum.recordVital(metric);
            },
        }),
        '/api/timings': createTimingsHandler({
            ...options,
            onReject,
            onTiming: (timing) => {
                stored.push(timing);
                rum.recordTiming(timing);
            },
        }),
        '/api/client-log': createClientLogHandler({
            ...options,
            onReject,
            onLog: (entry) => {
                stored.push(entry);
                rum.recordError(entry);
            },
        }),
    };
    const post = async (
        sent: readonly { endpoint: string; body: unknown }[],
        headers: Record<string, string> = {},
    ): Promise<number[]> => {
        const statuses: number[] = [];

        for (const { endpoint, body } of sent) {
            const response = await routes[endpoint]?.(
                new Request(`https://a.example.test${endpoint}`, {
                    method: 'POST',
                    body: JSON.stringify(body),
                    headers,
                }),
            );

            statuses.push(response?.status ?? 404);
        }

        return statuses;
    };

    return { post, stored, rejected, snapshot: rum.snapshot };
};

const envelope: EnvelopeOptions = { environment: 'production', release: '1.4.0' };

const VITAL = {
    schema: 'webview-lens/1',
    eventId: '0123456789abcdef0123456789abcdef',
    environment: 'production',
    runtime: 'ios-wkwebview',
    name: 'LCP',
    value: 1200,
    rating: 'good',
    path: '/event/:id',
};

const realObserver = globalThis.PerformanceObserver;

/** A page in a browser that knows these entry types. */
const setEntryTypes = (supportedEntryTypes: string[] | undefined): void => {
    Object.assign(globalThis, {
        PerformanceObserver: supportedEntryTypes ? { supportedEntryTypes } : undefined,
    });
};

afterEach(() => {
    Object.assign(globalThis, { PerformanceObserver: realObserver });
});

/** The calls the fixture was recorded with. */
const reportAsRecorded = (options: { envelope?: EnvelopeOptions } = {}): Sent[] => {
    const { sent, transport } = spy();
    const page = {
        transport,
        path: () => '/user/12345/a b?x=1',
        context: () => ({
            env: 'android-webview',
            release: '1.0',
            userId: 7,
            plan: 'a@b.example.test',
        }),
        ...options,
    };
    const vital = createVitalsReporter(page);
    const timing = createTimingReporter(page);
    const error = createErrorReporter(page);

    vital({ name: 'LCP', value: 1234.5, rating: 'good', navigationType: 'navigate' });
    vital({ name: 'CLS', value: 0 });
    vital({ name: 'TTFB', value: 900, navigationType: 'my own type' });
    timing('bridge.init', 42.5);
    timing('pay_996700123456', 1);
    error({
        source: 'window.error',
        message: 'token=SYNTH https://a.example.test/p?q=1',
        stack: 'Error\n    at f (https://a.example.test/a.js?v=1:1:2)',
        file: 'https://a.example.test/a.js?v=1',
        line: 1,
        column: 2,
    });
    error({
        message: 'own fields',
        schema: 'my/1',
        release: 'mine',
        environment: 'mine',
        eventId: 5,
        runtime: 'mine',
        unsupported: ['LCP'],
        nested: { name: 'Anna' },
    });

    return sent;
};

const HEADERS = { referer: 'https://a.example.test/user/12345?t=1', 'user-agent': 'UA/1.0' };

describe('RUM envelope: 0.4.2 on either side', () => {
    it('a reporter without an envelope sends what 0.4.2 sent', () => {
        assert.deepEqual(reportAsRecorded(), recorded.sent);
    });

    it('bodies of a 0.4.2 client, the defaults switched off: the same answers, callbacks, snapshot and /metrics', async () => {
        const server = createServer(AS_IN_0_4_2);

        assert.deepEqual(await server.post(recorded.sent, HEADERS), recorded.statuses);
        assert.deepEqual(server.stored, recorded.received);
        assert.deepEqual(server.snapshot(), recorded.snapshot);
        assert.equal(toPrometheusText(server.snapshot()), recorded.metrics.join('\n'));
    });

    it('bodies of a 0.4.2 client by default: cleaned, rated here and with sums', async () => {
        const server = createServer();
        const wrong = {
            endpoint: '/api/vitals',
            body: { name: 'LCP', value: 9000, rating: 'good', path: '/' },
        };
        const statuses = await server.post([...recorded.sent, wrong], HEADERS);
        const page = { path: '/user/:id/a_b', context: { env: 'android-webview', release: '1.0' } };
        const headers = { userAgent: 'UA/1.0', referer: 'https://a.example.test/user/:id' };
        // An e-mail in a tag is cut, a tag that names the user is dropped.
        const context = { ...page.context, plan: '[redacted]' };

        // The name of the fifth has a phone number in it.
        assert.deepEqual(statuses, [204, 204, 204, 204, 400, 204, 204, 204]);
        assert.deepEqual(server.stored, [
            {
                ...page,
                context,
                name: 'LCP',
                value: 1234.5,
                rating: 'good',
                navigationType: 'navigate',
            },
            { ...page, context, name: 'CLS', value: 0, rating: 'good' },
            { ...page, context, name: 'TTFB', value: 900, rating: 'needs-improvement' },
            { ...page, context, name: 'bridge.init', duration: 42.5 },
            {
                ...headers,
                message: 'token=[redacted] https://a.example.test/p',
                fields: {
                    ...page,
                    context,
                    source: 'window.error',
                    stack: 'Error\n    at f (https://a.example.test/a.js:1:2)',
                    file: 'https://a.example.test/a.js',
                    line: 1,
                    column: 2,
                },
            },
            // Fields of its own are not in the schema.
            { ...headers, message: 'own fields', fields: { ...page, context } },
            { name: 'LCP', value: 9000, rating: 'poor', path: '/' },
        ]);

        const { vitals, overflow } = server.snapshot();

        assert.deepEqual(
            vitals.map(({ name, sum, good }) => [name, sum, good]),
            [
                ['LCP', 1234.5, 1],
                ['CLS', 0, 1],
                ['TTFB', 900, 0],
                ['LCP', 9000, 0],
            ],
        );
        assert.deepEqual(overflow, {
            vitals: 0,
            timings: 0,
            errors: 0,
            unsupported: 0,
            dropped: 0,
        });
    });

    it('bodies with an envelope pass the checks of 0.4.2: its fields are all there, within its limits', () => {
        const longest: EnvelopeOptions = {
            environment: 'development',
            collect: ['development'],
            release: 'r'.repeat(200),
            fidelity: 'simulated',
        };

        setEntryTypes([]);
        for (const { endpoint, body } of reportAsRecorded({ envelope: longest })) {
            // What `parseVital`, `parseTiming` and the log handler of 0.4.2 look at.
            assert.match(String(body.path), /^\/[\w\-./[\]:]{0,199}$/);
            assert.ok(Object.keys(body).length <= 20);
            assert.ok(JSON.stringify(body).length <= 2 * 1024);
            for (const tag of Object.values(body.context as object)) {
                assert.ok(typeof tag === 'string' && tag.length <= 120);
            }
            if (endpoint === '/api/vitals') {
                assert.match(String(body.rating), /^(good|needs-improvement|poor)$/);
                assert.equal(typeof body.value, 'number');
            }
            if (endpoint === '/api/timings') assert.equal(typeof body.duration, 'number');
        }
    });

    it('an application that reads only the old fields gets them from an event with an envelope', async () => {
        const server = createServer();

        await server.post([{ endpoint: '/api/vitals', body: { ...VITAL, context: { env: 'x' } } }]);

        const [{ name, value, rating, path, context }] = server.stored as [VitalMetric];

        assert.deepEqual(
            { name, value, rating, path, context },
            {
                name: 'LCP',
                value: 1200,
                rating: 'good',
                path: '/event/:id',
                context: { env: 'x' },
            },
        );
    });

    it("an error report's own `schema`, `release` or `unsupported` is not taken for an envelope", async () => {
        const server = createServer({ scrubLegacy: false });
        const own = {
            message: 'm',
            schema: 'shop/2',
            release: 'x',
            eventId: 'y',
            extra: 'kept?a=1',
        };

        assert.deepEqual(await server.post([{ endpoint: '/api/client-log', body: own }]), [204]);
        const { message, ...fields } = own;

        assert.deepEqual(server.stored, [{ message, fields, userAgent: null, referer: null }]);
    });

    it('an error of other code than ours that names no page gets none', async () => {
        const server = createServer();
        const body = { message: 'm', line: 7, path: 5, context: 'none', extra: 'x' };

        assert.deepEqual(await server.post([{ endpoint: '/api/client-log', body }]), [204]);
        assert.deepEqual(server.stored, [
            { message: 'm', fields: { line: 7 }, userAgent: null, referer: null },
        ]);
        assert.deepEqual(server.snapshot().errors, [{ path: '/', env: 'unknown', count: 1 }]);
    });
});

describe('RUM envelope: what an event says about itself', () => {
    it('schema, a new id for each event, environment, runtime and release', () => {
        const { sent, transport } = spy();
        const report = createTimingReporter({ transport, envelope, path: () => '/' });

        report('bridge.init', 5);
        report('bridge.init', 5);

        const [first, second] = sent.map(({ body }) => body);
        const { eventId, ...rest } = first ?? {};

        assert.deepEqual(rest, {
            name: 'bridge.init',
            duration: 5,
            path: '/',
            schema: 'webview-lens/1',
            environment: 'production',
            runtime: 'browser',
            release: '1.4.0',
        });
        assert.match(String(eventId), /^[0-9a-f]{32}$/);
        assert.notEqual(eventId, second?.eventId);
    });

    it('runtime and fidelity as given; a release keeps to the characters of a version', () => {
        const { sent, transport } = spy();

        createTimingReporter({
            transport,
            envelope: {
                environment: 'lab',
                release: 'shop@2.0 beta',
                runtime: 'ios-wkwebview',
                fidelity: 'simulated',
            },
        })('t', 1);

        const { release, runtime, fidelity, environment } = sent[0]?.body ?? {};

        assert.deepEqual(
            { release, runtime, fidelity, environment },
            {
                release: 'shop_2.0_beta',
                runtime: 'ios-wkwebview',
                fidelity: 'simulated',
                environment: 'lab',
            },
        );
    });

    it('a stand and a developer send nothing unless asked; an unknown environment sends nothing', () => {
        const count = (options: EnvelopeOptions) => reportAsRecorded({ envelope: options }).length;

        for (const environment of ['preview', 'development'] as const) {
            assert.equal(count({ environment }), 0);
            assert.ok(count({ environment, collect: [environment] }) > 0);
        }
        for (const environment of ['production', 'lab', 'synthetic'] as const) {
            assert.ok(count({ environment }) > 0);
        }
        // From JavaScript, where a build variable was not set.
        assert.equal(count({ environment: undefined as unknown as RumEnvironment }), 0);
        assert.equal(count({ environment: 'production', collect: [] }), 0);
    });

    it('a broken envelope or one of a later version is refused, not stored half read', async () => {
        const broken = [
            { schema: 'webview-lens/2' },
            { schema: 'webview-lens/' },
            { eventId: undefined },
            { eventId: 'user-7' },
            { environment: 'prod' },
            { runtime: 'x' },
            { release: 'a b' },
            { release: 5 },
            { fidelity: 'unsupported' },
            { path: '/a?token=x' },
            { context: 'x' },
            { unsupported: 'CLS' },
            { unsupported: ['FID'] },
        ];

        for (const part of broken) {
            assert.equal(parseVital({ ...VITAL, ...part }), null, JSON.stringify(part));
        }
        assert.ok(parseVital(VITAL));

        const server = createServer();
        const { name, value, rating, ...page } = VITAL;

        assert.ok(name && value && rating);
        assert.deepEqual(
            await server.post([
                { endpoint: '/api/client-log', body: { ...page, message: 'ok' } },
                { endpoint: '/api/client-log', body: { ...page, message: 'm', eventId: 1 } },
                { endpoint: '/api/client-log', body: { ...page, message: 'm', context: 'x' } },
                { endpoint: '/api/timings', body: { ...page, name: 't', duration: 1, release: 5 } },
            ]),
            [204, 400, 400, 400],
        );
        assert.equal(server.stored.length, 1);
    });
});

describe('RUM envelope: a metric the browser cannot measure is not 0', () => {
    /** Safari 15: no LCP, no CLS, no event timing. */
    const OLD_WEBKIT = ['mark', 'measure', 'navigation', 'paint', 'resource'];

    it('names it once per page load, drops its 0 and keeps a measured value', () => {
        const { sent, transport } = spy();

        setEntryTypes(OLD_WEBKIT);

        const report = createVitalsReporter({ transport, envelope, path: () => '/' });

        report({ name: 'CLS', value: 0 });
        report({ name: 'TTFB', value: 0 });
        report({ name: 'FCP', value: 300 });
        report({ name: 'LCP', value: 900 });

        assert.deepEqual(
            sent.map(({ body }) => [body.name, body.value, body.unsupported]),
            [
                ['TTFB', 0, ['LCP', 'CLS', 'INP']],
                ['FCP', 300, undefined],
                ['LCP', 900, undefined],
            ],
        );
    });

    it('claims nothing where the browser does not list its entry types', () => {
        const { sent, transport } = spy();

        setEntryTypes(undefined);
        createVitalsReporter({ transport, envelope, path: () => '/' })({ name: 'CLS', value: 0 });

        assert.equal(sent[0]?.body.value, 0);
        assert.equal(sent[0]?.body.unsupported, undefined);
        assert.deepEqual(missingMetrics(undefined, false), []);
    });

    it('event timing without interaction ids gives no INP', () => {
        const all = ['paint', 'layout-shift', 'event', 'navigation', 'largest-contentful-paint'];

        assert.deepEqual(missingMetrics(all, true), []);
        assert.deepEqual(missingMetrics(all, false), ['INP']);
    });

    it('reaches the snapshot and /metrics as a count of page loads, never as a sample', async () => {
        const server = createServer();
        const body = { ...VITAL, unsupported: ['INP', 'CLS', 'CLS'] };

        assert.deepEqual(
            await server.post([
                { endpoint: '/api/vitals', body },
                { endpoint: '/api/vitals', body },
                // The measured one cannot be among them.
                { endpoint: '/api/vitals', body: { ...body, name: 'CLS', value: 0 } },
            ]),
            [204, 204, 400],
        );

        const snapshot = server.snapshot();

        assert.deepEqual(
            snapshot.vitals.map(({ name }) => name),
            ['LCP'],
        );
        assert.deepEqual(snapshot.unsupported, [
            { name: 'CLS', env: 'ios-wkwebview', environment: 'production', count: 2 },
            { name: 'INP', env: 'ios-wkwebview', environment: 'production', count: 2 },
        ]);

        const text = toPrometheusText(snapshot);

        assert.match(
            text,
            /webview_lens_vital_unsupported_total\{name="CLS",env="ios-wkwebview",environment="production"\} 2/,
        );
        assert.doesNotMatch(text, /quantile\{name="(?:CLS|INP)"/);
    });

    it('without an envelope the field means nothing', () => {
        const { schema: _schema, ...legacy } = VITAL;

        assert.equal(parseVital({ ...legacy, unsupported: ['CLS'] })?.unsupported, undefined);
    });
});

describe('RUM envelope: numbers of different environments stay apart', () => {
    it('a lab run does not move the numbers of production, in the snapshot and in /metrics', async () => {
        const server = createServer();

        await server.post([
            { endpoint: '/api/vitals', body: { ...VITAL, value: 1000 } },
            { endpoint: '/api/vitals', body: { ...VITAL, value: 9000, environment: 'lab' } },
            { endpoint: '/api/vitals', body: { ...VITAL, value: 8000, environment: 'synthetic' } },
            {
                endpoint: '/api/client-log',
                body: { ...VITAL, message: 'm', environment: 'synthetic' },
            },
        ]);

        const { vitals, errors } = server.snapshot();

        assert.deepEqual(
            vitals.map(({ environment, p75, count }) => [environment, p75, count]),
            [
                ['production', 1000, 1],
                ['lab', 9000, 1],
                ['synthetic', 8000, 1],
            ],
        );
        assert.deepEqual(errors, [
            { path: '/event/:id', env: 'ios-wkwebview', environment: 'synthetic', count: 1 },
        ]);
        assert.match(
            toPrometheusText(server.snapshot()),
            /webview_lens_vital_quantile\{name="LCP",path="\/event\/:id",env="ios-wkwebview",environment="lab",quantile="0\.75"\} 9000/,
        );
    });
});

/** Personal data and secrets, each where a page would have it. None of them is real. */
const LEAKS =
    /SYNTH|anna|7700900123|996700|4111|900123|eyJ|[?#]|a1b2c3d4-|\bKGS\b|"(?:userId|email|phone)"/i;

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU5USDExIn0.c2lnU1lOVEgxMQ';

const PAGE = 'https://anna:SYNTH@a.example.test/u/anna@example.test/900123?token=SYNTH#SYNTH';

const LEAKY_CONTEXT = {
    env: 'android-webview',
    appVersion: '5.12.0',
    userId: 'SYNTH',
    user_name: 'anna',
    email: 'anna@example.test',
    phone: '+996 700 123 456',
    accessToken: 'SYNTH',
    screen: '/pay?card=SYNTH',
    contact: 'anna%40example.test',
};

const LEAKY_ERRORS = [
    { message: 'GET /api/me?ticket=SYNTH failed', source: 'window.error' },
    { message: `401 for Bearer SYNTH.${'x'.repeat(20)}`, source: 'fetch' },
    { message: 'Bridge answered {"name":"anna","balance":"500 KGS"}' },
    { message: "Bridge answered {name: 'anna', cards: ['4111111111111111']}" },
    { message: String.raw`Bridge answered "{\"name\":\"anna } KGS\"}"` },
    { message: 'Bridge answered ["anna", 500]' },
    { message: `Unexpected token 'S', "SYNTH anna"... is not valid JSON` },
    { message: 'JSON Parse error: Unexpected identifier "anna"' },
    { message: 'no user anna@example.test, +996 (700) 12-34-56, 4111 1111 1111 1111' },
    { message: `bad token ${JWT}, session a1b2c3d4-0000-4000-8000-00000000abcd` },
    { message: 'x', stack: `Error: x\n    at f (${PAGE}:1:2)\n    at g (/a.js?v=SYNTH:3:4)` },
    { message: 'y', file: PAGE, bridge: { name: 'anna' }, payload: 'SYNTH', user: 'anna' },
    { message: 'cookie: sid=SYNTH; theme=dark', headers: { authorization: 'SYNTH' } },
];

describe('RUM envelope: no personal data, query, token or bridge data is stored', () => {
    const reportLeaks = (): Sent[] => {
        const { sent, transport } = spy();
        const page = {
            transport,
            envelope,
            path: () => new URL(PAGE).pathname + new URL(PAGE).search,
            context: () => LEAKY_CONTEXT,
        };
        const error = createErrorReporter({ ...page, maxReports: 100 });

        createVitalsReporter(page)({ name: 'LCP', value: 1, navigationType: 'anna' });
        createTimingReporter(page)('bridge.getUser', 1);
        createTimingReporter(page)('pay_996700123456', 1);
        // The same words are sent once, so each gets a source of its own.
        LEAKY_ERRORS.forEach((report, index) => error({ source: `s${index}`, ...report }));

        return sent;
    };

    it('the page does not send it', () => {
        const sent = reportLeaks();

        // The name with a phone number in it is dropped.
        assert.equal(sent.length, 2 + LEAKY_ERRORS.length);
        for (const { body } of sent) {
            const { eventId, ...rest } = body;

            // Random digits, which now and then spell a part of a card or phone number.
            assert.match(String(eventId), /^[0-9a-f]{32}$/);
            assert.doesNotMatch(JSON.stringify(rest), LEAKS);
            assert.equal(body.path, '/u/:id/:id');
            assert.deepEqual(body.context, {
                env: 'android-webview',
                appVersion: '5.12.0',
                screen: '/pay',
                contact: '[redacted]',
            });
        }
    });

    it('the server stores nothing of it when a client sends it all the same', async () => {
        const server = createServer();
        const page = {
            schema: VITAL.schema,
            eventId: VITAL.eventId,
            environment: 'production',
            runtime: 'browser',
            path: '/u/900123/a1b2c3d4-0000-4000-8000-00000000abcd',
            context: LEAKY_CONTEXT,
            anna: 'SYNTH',
        };
        const statuses = await server.post(
            [
                {
                    endpoint: '/api/vitals',
                    body: {
                        ...page,
                        name: 'LCP',
                        value: 1,
                        rating: 'good',
                        navigationType: 'anna',
                    },
                },
                {
                    endpoint: '/api/timings',
                    body: { ...page, name: 'bridge.getUser', duration: 1 },
                },
                { endpoint: '/api/timings', body: { ...page, name: '4111111111', duration: 1 } },
                ...LEAKY_ERRORS.map((report) => ({
                    endpoint: '/api/client-log',
                    body: { ...report, ...page },
                })),
            ],
            {
                referer: PAGE.replace('anna:SYNTH@', ''),
                'user-agent': 'Shop/5 user=anna@example.test',
            },
        );

        assert.deepEqual(statuses, [204, 204, 400, ...LEAKY_ERRORS.map(() => 204)]);
        assert.doesNotMatch(JSON.stringify(server.stored), LEAKS);
        assert.doesNotMatch(JSON.stringify(server.snapshot()), LEAKS);
        assert.doesNotMatch(toPrometheusText(server.snapshot()).replace(/^#.*$/gm, ''), LEAKS);
        assert.deepEqual(
            (server.stored.at(-1) as ClientLogEntry).referer,
            'https://a.example.test/u/:id/:id',
        );
    });

    it('the same by default for a client without an envelope; `scrubLegacy: false` takes it as it is', async () => {
        const legacy = [
            ...recorded.sent,
            ...LEAKY_ERRORS.map((report) => ({
                endpoint: '/api/client-log',
                // Not ours: a path and tags the handlers of vitals would refuse.
                body: { ...report, path: '/u/anna@example.test?x', context: { deep: { a: 1 } } },
            })),
        ];
        const server = createServer();
        const statuses = await server.post(legacy, HEADERS);

        // Only the timing with a phone number in its name is refused.
        assert.deepEqual(
            statuses.map((status, index) => (status === 204 ? -1 : index)).filter((at) => at >= 0),
            [4],
        );
        assert.doesNotMatch(JSON.stringify(server.stored), LEAKS);

        const named = { name: '4111111111', duration: 1, path: '/' };

        assert.equal(parseTiming(named), null);
        assert.equal(parseTiming(named, { scrubLegacy: false })?.name, '4111111111');
    });

    it('the user agents of phones pass whole', async () => {
        const agents = [
            'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36',
            'Mozilla/5.0 (Linux; Android 11; M2101K7AG Build/RKQ1.201022.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.6099.230 Mobile Safari/537.36 Shop/5.12.0 (build 51200)',
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Shop/5.12.0',
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21F79 Instagram 334.0.4.32.98 (iPhone14,5; iOS 17_5; en_US; en; scale=3.00; 1170x2532)',
            'Dalvik/2.1.0 (Linux; U; Android 13; 2201116SG Build/TKQ1.221114.001)',
        ];
        const server = createServer();

        for (const agent of agents) {
            await server.post([{ endpoint: '/api/client-log', body: { message: 'm' } }], {
                'user-agent': agent,
            });
        }
        assert.deepEqual(
            server.stored.map((entry) => ('userAgent' in entry ? entry.userAgent : undefined)),
            agents,
        );
    });

    it('keeps what an error is found by: its words, scripts, lines and columns', () => {
        const { sent, transport } = spy();
        const target = new EventTarget();
        const stop = captureGlobalErrors(createErrorReporter({ transport, envelope }), target);
        const error = new TypeError("Cannot read properties of undefined (reading 'items')");

        error.stack = `${String(error)}\n    at Cart.render [as x] (https://a.example.test/assets/cart-3f2a9c1b.js?v=9:12:5678)`;
        target.dispatchEvent(
            Object.assign(new Event('error'), {
                error,
                filename: 'https://a.example.test/assets/cart-3f2a9c1b.js?v=9',
                lineno: 12,
                colno: 5678,
            }),
        );
        stop();

        const { source, message, stack, file, line, column } = sent[0]?.body ?? {};

        assert.deepEqual(
            { source, message, stack, file, line, column },
            {
                source: 'window.error',
                message: "Cannot read properties of undefined (reading 'items')",
                stack: "TypeError: Cannot read properties of undefined (reading 'items')\n    at Cart.render [as x] (https://a.example.test/assets/cart-3f2a9c1b.js:12:5678)",
                file: 'https://a.example.test/assets/cart-3f2a9c1b.js',
                line: 12,
                column: 5678,
            },
        );
    });
});
