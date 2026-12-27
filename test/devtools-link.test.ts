import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import type { DevtoolsPage } from '../src/node/cdp.ts';

import {
    createFrontendLoader,
    DEFAULT_FRONTEND_ORIGIN,
    stripCspMeta,
} from '../src/node/devtools-frontend.ts';
import {
    currentPageSocketPath,
    frontendPath,
    frontendRevision,
    handshakeForDevtools,
    startDevtoolsLink,
} from '../src/node/devtools-link.ts';

const page = (id: string, url = 'https://shop.test/'): DevtoolsPage => ({
    id,
    type: 'page',
    url,
    title: id,
    webSocketDebuggerUrl: `ws://localhost:9223/devtools/page/${id}`,
});
const anyPage = () => true;

const freePort = async (): Promise<number> => {
    const probe = net.createServer().listen(0, 'localhost');

    await once(probe, 'listening');
    const { port } = probe.address() as net.AddressInfo;

    probe.close();

    return port;
};

describe('DevTools link', () => {
    it('frontend path: our server, WebView revision, page socket through our port', () => {
        assert.equal(
            frontendPath('ABC', '3300', '1d17'),
            '/serve_rev/@1d17/inspector.html?ws=localhost:3300/devtools/page/ABC',
        );
    });

    it('handshake for the debugging port: no browser Origin, its own Host', () => {
        const handshake = handshakeForDevtools(
            {
                method: 'GET',
                url: '/devtools/page/ABC',
                headers: {
                    host: 'localhost:3300',
                    origin: 'http://localhost:3300',
                    upgrade: 'websocket',
                    'sec-websocket-key': 'k',
                },
            },
            '9223',
        );

        assert.ok(
            handshake.startsWith('GET /devtools/page/ABC HTTP/1.1\r\nhost: localhost:9223\r\n'),
        );
        assert.doesNotMatch(handshake, /origin/i);
        assert.ok(handshake.includes('sec-websocket-key: k\r\n'));
        assert.ok(handshake.endsWith('\r\n\r\n'));
    });

    it('revision from the page frontend URL', () => {
        const page = {
            devtoolsFrontendUrl:
                'https://devtools.example.test/serve_rev/@1d17a2/inspector.html?ws=x',
        };

        assert.equal(frontendRevision(page, {}), '1d17a2');
    });

    it('no URL: revision from WebKit-Version', () => {
        assert.equal(frontendRevision({}, { 'WebKit-Version': '537.36 (@abc123)' }), 'abc123');
    });

    it('neither: undefined, nothing to open', () => {
        assert.equal(frontendRevision({}, {}), undefined);
    });

    it('CSP <meta> is removed, the rest of the HTML stays', () => {
        const html =
            '<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="connect-src data:"></head>';

        assert.equal(stripCspMeta(html), '<head><meta charset="utf-8"></head>');
    });

    it('createFrontendLoader caches files, strips CSP from HTML, and supports custom mirror origins', async () => {
        const fetched: string[] = [];
        const load = createFrontendLoader({
            origin: 'https://devtools-mirror.corp.test/',
            fetchImpl: async (input) => {
                fetched.push(String(input));

                return new Response(
                    '<meta http-equiv="Content-Security-Policy" content="default-src none"><h1>UI</h1>',
                    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
                );
            },
        });

        assert.equal(DEFAULT_FRONTEND_ORIGIN, 'https://chrome-devtools-frontend.appspot.com');

        const first = await load('/serve_rev/@abc/inspector.html');
        const second = await load('/serve_rev/@abc/inspector.html');

        assert.equal(first.status, 200);
        assert.equal(first.body.toString('utf8'), '<h1>UI</h1>');
        assert.equal(second.body.toString('utf8'), '<h1>UI</h1>');
        assert.deepEqual(fetched, [
            'https://devtools-mirror.corp.test/serve_rev/@abc/inspector.html',
        ]);
    });

    it('reconnect after an app restart: a retired page id goes to the current page', () => {
        assert.equal(
            currentPageSocketPath('/devtools/page/OLD', [page('NEW')], anyPage),
            '/devtools/page/NEW',
        );
    });

    it('a page that still exists, no pages, or no matching page: the path stays', () => {
        const pages = [page('A'), page('B')];

        assert.equal(currentPageSocketPath('/devtools/page/B', pages, anyPage), '/devtools/page/B');
        assert.equal(
            currentPageSocketPath('/devtools/page/OLD', null, anyPage),
            '/devtools/page/OLD',
        );
        assert.equal(
            currentPageSocketPath('/devtools/page/OLD', pages, () => false),
            '/devtools/page/OLD',
        );
        assert.equal(
            currentPageSocketPath('/devtools/browser/X', pages, anyPage),
            '/devtools/browser/X',
        );
    });

    it('the link server sends "Reconnect DevTools" for a retired page to the current one', async () => {
        const upgrades: string[] = [];
        const phone = http.createServer((request, response) => {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(request.url === '/json/list' ? [page('NEW')] : {}));
        });

        phone.on('upgrade', (request, socket) => {
            upgrades.push(request.url ?? '');
            socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        });
        phone.listen(0, 'localhost');
        await once(phone, 'listening');

        const devtoolsPort = (phone.address() as net.AddressInfo).port;
        const port = await freePort();
        const link = startDevtoolsLink({ port, devtoolsPort, isTarget: anyPage, log: () => {} });

        try {
            await new Promise((resolve) => setTimeout(resolve, 50));
            const client = net.connect(port, 'localhost');

            await once(client, 'connect');
            client.write(
                [
                    'GET /devtools/page/OLD HTTP/1.1',
                    `host: localhost:${port}`,
                    `origin: http://localhost:${port}`,
                    'connection: Upgrade',
                    'upgrade: websocket',
                    'sec-websocket-version: 13',
                    'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==',
                    '',
                    '',
                ].join('\r\n'),
            );
            const [reply] = (await once(client, 'data')) as [Buffer];

            client.destroy();
            assert.match(reply.toString('latin1'), /^HTTP\/1\.1 101/);
            assert.deepEqual(upgrades, ['/devtools/page/NEW']);
        } finally {
            link.close();
            phone.close();
        }
    });

    it('the link server passes on sockets under /devtools/ only', async () => {
        const upgrades: string[] = [];
        const phone = http.createServer((_request, response) => response.end('[]'));

        phone.on('upgrade', (request, socket) => {
            upgrades.push(request.url ?? '');
            socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        });
        phone.listen(0, 'localhost');
        await once(phone, 'listening');

        const port = await freePort();
        const link = startDevtoolsLink({
            port,
            devtoolsPort: (phone.address() as net.AddressInfo).port,
            isTarget: anyPage,
            log: () => {},
        });

        try {
            await new Promise((resolve) => setTimeout(resolve, 50));
            for (const path of ['/', '/json/version', '/devtools', '/x/devtools/page/A']) {
                const client = net.connect(port, 'localhost');

                client.on('error', () => undefined);
                await once(client, 'connect');
                client.write(
                    `GET ${path} HTTP/1.1\r\nhost: localhost:${port}\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n`,
                );
                client.resume();
                await once(client, 'close');
            }
            assert.deepEqual(upgrades, []);
        } finally {
            link.close();
            phone.close();
        }
    });
});
