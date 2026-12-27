import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { describe, it } from 'node:test';

import { handleDecryptedRequest } from '../src/node/drivers/ios/mitm-proxy.ts';
import {
    createUrlMapper,
    forwardedHeadersFor,
    startOverride,
    toLocalHeaders,
} from '../src/node/override.ts';
import { detectPresetFromDependencies, PRESETS } from '../src/node/presets.ts';
import { corsHeaders, createVitalsHandler } from '../src/rum/server.ts';
import { rec } from '../src/shared/decode.ts';
import { createFakeCdp } from './helpers/fake-cdp.ts';

const REMOTE = 'https://stand.example.test';
const LOCAL = 'http://localhost:3000';

describe('RUM handlers CORS (allowOrigin)', () => {
    const vital = JSON.stringify({ name: 'LCP', value: 900, rating: 'good', path: '/' });

    it('answers the preflight and tags responses only for allowed origins', async () => {
        const handler = createVitalsHandler({
            onMetric: () => undefined,
            allowOrigin: ['https://site.example'],
        });
        const preflight = await handler(
            new Request('https://api.example/api/vitals', {
                method: 'OPTIONS',
                headers: { origin: 'https://site.example' },
            }),
        );

        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://site.example');
        assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');

        const ok = await handler(
            new Request('https://api.example/api/vitals', {
                method: 'POST',
                headers: { origin: 'https://site.example', 'content-type': 'text/plain' },
                body: vital,
            }),
        );

        assert.equal(ok.status, 204);
        assert.equal(ok.headers.get('access-control-allow-origin'), 'https://site.example');

        const foreign = await handler(
            new Request('https://api.example/api/vitals', {
                method: 'OPTIONS',
                headers: { origin: 'https://evil.example' },
            }),
        );

        assert.equal(foreign.status, 405);
        assert.equal(foreign.headers.get('access-control-allow-origin'), null);
    });

    it('supports "*" and predicates, and nothing when unset', () => {
        assert.deepEqual(corsHeaders('*', 'https://a.example'), {
            'access-control-allow-origin': 'https://a.example',
            vary: 'origin',
        });
        assert.deepEqual(
            corsHeaders((o) => o.endsWith('.example'), 'https://b.example')[
                'access-control-allow-origin'
            ],
            'https://b.example',
        );
        assert.deepEqual(corsHeaders(undefined, 'https://a.example'), {});
    });
});

describe('dev --forwarded (SSR reverse-proxy mode)', () => {
    const mapper = createUrlMapper({ remote: REMOTE, local: LOCAL, remoteBase: '/shop' });

    it('describes the stand to the SSR server', () => {
        assert.deepEqual(forwardedHeadersFor(mapper), {
            'x-forwarded-host': 'stand.example.test',
            'x-forwarded-proto': 'https',
            'x-forwarded-port': '443',
            forwarded: 'host="stand.example.test";proto=https',
            'x-forwarded-prefix': '/shop',
        });
    });

    it('Android: keeps Origin/Referer of the stand and adds X-Forwarded-*', () => {
        const headers = toLocalHeaders(
            { Origin: REMOTE, Referer: `${REMOTE}/shop/cart` },
            [],
            LOCAL,
            mapper.toLocal,
            forwardedHeadersFor(mapper),
        );

        assert.equal(headers.origin, REMOTE);
        assert.equal(headers.referer, `${REMOTE}/shop/cart`);
        assert.equal(headers['x-forwarded-host'], 'stand.example.test');
    });

    it('a stand without a base path, on http, asked by a page that sends no Origin', () => {
        const plain = createUrlMapper({ remote: 'http://stand.example.test', local: LOCAL });
        const forwarded = {
            'x-forwarded-host': 'stand.example.test',
            'x-forwarded-proto': 'http',
            'x-forwarded-port': '80',
            forwarded: 'host="stand.example.test";proto=http',
        };

        assert.deepEqual(forwardedHeadersFor(plain), forwarded);
        assert.deepEqual(toLocalHeaders({ Accept: '*/*' }, [], LOCAL, plain.toLocal, forwarded), {
            Accept: '*/*',
            ...forwarded,
        });
        assert.deepEqual(
            toLocalHeaders(
                { origin: REMOTE, referer: `${REMOTE}/a` },
                [],
                LOCAL,
                createUrlMapper({ remote: REMOTE, local: LOCAL }).toLocal,
            ),
            { origin: LOCAL, referer: `${LOCAL}/a` },
        );
    });

    it('iOS MITM: same headers on intercepted requests', async () => {
        let sent: Record<string, string> = {};

        await handleDecryptedRequest({
            method: 'POST',
            url: '/shop/checkout',
            headers: { origin: REMOTE, host: 'stand.example.test' },
            mapper,
            forwardedHeaders: true,
            fetchImpl: async (_url, init) => {
                sent = init?.headers as Record<string, string>;

                return new Response(null, { status: 204 });
            },
        });

        assert.equal(sent.origin, REMOTE);
        assert.equal(sent['x-forwarded-proto'], 'https');
        assert.equal(sent['x-forwarded-prefix'], '/shop');
    });
});

/**
 * A server that names itself in a redirect as Next.js 16 does in a route handler (read in its source):
 * the scheme of X-Forwarded-Proto, the name and port it was started with, not the forwarded host.
 */
const startLikeNext = async (name: string) => {
    const server = http.createServer((request, response) => {
        const isHttps = String(request.headers['x-forwarded-proto']).includes('https');
        const own = `${isHttps ? 'https' : 'http'}://${name}:${request.socket.localPort}`;
        const to =
            request.url === '/pay' ? 'https://pay.example.test/start' : `${own}/login?from=%2F`;

        response.writeHead(307, { location: to, 'set-cookie': 'seen=1; Path=/' }).end();
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const address = server.address();

    assert.ok(address && typeof address === 'object');

    return { local: `http://127.0.0.1:${address.port}`, close: () => server.close() };
};

describe('dev: a redirect of the local server to its own address', () => {
    for (const forwardedHeaders of [true, false])
        for (const name of ['localhost', '0.0.0.0'])
            it(`${name}, ${forwardedHeaders ? 'with' : 'without'} --forwarded: the phone stays on the stand`, async () => {
                const { local, close } = await startLikeNext(name);
                const fake = createFakeCdp();
                const session = await startOverride({
                    page: {
                        id: 'p1',
                        type: 'page',
                        url: `${REMOTE}/`,
                        title: 'Stand',
                        webSocketDebuggerUrl: 'ws://fake',
                    },
                    remote: REMOTE,
                    local,
                    forwardedHeaders,
                    connect: async () => fake.cdp,
                    logger: { request: () => undefined, error: () => undefined },
                });
                const mapper = createUrlMapper({ remote: REMOTE, local });
                const android = async (path: string) => {
                    fake.emit('Fetch.requestPaused', {
                        requestId: path,
                        request: { url: `${REMOTE}${path}`, method: 'GET', headers: {} },
                    });
                    const answers = await fake.waitForCalls(
                        'Fetch.fulfillRequest',
                        path === '/pay' ? 2 : 1,
                    );

                    return rec(answers.at(-1)?.params)?.responseHeaders;
                };
                const iphone = async (url: string) => {
                    const { status, headers, setCookies } = await handleDecryptedRequest({
                        method: 'GET',
                        url,
                        headers: {},
                        mapper,
                        forwardedHeaders,
                    });

                    return { status, location: headers.location, setCookies };
                };

                try {
                    for (const [path, location] of [
                        ['/account', `${REMOTE}/login?from=%2F`],
                        ['/pay', 'https://pay.example.test/start'],
                    ] as const) {
                        const sent = await android(path);

                        assert.ok(Array.isArray(sent));
                        assert.deepEqual(
                            sent.filter((h) => ['location', 'set-cookie'].includes(h.name)),
                            [
                                { name: 'location', value: location },
                                { name: 'set-cookie', value: 'seen=1; Path=/' },
                            ],
                        );
                        assert.deepEqual(await iphone(path), {
                            status: 307,
                            location,
                            setCookies: ['seen=1; Path=/'],
                        });
                    }
                } finally {
                    session.close();
                    close();
                }
            });
});

describe('dev for iPhone: headers of the phone for the local server', () => {
    const mapper = createUrlMapper({ remote: REMOTE, local: LOCAL });
    const ask = async (url: string, headers: Record<string, string>) => {
        let seen: { url: string; headers: Record<string, string> } | undefined;

        await handleDecryptedRequest({
            method: 'GET',
            url,
            headers,
            mapper,
            bypassPrefixes: ['/live'],
            fetchImpl: async (address, init) => {
                seen = {
                    url: String(address),
                    headers: init?.headers as Record<string, string>,
                };

                return new Response('');
            },
        });

        return seen;
    };

    it('the name of the stand and what belongs to one connection stay behind', async () => {
        // With `Host` of the stand a local server refuses the request as a foreign one (Vite does).
        assert.deepEqual(
            await ask('/a', {
                host: 'stand.example.test',
                connection: 'keep-alive',
                'proxy-connection': 'keep-alive',
                'keep-alive': '5',
                'transfer-encoding': 'chunked',
                'accept-encoding': 'br',
                expect: '100-continue',
                origin: REMOTE,
                referer: `${REMOTE}/cart`,
                cookie: 'a=1',
            }),
            {
                url: `${LOCAL}/a`,
                headers: { origin: LOCAL, referer: `${LOCAL}/cart`, cookie: 'a=1' },
            },
        );
    });

    it('a bypassed path goes to the stand with its own Origin and Referer', async () => {
        assert.deepEqual(await ask('/live/x', { origin: REMOTE, referer: `${REMOTE}/cart` }), {
            url: `${REMOTE}/live/x`,
            headers: { origin: REMOTE, referer: `${REMOTE}/cart` },
        });
    });
});

describe('SvelteKit preset', () => {
    it('is detected before the generic vite preset', () => {
        assert.equal(
            detectPresetFromDependencies({ '@sveltejs/kit': '^2', vite: '^6' }),
            'sveltekit',
        );
        assert.deepEqual(PRESETS.sveltekit.wsPrefixes, ['/']);
    });
});
