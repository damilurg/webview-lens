// Characterization of `startOverride` (what `webview-lens dev` does on Android) as of f3aa23d:
// the order of the CDP setup, request bodies, response headers and the failures of the local server.
// In-memory CDP and fetch doubles only: no sockets, no phone. Not verified on a device.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Cdp } from '../src/node/cdp.ts';
import { resolveHmrTarget, startOverride } from '../src/node/override.ts';
import { sleep } from '../src/shared/utils.ts';
import { createFakeCdp } from './helpers/fake-cdp.ts';

const REMOTE = 'https://stand.example.test';
const LOCAL = 'http://localhost:3000';

const PAGE = {
    id: 'p1',
    type: 'page',
    url: `${REMOTE}/`,
    title: 'Stand',
    webSocketDebuggerUrl: 'ws://fake',
};

const start = async (
    fetchImpl: typeof fetch,
    over: { page?: typeof PAGE; connect?: () => Promise<Cdp> } = {},
) => {
    const fake = createFakeCdp();
    const requests: string[] = [];
    const errors: string[] = [];
    const session = await startOverride({
        page: over.page ?? PAGE,
        remote: REMOTE,
        local: LOCAL,
        connect: over.connect ?? (async () => fake.cdp),
        fetchImpl,
        logger: { request: (line) => requests.push(line), error: (line) => errors.push(line) },
    });

    return { fake, session, requests, errors };
};

const pause = (
    fake: ReturnType<typeof createFakeCdp>,
    requestId: string,
    request: Record<string, unknown>,
) =>
    fake.emit('Fetch.requestPaused', {
        requestId,
        request: { url: `${REMOTE}/x`, method: 'GET', headers: {}, ...request },
    });

const refused = () =>
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });

describe('startOverride: setup order', () => {
    it('installs the bridge before interception starts, then reloads the page that is on the stand', async () => {
        const { fake, session } = await start(async () => new Response(''));
        const methods = fake.calls.map((call) => call.method);

        assert.deepEqual(methods, [
            'Page.enable',
            'Network.enable',
            'Runtime.enable',
            'Runtime.addBinding',
            'Page.addScriptToEvaluateOnNewDocument',
            'Runtime.evaluate',
            'Fetch.enable',
            'Page.reload',
        ]);
        assert.deepEqual(fake.calls.at(-2)?.params, {
            patterns: [{ urlPattern: `${REMOTE}/*`, requestStage: 'Request' }],
        });
        assert.deepEqual(fake.calls.at(-1)?.params, { ignoreCache: true });
        session.close();
    });

    it('navigates to the stand when the page shows something else', async () => {
        const { fake, session } = await start(async () => new Response(''), {
            page: { ...PAGE, url: 'https://accounts.example.test/login' },
        });

        assert.equal(
            fake.calls.some((call) => call.method === 'Page.reload'),
            false,
        );
        assert.deepEqual(fake.calls.at(-1), {
            method: 'Page.navigate',
            params: { url: `${REMOTE}/` },
        });
        session.close();
    });

    it('a bridge script the page cannot run fails the start before any request is intercepted', async () => {
        const fake = createFakeCdp();
        const failing: Cdp = {
            ...fake.cdp,
            send: async (method: string, params: object = {}) => {
                const answer = await fake.cdp.send(method, params);

                // The page refuses the script when the bridge is checked.
                return method === 'Runtime.evaluate'
                    ? { exceptionDetails: { text: 'SyntaxError: boom' } }
                    : answer;
            },
        };

        await assert.rejects(
            start(async () => new Response(''), { connect: async () => failing }),
            /WebSocket bridge script: SyntaxError: boom/,
        );
        assert.equal(
            fake.calls.some((call) => call.method === 'Fetch.enable'),
            false,
        );
    });

    it('close() ends the session: `closed` settles', async () => {
        const { session } = await start(async () => new Response(''));

        session.close();
        await session.closed;
    });
});

describe('startOverride: what reaches the local server', () => {
    it('a string body and a body in binary chunks are forwarded as they were sent', async () => {
        const bodies: unknown[] = [];
        const { fake, session } = await start(async (_url, init) => {
            bodies.push(init?.body);

            return new Response('ok');
        });

        pause(fake, 'text', { method: 'POST', postData: 'a=1&b=2' });
        pause(fake, 'binary', {
            method: 'POST',
            postDataEntries: [
                { bytes: Buffer.from('he').toString('base64') },
                { bytes: Buffer.from([0xff, 0x00]).toString('base64') },
            ],
        });
        await fake.waitForCalls('Fetch.fulfillRequest', 2);

        assert.equal(bodies[0], 'a=1&b=2');
        assert.ok(bodies[1] instanceof Uint8Array);
        assert.deepEqual([...bodies[1]], [0x68, 0x65, 0xff, 0x00]);
        session.close();
    });

    it('a request the stand does not own is let through and never reaches the local server', async () => {
        let fetched = 0;
        const { fake, session } = await start(async () => {
            fetched += 1;

            return new Response('');
        });

        // The look-alike host starts with the stand's origin.
        pause(fake, 'alike', { url: `${REMOTE}.evil.test/steal` });
        pause(fake, 'cdn', { url: 'https://cdn.example.test/lib.js' });
        await fake.waitForCalls('Fetch.continueRequest', 2);

        assert.equal(fetched, 0);
        assert.equal(
            fake.calls.some((call) => call.method === 'Fetch.fulfillRequest'),
            false,
        );
        session.close();
    });
});

describe('startOverride: what the page receives', () => {
    it('drops the headers fetch recomputes, keeps every Set-Cookie and points Location at the stand', async () => {
        const headers = new Headers({
            'content-type': 'text/html',
            'content-encoding': 'gzip',
            'content-length': '99',
            location: `${LOCAL}/login?next=%2Fcart`,
        });

        headers.append('set-cookie', 'a=1; Path=/');
        headers.append('set-cookie', 'b=2; Path=/; HttpOnly');

        const { fake, session, requests } = await start(
            async () => new Response('moved', { status: 302, headers }),
        );

        pause(fake, 'redirect', { url: `${REMOTE}/cart` });

        const [fulfilled] = await fake.waitForCalls('Fetch.fulfillRequest');
        const params = fulfilled?.params as {
            responseCode: number;
            responseHeaders: { name: string; value: string }[];
            body: string;
        };

        assert.equal(params.responseCode, 302);
        assert.equal(Buffer.from(params.body, 'base64').toString(), 'moved');
        assert.deepEqual(
            params.responseHeaders.filter((h) => h.name !== 'content-type'),
            [
                { name: 'location', value: `${REMOTE}/login?next=%2Fcart` },
                { name: 'set-cookie', value: 'a=1; Path=/' },
                { name: 'set-cookie', value: 'b=2; Path=/; HttpOnly' },
            ],
        );
        assert.deepEqual(requests, ['302 GET /cart']);
        session.close();
    });
});

describe('startOverride: the local server fails', () => {
    it('says once that the server is down, fails each request, and says it again after a recovery', async () => {
        const outcomes = [refused(), refused(), 'up', refused()];
        const { fake, session, errors } = await start(async () => {
            const next = outcomes.shift();

            if (next === 'up') return new Response('ok');
            throw next;
        });

        const answered = () =>
            fake.calls.filter((c) =>
                ['Fetch.failRequest', 'Fetch.fulfillRequest'].includes(c.method),
            ).length;

        for (const [index, id] of ['r1', 'r2', 'r3', 'r4'].entries()) {
            pause(fake, id, {});
            // One at a time: the report flag is shared between requests.
            while (answered() <= index) await sleep(5);
        }

        assert.deepEqual(errors, [
            `Local server ${LOCAL} does not respond`,
            `Local server ${LOCAL} does not respond`,
        ]);
        assert.equal(fake.calls.filter((c) => c.method === 'Fetch.failRequest').length, 3);
        session.close();
    });

    it('any other failure is logged with its code and the request is failed, not left hanging', async () => {
        const { fake, session, errors } = await start(async () => {
            throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
        });

        pause(fake, 'reset', { url: `${REMOTE}/api/items` });
        await fake.waitForCalls('Fetch.failRequest');

        assert.deepEqual(errors, [`FAIL GET ${LOCAL}/api/items: ECONNRESET`]);
        session.close();
    });
});

describe('resolveHmrTarget: only the configured loopback ports are bridged', () => {
    it('refuses look-alike hosts, a URL without a port, other ports and text that is no URL', () => {
        const ports = [24678];

        assert.equal(resolveHmrTarget('http://localhost.evil.test:24678/', ports), null);
        assert.equal(resolveHmrTarget('http://localhost:24678@evil.test:80/', ports), null);
        assert.equal(resolveHmrTarget('http://localhost/', ports), null);
        assert.equal(resolveHmrTarget('http://localhost:24679/', ports), null);
        assert.equal(resolveHmrTarget('not a url', ports), null);
        assert.equal(resolveHmrTarget('http://localhost:24678/', []), null);
    });
});

describe('startOverride: what the page may ask of the bridge', () => {
    const open = (over: Record<string, unknown> = {}) => ({
        sid: 1,
        type: 'open',
        url: `${REMOTE}/_next/hmr`,
        ...over,
    });

    it('a message that is not one opens nothing, and the page hears nothing of it', async () => {
        const { fake, session } = await start(async () => new Response(''));
        const before = fake.calls.length;

        for (const message of [
            'text',
            null,
            [open()],
            open({ sid: '1' }),
            open({ sid: 1.5 }),
            open({ sid: undefined }),
            open({ type: 'eval' }),
            open({ data: { a: 1 } }),
            open({ url: undefined }),
            open({ url: 5 }),
            { sid: 5, type: 'send', data: 'a' },
            { sid: 5, type: 'close' },
        ]) {
            fake.emit('Runtime.bindingCalled', {
                name: '__webviewLensWsSend',
                payload: JSON.stringify(message),
            });
        }
        // The binding of somebody else, with a message that would be one of ours.
        fake.emit('Runtime.bindingCalled', { name: 'other', payload: JSON.stringify(open()) });
        await sleep(20);
        assert.equal(fake.calls.length, before);
        session.close();
    });

    it('every host but the stand is refused, also one that only looks like it', async () => {
        const { fake, session } = await start(async () => new Response(''));
        const urls = [
            'http://127.0.0.1:5432/',
            'http://localhost:3000/',
            'https://stand.example.test.evil.example.test/',
            'https://stand.example.test:8443/',
            'https://stand.example.test@evil.example.test/',
            'http://stand.example.test/',
            'file:///etc/passwd',
        ];

        urls.forEach((url, index) =>
            fake.emit('Runtime.bindingCalled', {
                name: '__webviewLensWsSend',
                payload: JSON.stringify(open({ sid: index, url })),
            }),
        );
        await sleep(20);

        const said = fake.calls
            .map(({ params }) => String((params as { expression?: string }).expression))
            .filter((expression) => expression.startsWith('window.'));

        for (const [index, url] of urls.entries()) {
            assert.deepEqual(
                said
                    .filter((expression) => expression.includes(`(${index}, `))
                    .map((expression) => /"(\w+)"/.exec(expression)?.[1]),
                ['error', 'close'],
                url,
            );
        }
        session.close();
    });
});
