// The local servers behind http://localhost:3300 (Android and iOS) when a tab misbehaves, and on
// their way down. Real sockets on localhost, stand-ins for the phone.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

import {
    type DevtoolsHttpServerOptions,
    startDevtoolsHttpServer,
} from '../src/node/devtools-frontend.ts';
import { startIosDevtoolsLink } from '../src/node/drivers/ios/devtools-bridge.ts';
import { buildWebSocketAcceptResponse, encodeWsFrame } from '../src/node/ws-server.ts';
import { sleep, withTimeout } from '../src/shared/utils.ts';

const freePort = async (): Promise<number> => {
    const server = net.createServer().listen(0, 'localhost');

    await once(server, 'listening');

    const { port } = server.address() as AddressInfo;

    server.close();
    await once(server, 'close');

    return port;
};

const connectTab = async (port: number): Promise<net.Socket> => {
    const tab = net.connect(port, 'localhost');

    tab.on('error', () => undefined);
    await once(tab, 'connect');

    return tab;
};

const upgrade = (path: string, { host = 'localhost', origin = '' } = {}): string =>
    [
        `GET ${path} HTTP/1.1`,
        `host: ${host}`,
        ...(origin ? [`origin: ${origin}`] : []),
        'connection: Upgrade',
        'upgrade: websocket',
        'sec-websocket-version: 13',
        'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==',
        '',
        '',
    ].join('\r\n');

const start = async () => {
    const port = await freePort();
    const lines: string[] = [];
    const link = startDevtoolsHttpServer({
        port,
        label: 'DevTools link',
        waitingPage: 'waiting',
        resolveRedirectPath: async () => undefined,
        onUpgrade: (_request, socket) => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        },
        log: (line) => lines.push(line),
    });

    await sleep(50);

    return { port, link, lines };
};

describe('DevTools server', () => {
    it('close() closes an open DevTools tab, which would keep the process running', async () => {
        const { port, link } = await start();
        const tab = await connectTab(port);

        tab.write(upgrade('/devtools/page/A'));
        await once(tab, 'data');

        const closed = once(tab, 'close');

        tab.resume();
        link.close();
        assert.ok(!(await withTimeout(closed, 1000)).timedOut, 'the tab is still connected');
    });

    it('answers 400 to an address that is not one, and goes on', async () => {
        const { port, link } = await start();

        try {
            const tab = await connectTab(port);

            tab.write('GET //[ HTTP/1.1\r\nhost: localhost\r\n\r\n');

            const [answer] = (await once(tab, 'data')) as [Buffer];

            assert.match(answer.toString('latin1'), /^HTTP\/1\.1 400/);
            assert.equal((await fetch(link.url)).status, 200);
            tab.destroy();
        } finally {
            link.close();
        }
    });
});

describe('DevTools server: its own pages', () => {
    const serve = async (options: Partial<DevtoolsHttpServerOptions>) => {
        const port = await freePort();
        const lines: string[] = [];
        const link = startDevtoolsHttpServer({
            port,
            label: 'DevTools link',
            waitingPage: 'waiting',
            resolveRedirectPath: async () => undefined,
            onUpgrade: (_request, socket) => socket.destroy(),
            log: (line) => lines.push(line),
            ...options,
        });

        await sleep(50);

        return { port, link, lines };
    };

    it('waits for a page, then sends the tab to it, and does not let the browser keep that', async () => {
        let at: string | undefined;
        const { link } = await serve({ resolveRedirectPath: async () => at });

        try {
            const waiting = await fetch(link.url);

            assert.deepEqual([waiting.status, await waiting.text()], [200, 'waiting']);
            assert.match(waiting.headers.get('content-type') ?? '', /^text\/html/);
            at = '/serve_rev/@abc/inspector.html?ws=1';

            const found = await fetch(link.url, { redirect: 'manual' });

            assert.deepEqual([found.status, found.headers.get('location')], [302, at]);
            assert.equal(found.headers.get('cache-control'), 'no-store');
        } finally {
            link.close();
        }
    });

    it('serves only the files of DevTools; a phone or a mirror that fails is 502, and it goes on', async () => {
        const asked: string[] = [];
        const { link } = await serve({
            loadFrontendFile: async (pathname) => {
                asked.push(pathname);
                if (pathname.endsWith('.js')) throw new Error('the mirror is down');

                return { status: 404, type: 'text/plain', body: Buffer.from('no such file') };
            },
            resolveRedirectPath: async () => {
                throw new Error('the phone is gone');
            },
        });

        try {
            const missing = await fetch(`${link.url}/serve_rev/@abc/x.css`);
            const broken = await fetch(`${link.url}/serve_rev/@abc/x.js`);
            const other = await fetch(`${link.url}/etc/passwd`);

            assert.deepEqual([missing.status, await missing.text()], [404, 'no such file']);
            assert.deepEqual(
                [broken.status, await broken.text()],
                [502, 'DevTools link unavailable: the mirror is down'],
            );
            assert.deepEqual(
                [other.status, await other.text()],
                [502, 'DevTools link unavailable: the phone is gone'],
            );
            assert.deepEqual(asked, ['/serve_rev/@abc/x.css', '/serve_rev/@abc/x.js']);
        } finally {
            link.close();
        }
    });

    it('says that its port is taken', async () => {
        const first = await serve({});
        const second = await serve({ port: first.port });

        first.link.close();
        second.link.close();
        assert.deepEqual(first.lines, []);
        assert.deepEqual(second.lines, [
            `DevTools link on :${first.port} did not start: EADDRINUSE`,
        ]);
    });
});

describe('DevTools server: a site open in the same browser is not DevTools', () => {
    const answerTo = async (port: number, headers: { host?: string; origin?: string }) => {
        const tab = await connectTab(port);

        tab.write(upgrade('/devtools/page/A', headers));

        const [answer] = (await once(tab, 'data')) as [Buffer];

        tab.destroy();

        return answer.toString('latin1').split('\r\n')[0];
    };

    it('refuses the socket to other origins, among them a page of another local server', async () => {
        const { port, link, lines } = await start();
        const host = `localhost:${port}`;

        try {
            for (const origin of [
                'https://evil.example.test',
                `http://evil.example.test:${port}`,
                `http://localhost.evil.example.test:${port}`,
                `https://localhost:${port}`,
                'http://localhost:1',
                'http://localhost',
                'null',
                'file://',
            ]) {
                assert.match((await answerTo(port, { host, origin })) ?? '', / 403 /, origin);
            }
            assert.match(lines[0] ?? '', /refused https:\/\/evil\.example\.test/);
        } finally {
            link.close();
        }
    });

    it('keeps its own tab at any name of this computer, chrome://inspect and scripts', async () => {
        const { port, link, lines } = await start();
        const host = `localhost:${port}`;

        try {
            for (const headers of [
                { host, origin: `http://localhost:${port}` },
                { host, origin: `http://127.0.0.1:${port}` },
                { host: `127.0.0.1:${port}`, origin: `http://localhost:${port}` },
                { host: `[::1]:${port}`, origin: `http://[::1]:${port}` },
                { host, origin: 'devtools://devtools' },
                { host },
            ]) {
                assert.match((await answerTo(port, headers)) ?? '', / 101 /, headers.origin);
            }
            assert.deepEqual(lines, []);
        } finally {
            link.close();
        }
    });

    it('refuses a name that only points here (DNS rebinding), for pages and for the socket', async () => {
        const { port, link } = await start();
        const get = (host: string): Promise<number | undefined> =>
            new Promise((resolve, reject) => {
                http.get(
                    { host: 'localhost', port, path: '/', headers: { host }, agent: false },
                    (res) => {
                        res.resume();
                        resolve(res.statusCode);
                    },
                ).on('error', reject);
            });

        try {
            const evil = `evil.example.test:${port}`;

            assert.equal(await get(evil), 403);
            assert.equal(await get('localhost.evil.example.test'), 403);
            assert.equal(await get(`localhost:${port}`), 200);
            assert.equal(await get(`127.0.0.1:${port}`), 200);
            assert.match(
                (await answerTo(port, { host: evil, origin: `http://${evil}` })) ?? '',
                / 403 /,
            );
        } finally {
            link.close();
        }
    });
});

describe('iOS DevTools bridge', () => {
    it('opens no page but the one it sent the tab to', async () => {
        const phone = http.createServer();
        let opened = 0;

        phone.on('upgrade', (_request, socket) => {
            opened += 1;
            socket.destroy();
        });
        phone.listen(0, '127.0.0.1');
        await once(phone, 'listening');

        const port = await freePort();
        const link = startIosDevtoolsLink({
            port,
            log: () => undefined,
            resolveTarget: async () => ({
                id: 'P',
                platform: 'ios',
                type: 'page',
                title: 'Page',
                url: 'https://stand.example.test/',
                debuggerUrl: `ws://127.0.0.1:${(phone.address() as AddressInfo).port}/devtools/page/1`,
            }),
        });
        const isClosed = async (path: string) => {
            const tab = await connectTab(port);
            const closed = once(tab, 'close');

            tab.resume();
            tab.write(upgrade(path));

            const answer = await withTimeout(closed, 2000);

            tab.destroy();

            return !answer.timedOut;
        };

        try {
            await sleep(50);
            // Nobody has opened http://localhost:<port> yet: there is no page to give.
            assert.ok(await isClosed('/devtools/page/P'));
            await fetch(link.url, { redirect: 'manual' });
            for (const path of ['/devtools/page/Q', '/devtools/page/', '/devtools/browser', '/']) {
                assert.ok(await isClosed(path), path);
            }
            assert.equal(opened, 0);
        } finally {
            link.close();
            phone.close();
        }
    });

    it('closes a tab that does not read instead of keeping everything the page sends', async () => {
        const phone = http.createServer();
        const pages = new Set<net.Socket>();

        phone.on('upgrade', (request, socket) => {
            assert.ok(socket instanceof net.Socket);
            pages.add(socket);
            socket.on('error', () => undefined);
            socket.write(
                buildWebSocketAcceptResponse(String(request.headers['sec-websocket-key'])),
            );
        });
        phone.listen(0, '127.0.0.1');
        await once(phone, 'listening');

        const lines: string[] = [];
        const port = await freePort();
        const link = startIosDevtoolsLink({
            port,
            log: (line) => lines.push(line),
            resolveTarget: async () => ({
                id: 'P',
                platform: 'ios',
                type: 'page',
                title: 'Page',
                url: 'https://stand.example.test/',
                debuggerUrl: `ws://127.0.0.1:${(phone.address() as AddressInfo).port}/devtools/page/1`,
            }),
        });

        try {
            await sleep(50);
            await fetch(link.url, { redirect: 'manual' });

            const tab = await connectTab(port);

            tab.write(upgrade('/devtools/page/P'));
            await once(tab, 'data');
            tab.pause();

            const [page] = pages;

            assert.ok(page);

            const frame = encodeWsFrame(
                JSON.stringify({
                    method: 'Network.dataReceived',
                    params: { requestId: '1', text: 'x'.repeat(4 * 1024 * 1024) },
                }),
            );

            for (let sent = 0; sent < 40 && lines.length === 0; sent += 1) {
                page.write(frame);
                await sleep(20);
            }
            assert.match(lines.join('\n'), /tab does not read/);

            const closed = once(tab, 'close');

            tab.resume();
            assert.ok(!(await withTimeout(closed, 2000)).timedOut, 'the tab stays connected');
            tab.destroy();
        } finally {
            link.close();
            for (const socket of pages) socket.destroy();
            phone.close();
        }
    });
});
