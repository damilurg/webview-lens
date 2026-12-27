import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';

import {
    bridgeShim,
    createUrlMapper,
    isEventStream,
    normalizeBasePath,
    resolveHmrTarget,
    toLocalHeaders,
    startOverride,
} from '../src/node/override.ts';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildWebSocketAcceptResponse } from '../src/node/ws-server.ts';
import { createFakeCdp } from './helpers/fake-cdp.ts';

const REMOTE = 'https://stand.example.test';
const LOCAL = 'http://localhost:3000';
const toLocal = (url: string) => LOCAL + url.slice(REMOTE.length);

describe('toLocalHeaders', () => {
    it('sends the stand cookies and rewrites Origin and Referer to the local server', () => {
        const headers = toLocalHeaders(
            {
                Accept: 'text/html',
                Origin: REMOTE,
                Referer: `${REMOTE}/events?q=1`,
                Cookie: 'stale=1',
                Host: 'stand.example.test',
                'Accept-Encoding': 'br',
            },
            [
                { name: 'session', value: 'abc' },
                { name: 'theme', value: 'dark' },
            ],
            LOCAL,
            toLocal,
        );

        assert.deepEqual(headers, {
            Accept: 'text/html',
            cookie: 'session=abc; theme=dark',
            origin: LOCAL,
            referer: `${LOCAL}/events?q=1`,
        });
    });

    it('no cookies, Origin or Referer: none are added', () => {
        assert.deepEqual(toLocalHeaders({ Accept: '*/*' }, [], LOCAL, toLocal), { Accept: '*/*' });
    });
});

describe('bridgeShim', () => {
    it('is valid JavaScript and bridges only the given prefixes on the ws origin', () => {
        const shim = bridgeShim(REMOTE, ['/_next/', '/socket']);

        assert.doesNotThrow(() => new Function(shim));
        assert.ok(shim.includes('"wss://stand.example.test/_next/"'));
        assert.ok(shim.includes('"wss://stand.example.test/socket"'));
    });

    it('also bridges configured separate HMR ports on localhost and 127.0.0.1', () => {
        const shim = bridgeShim(REMOTE, ['/'], [24678]);

        assert.doesNotThrow(() => new Function(shim));
        assert.ok(shim.includes('"ws://localhost:24678"'));
        assert.ok(shim.includes('"wss://localhost:24678"'));
        assert.ok(shim.includes('"ws://127.0.0.1:24678"'));
        assert.ok(shim.includes('"wss://127.0.0.1:24678"'));
    });

    /** Runs the shim as a page would: what it sends to the binding, and what stays a real socket. */
    const openSockets = (urls: readonly unknown[]) => {
        const posted: { url: string; protocols: string[] }[] = [];
        const native: unknown[] = [];
        const page = vm.createContext({
            URL,
            location: new URL(`${REMOTE}/cart`),
            CloseEvent: Event,
            MessageEvent,
            Event,
            EventTarget,
            WebSocket: class {
                constructor(url: unknown) {
                    native.push(url);
                }
            },
            __webviewLensWsSend: (payload: string) => posted.push(JSON.parse(payload)),
            urls,
        });

        vm.runInContext('globalThis.window = globalThis;', page);
        vm.runInContext(bridgeShim(REMOTE, ['/'], [24678]), page);
        vm.runInContext("for (const url of urls) new WebSocket(url, 'vite-hmr');", page);

        return { posted, native };
    };

    it('bridges the address Vite builds on a stand without a port: `wss://host:/?token=…`', () => {
        // Vite's client joins hostname, ':' and location.port, which is empty on 443.
        const { posted, native } = openSockets(['wss://stand.example.test:/?token=abc']);

        assert.deepEqual(native, []);
        assert.equal(posted[0]?.url, `${REMOTE}/?token=abc`);
        assert.deepEqual([...(posted[0]?.protocols ?? [])], ['vite-hmr']);
    });

    it('bridges every way to write the same address, and leaves other hosts alone', () => {
        const other = [
            'wss://stand.example.test:8443/',
            'wss://stand.example.test.evil.test/',
            'wss://[',
        ];
        const { posted, native } = openSockets([
            'wss://stand.example.test:443/ws',
            'WSS://Stand.Example.Test/ws',
            `${REMOTE}/ws`,
            '/ws',
            new URL('wss://stand.example.test/ws'),
            ...other,
        ]);

        assert.deepEqual(
            posted.map(({ url }) => url),
            Array.from({ length: 5 }, () => `${REMOTE}/ws`),
        );
        assert.deepEqual(native, other);
    });
});

describe('normalizeBasePath & createUrlMapper', () => {
    it('normalizes root and trailing slashes', () => {
        assert.equal(normalizeBasePath(''), '');
        assert.equal(normalizeBasePath('/'), '');
        assert.equal(normalizeBasePath('shop/'), '/shop');
        assert.equal(normalizeBasePath('/shop/v2/'), '/shop/v2');
    });

    it('maps remote subpath to local root and rewrites absolute and root-relative Locations', () => {
        const mapper = createUrlMapper({
            remote: REMOTE,
            remoteBase: '/shop/',
            local: LOCAL,
            localBase: '/',
        });

        assert.equal(mapper.toLocal(`${REMOTE}/shop`), `${LOCAL}/`);
        assert.equal(mapper.toLocal(`${REMOTE}/shop/cart?x=1`), `${LOCAL}/cart?x=1`);
        assert.equal(mapper.toLocal(`${REMOTE}/shop-other`), `${REMOTE}/shop-other`);
        assert.equal(mapper.toRemote(`${LOCAL}/login`), `${REMOTE}/shop/login`);
        assert.equal(mapper.toRemote('/login?next=1'), '/shop/login?next=1');
        assert.equal(mapper.toRemote('//cdn.example.test/a'), '//cdn.example.test/a');
    });

    it('takes over only what is under the base path of the stand, and opens that', () => {
        const whole = createUrlMapper({
            remote: 'https://stand.test/',
            local: 'http://localhost:3000',
        });
        const shop = createUrlMapper({
            remote: 'https://stand.test',
            local: 'http://localhost:3000',
            remoteBase: 'shop/',
            localBase: '/app',
        });

        assert.deepEqual(
            whole.fetchPatterns.map(({ urlPattern }) => urlPattern),
            ['https://stand.test/*'],
        );
        assert.deepEqual(
            shop.fetchPatterns.map(({ urlPattern }) => urlPattern),
            ['https://stand.test/shop', 'https://stand.test/shop/*'],
        );
        assert.deepEqual(
            [whole.entryUrl, shop.entryUrl],
            ['https://stand.test/', 'https://stand.test/shop/'],
        );
        for (const url of [
            'https://stand.test/shopping',
            'https://stand.test/',
            'https://stand.test',
        ]) {
            assert.equal(shop.matchesRemote(url), false, url);
            assert.equal(shop.toLocal(url), url);
        }
        // A redirect to a path of the local server; one that is not under its base is left alone.
        assert.equal(shop.toRemote('/app/cart'), '/shop/cart');
        assert.equal(shop.toRemote('/application'), '/application');
        assert.equal(shop.toRemote('//cdn.test/app/x'), '//cdn.test/app/x');
    });

    it('maps remote root to local subpath', () => {
        const mapper = createUrlMapper({
            remote: REMOTE,
            remoteBase: '/',
            local: LOCAL,
            localBase: '/preview',
        });

        assert.equal(mapper.toLocal(`${REMOTE}/cart`), `${LOCAL}/preview/cart`);
        assert.equal(mapper.toRemote(`${LOCAL}/preview/cart`), `${REMOTE}/cart`);
        assert.equal(mapper.toRemote('/preview/login'), '/login');
    });

    it("the local server's own address is the stand by any scheme and name of this computer", () => {
        const at = (local: string) => createUrlMapper({ remote: REMOTE, local });

        for (const local of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000'])
            for (const own of [
                'https://localhost:3000',
                'https://LOCALHOST:3000',
                'http://localhost:3000',
                'https://127.0.0.1:3000',
                'https://[::1]:3000',
                'https://0.0.0.0:3000',
                'https://[::]:3000',
            ])
                assert.equal(
                    at(local).toRemote(`${own}/login?next=%2Fcart#top`),
                    `${REMOTE}/login?next=%2Fcart#top`,
                    `${local} ${own}`,
                );
        assert.equal(at(LOCAL).toRemote('https://localhost:3000'), `${REMOTE}/`);
        // A server that is not on this computer: by its own name only.
        const other = at('http://app.example.test:3000');

        assert.equal(other.toRemote('https://app.example.test:3000/a'), `${REMOTE}/a`);
        assert.equal(other.toRemote('https://localhost:3000/a'), 'https://localhost:3000/a');
        // The port of the scheme is left out by some servers and written by Next.js.
        const plain = at('http://localhost');

        for (const own of ['http://localhost:80', 'https://localhost:80', 'https://localhost'])
            assert.equal(plain.toRemote(`${own}/a`), `${REMOTE}/a`, own);
    });

    it('any other address stays as it is', () => {
        const mapper = createUrlMapper({ remote: REMOTE, local: LOCAL });

        for (const other of [
            'https://localhost:3001/login',
            'https://localhost/login',
            'https://localhost.evil.test:3000/login',
            'https://accounts.example.test:3000/login?back=https://localhost:3000/',
            'https://user@accounts.example.test/',
            'myapp://localhost:3000/login',
            '//cdn.example.test/a',
            '/login?back=https://localhost:3000/',
            'login',
            'https://',
            '',
        ])
            assert.equal(mapper.toRemote(other), other);
    });

    it('the stand itself is not taken for the local server of the same name', () => {
        const mapper = createUrlMapper({
            remote: 'https://shop.example.test',
            remoteBase: '/shop',
            local: 'http://shop.example.test',
        });

        for (const url of ['https://shop.example.test/shop/cart', 'https://shop.example.test/help'])
            assert.equal(mapper.toRemote(url), url);
        assert.equal(
            mapper.toRemote('http://shop.example.test/cart'),
            'https://shop.example.test/shop/cart',
        );
    });

    it('under base paths the own address by another scheme keeps to them', () => {
        const mapper = createUrlMapper({
            remote: REMOTE,
            remoteBase: '/shop',
            local: LOCAL,
            localBase: '/app',
        });

        assert.equal(
            mapper.toRemote('https://localhost:3000/app/cart?a=1'),
            `${REMOTE}/shop/cart?a=1`,
        );
        assert.equal(mapper.toRemote('https://localhost:3000/app'), `${REMOTE}/shop`);
        // Outside the base there is no place on the stand for it, as with http.
        for (const outside of ['https://localhost:3000/application', 'http://localhost:3000/other'])
            assert.equal(mapper.toRemote(outside), outside);
    });
});

describe('isEventStream', () => {
    it('detects text/event-stream case-insensitively with parameters', () => {
        assert.equal(isEventStream('text/event-stream'), true);
        assert.equal(isEventStream('TEXT/EVENT-STREAM; charset=utf-8'), true);
        assert.equal(isEventStream('application/json'), false);
        assert.equal(isEventStream(null), false);
    });
});

describe('resolveHmrTarget', () => {
    it('routes localhost/127.0.0.1 URLs on configured HMR ports directly to ws://', () => {
        assert.deepEqual(resolveHmrTarget('https://localhost:24678/hmr?t=1', [24678]), {
            wsUrl: 'ws://localhost:24678/hmr?t=1',
            origin: 'http://localhost:24678',
        });
        assert.deepEqual(resolveHmrTarget('http://127.0.0.1:24678/', [24678]), {
            wsUrl: 'ws://127.0.0.1:24678/',
            origin: 'http://127.0.0.1:24678',
        });
        assert.equal(resolveHmrTarget('https://stand.example.test/', [24678]), null);
        assert.equal(resolveHmrTarget('http://localhost:9999/', [24678]), null);
    });
});

const PAGE = {
    id: 'p1',
    type: 'page',
    url: 'https://stand.example.test/',
    title: 'Stand',
    webSocketDebuggerUrl: 'ws://fake',
};

describe('override WebSocket bridge binding', () => {
    it('ignores malformed payloads and refuses sockets outside the stand origin / HMR ports', async () => {
        const fake = createFakeCdp();

        await startOverride({
            page: PAGE,
            remote: 'https://stand.example.test',
            local: 'http://localhost:3000',
            connect: async () => fake.cdp,
            fetchImpl: async () => new Response(''),
            logger: { request: () => undefined, error: () => undefined },
        });

        const name = '__webviewLensWsSend';

        assert.doesNotThrow(() =>
            fake.emit('Runtime.bindingCalled', { name, payload: '{not json' }),
        );

        fake.emit('Runtime.bindingCalled', {
            name,
            payload: JSON.stringify({ sid: 7, type: 'open', url: 'http://127.0.0.1:6379/' }),
        });

        const calls = await fake.waitForCalls('Runtime.evaluate', 3);
        const expressions = calls.map((c) =>
            String((c.params as { expression?: string }).expression),
        );

        assert.ok(expressions.some((e) => e.includes('(7, "error"')));
    });
});

describe('dev WebSocket bridge subprotocols (Vite HMR)', () => {
    it('forwards the page subprotocol, so servers that require one (vite-hmr) accept the socket', async () => {
        const offered: string[] = [];
        const upgraded = new Set<import('node:stream').Duplex>();
        const server = http.createServer();

        server.on('upgrade', (req, socket) => {
            upgraded.add(socket);
            const protocol = String(req.headers['sec-websocket-protocol'] ?? '');

            offered.push(protocol);
            // Like Vite: only 'vite-hmr' is upgraded, anything else is dropped.
            if (protocol !== 'vite-hmr') {
                socket.destroy();

                return;
            }
            socket.write(
                buildWebSocketAcceptResponse(String(req.headers['sec-websocket-key'])).replace(
                    '\r\n\r\n',
                    '\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\n',
                ),
            );
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

        const port = (server.address() as AddressInfo).port;
        const fake = createFakeCdp();

        try {
            await startOverride({
                page: PAGE,
                remote: 'https://stand.example.test',
                local: `http://127.0.0.1:${port}`,
                connect: async () => fake.cdp,
                fetchImpl: async () => new Response(''),
                logger: { request: () => undefined, error: () => undefined },
            });

            assert.match(
                bridgeShim('https://stand.example.test', ['/']),
                /new Bridged\(url, args\[1\]\)/,
            );

            fake.emit('Runtime.bindingCalled', {
                name: '__webviewLensWsSend',
                payload: JSON.stringify({
                    sid: 3,
                    type: 'open',
                    url: 'https://stand.example.test/?token=abc',
                    protocols: ['vite-hmr'],
                }),
            });

            const deadline = Date.now() + 3000;
            let opened = false;

            while (!opened && Date.now() < deadline) {
                opened = fake.calls.some((c) =>
                    String((c.params as { expression?: string }).expression).includes(
                        '(3, "open", "vite-hmr"',
                    ),
                );
                await new Promise((resolve) => setTimeout(resolve, 20));
            }

            assert.deepEqual(offered, ['vite-hmr']);
            assert.ok(opened, 'the page is told the socket opened with the negotiated subprotocol');
        } finally {
            fake.cdp.close();
            // Upgraded sockets leave the server's bookkeeping: close them explicitly.
            for (const socket of upgraded) socket.destroy();
            server.close();
        }
    });
});
