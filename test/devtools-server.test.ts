// The local servers behind http://localhost:3300 (Android and iOS) when a tab misbehaves, and on
// their way down. Real sockets on localhost, stand-ins for the phone.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

import { startDevtoolsHttpServer } from '../src/node/devtools-frontend.ts';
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

const upgrade = (path: string): string =>
    [
        `GET ${path} HTTP/1.1`,
        'host: localhost',
        'connection: Upgrade',
        'upgrade: websocket',
        'sec-websocket-version: 13',
        'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==',
        '',
        '',
    ].join('\r\n');

const start = async () => {
    const port = await freePort();
    const link = startDevtoolsHttpServer({
        port,
        label: 'DevTools link',
        waitingPage: 'waiting',
        resolveRedirectPath: async () => undefined,
        onUpgrade: (_request, socket) => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        },
        log: () => undefined,
    });

    await sleep(50);

    return { port, link };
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

describe('iOS DevTools bridge', () => {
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
