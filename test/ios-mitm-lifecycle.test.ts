// The iOS proxy under a client that misbehaves or leaves, and on its way down. Real sockets on
// 127.0.0.1, a Node client in the place of the iPhone.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';

import {
    type IosMitmProxyOptions,
    parseConnectTarget,
    startIosMitmProxy,
} from '../src/node/drivers/ios/mitm-proxy.ts';
import { sleep, withTimeout } from '../src/shared/utils.ts';
import {
    connectTo,
    listen,
    openStand,
    openTunnel,
    readAll,
    requestStand,
    STAND,
    startLocalServer,
    testCa,
} from './helpers/ios-proxy.ts';

const startProxy = (options: Partial<IosMitmProxyOptions> = {}) =>
    startIosMitmProxy({
        remote: `https://${STAND}`,
        local: 'http://127.0.0.1:1',
        port: 0,
        host: '127.0.0.1',
        ca: testCa,
        logger: { request: () => undefined, error: () => undefined },
        ...options,
    });

const upgradeRequest = [
    'GET /hmr HTTP/1.1',
    `host: ${STAND}`,
    'connection: Upgrade',
    'upgrade: websocket',
    'sec-websocket-version: 13',
    'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==',
    '',
    '',
].join('\r\n');

const isClosed = async (what: Promise<unknown>, ms = 2000): Promise<boolean> =>
    !(await withTimeout(what, ms)).timedOut;

describe('iOS proxy: a clean stop', () => {
    it('close() ends with a tunnel, a kept-alive page connection and a hot reload socket open', async () => {
        const other = net.createServer((socket) => socket.on('error', () => undefined).resume());
        const local = await startLocalServer((_req, res) => res.end('page'));

        local.server.on('upgrade', (_req, socket) => {
            socket.on('error', () => undefined);
            socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        });

        const otherPort = await listen(other);
        const proxy = await startProxy({ local: local.url });

        try {
            const tunnel = await openTunnel(proxy.port, `127.0.0.1:${otherPort}`);
            const page = await openStand(proxy.port);
            const hmr = await openStand(proxy.port);

            page.write(`GET / HTTP/1.1\r\nhost: ${STAND}\r\n\r\n`);
            await once(page, 'data');
            hmr.write(upgradeRequest);
            await once(hmr, 'data');

            const gone = Promise.all([tunnel, page, hmr].map((socket) => once(socket, 'close')));

            for (const socket of [tunnel, page, hmr]) socket.resume();
            assert.ok(await isClosed(proxy.close()), 'close() did not settle');
            assert.ok(await isClosed(gone), 'the phone still has open connections');
            assert.ok(await isClosed(proxy.close()), 'a second close() did not settle');
        } finally {
            other.close();
            local.stop();
        }
    });

    it('close() cancels a request the local server has not answered', async () => {
        const local = await startLocalServer(() => undefined);
        const proxy = await startProxy({ local: local.url });

        try {
            const arrived = once(local.server, 'request');
            const page = await openStand(proxy.port);

            page.write(`GET /slow HTTP/1.1\r\nhost: ${STAND}\r\n\r\n`);

            const [request] = (await arrived) as [http.IncomingMessage];
            const cancelled = once(request.socket, 'close');

            await withTimeout(proxy.close(), 2000);
            assert.ok(await isClosed(cancelled), 'the request to the local server goes on');
        } finally {
            local.stop();
        }
    });

    it('a taken port rejects and leaves nothing behind: the next start on a free port works', async () => {
        const taken = net.createServer();
        const port = await listen(taken);

        await assert.rejects(startProxy({ port }), /EADDRINUSE/);
        taken.close();
        await once(taken, 'close');

        const proxy = await startProxy({ port });

        assert.equal(proxy.port, port);
        await proxy.close();
    });
});

describe('iOS proxy: a phone that leaves', () => {
    it('cancels the request to the local server', async () => {
        const errors: string[] = [];
        const local = await startLocalServer(() => undefined);
        const proxy = await startProxy({
            local: local.url,
            logger: { request: () => undefined, error: (line) => errors.push(line) },
        });

        try {
            const arrived = once(local.server, 'request');
            const page = await openStand(proxy.port);

            page.write(`GET /slow HTTP/1.1\r\nhost: ${STAND}\r\n\r\n`);

            const [request] = (await arrived) as [http.IncomingMessage];
            const cancelled = once(request.socket, 'close');

            page.destroy();
            assert.ok(await isClosed(cancelled), 'the request to the local server goes on');
            assert.deepEqual(errors, [], 'a page left is not a failure to report');
        } finally {
            await withTimeout(proxy.close(), 2000);
            local.stop();
        }
    });

    it('closes the plain http:// request it made for the phone', async () => {
        const origin = await startLocalServer((_req, res) => {
            res.write('first');
        });
        const proxy = await startProxy();

        try {
            const arrived = once(origin.server, 'request');
            const phone = await connectTo(proxy.port);

            phone.write(`GET ${origin.url}/endless HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);

            const [request] = (await arrived) as [http.IncomingMessage];
            const cancelled = once(request.socket, 'close');

            await once(phone, 'data');
            phone.destroy();
            assert.ok(await isClosed(cancelled), 'the request to the origin goes on');
        } finally {
            await withTimeout(proxy.close(), 2000);
            origin.stop();
        }
    });

    it('closes the other side of a tunnel', async () => {
        const other = net.createServer((socket) => socket.on('error', () => undefined).resume());
        const port = await listen(other);
        const proxy = await startProxy();

        try {
            const arrived = once(other, 'connection');
            const tunnel = await openTunnel(proxy.port, `127.0.0.1:${port}`);
            const [far] = (await arrived) as [net.Socket];
            const cancelled = once(far, 'close');

            tunnel.destroy();
            assert.ok(await isClosed(cancelled), 'the tunnel stays open to the other host');
        } finally {
            await withTimeout(proxy.close(), 2000);
            other.close();
        }
    });
});

describe('iOS proxy: answers pass through as they come', () => {
    it('an event stream reaches the page event by event', async () => {
        const local = await startLocalServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: one\n\n');
        });
        const proxy = await startProxy({ local: local.url });

        try {
            const answer = await withTimeout(requestStand(proxy.port, '/events'), 2000);

            assert.ok(!answer.timedOut, 'the answer waits for the end of the stream');
            assert.equal(answer.value.headers['content-type'], 'text/event-stream');

            const [chunk] = (await once(answer.value, 'data')) as [Buffer];

            assert.equal(chunk.toString(), 'data: one\n\n');
        } finally {
            await withTimeout(proxy.close(), 2000);
            local.stop();
        }
    });

    it('a slow phone holds the local server back instead of filling memory', async () => {
        const chunk = Buffer.alloc(64 * 1024);
        let sent = 0;
        const local = await startLocalServer((_req, res) => {
            const more = () => {
                while (sent < 256 * 1024 * 1024) {
                    sent += chunk.length;
                    if (!res.write(chunk)) {
                        res.once('drain', more);

                        return;
                    }
                }
                res.end();
            };

            more();
        });
        const proxy = await startProxy({ local: local.url });

        try {
            const page = await openStand(proxy.port);

            page.write(`GET /huge HTTP/1.1\r\nhost: ${STAND}\r\n\r\n`);
            page.pause();
            // It stops when the buffers on the way are full: the same number twice in a row.
            let before = -1;

            for (let i = 0; i < 40 && before !== sent; i += 1) {
                before = sent;
                await sleep(150);
            }
            assert.ok(sent < 64 * 1024 * 1024, `${sent} bytes left the local server unread`);
            page.destroy();
        } finally {
            await withTimeout(proxy.close(), 2000);
            local.stop();
        }
    });

    it('keeps the length, status, cookies and an empty HEAD answer', async () => {
        const local = await startLocalServer((_req, res) => {
            res.writeHead(206, {
                'content-length': '5',
                'content-range': 'bytes 0-4/10',
                'set-cookie': ['a=1', 'b=2'],
            });
            res.end('01234');
        });
        const proxy = await startProxy({ local: local.url });

        try {
            const range = await requestStand(proxy.port, '/video.mp4');

            assert.equal(range.statusCode, 206);
            assert.equal(range.headers['content-length'], '5');
            assert.equal(range.headers['content-range'], 'bytes 0-4/10');
            assert.deepEqual(range.headers['set-cookie'], ['a=1', 'b=2']);
            assert.equal((await readAll(range)).toString(), '01234');

            const head = await requestStand(proxy.port, '/video.mp4', { method: 'HEAD' });

            assert.equal(head.headers['content-length'], '5');
            assert.equal((await readAll(head)).length, 0);
        } finally {
            await withTimeout(proxy.close(), 2000);
            local.stop();
        }
    });

    it('an answer that breaks off halfway breaks off for the page too, it does not look complete', async () => {
        const local = await startLocalServer((_req, res) => {
            res.write('half');
            setTimeout(() => res.destroy(), 20);
        });
        const proxy = await startProxy({ local: local.url });

        try {
            const outcome = await requestStand(proxy.port, '/broken')
                .then(readAll)
                .then(
                    (body) => `complete: ${body.toString()}`,
                    () => 'broken',
                );

            // 502 for a page that got nothing yet is as good; a complete "half" is not.
            assert.notEqual(outcome, 'complete: half');
        } finally {
            await withTimeout(proxy.close(), 2000);
            local.stop();
        }
    });

    it('the same for a plain http:// answer', async () => {
        const origin = await startLocalServer((_req, res) => {
            res.write('half');
            setTimeout(() => res.destroy(), 20);
        });
        const proxy = await startProxy();

        try {
            const phone = await connectTo(proxy.port);
            const ended = once(phone, 'close');

            phone.write(`GET ${origin.url}/broken HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
            phone.resume();
            assert.ok(await isClosed(ended), 'the phone waits for the rest forever');
        } finally {
            await withTimeout(proxy.close(), 2000);
            origin.stop();
        }
    });
});

describe('iOS proxy: a malformed request', () => {
    it('reads no port above 65535 in an IPv6 CONNECT', () => {
        assert.equal(parseConnectTarget('[::1]:99999'), null);
        assert.equal(parseConnectTarget('[::1]:0'), null);
        assert.deepEqual(parseConnectTarget('[::1]'), { host: '::1', port: 443 });
    });

    for (const [name, request] of [
        ['a port that does not exist', 'CONNECT [::1]:99999 HTTP/1.1\r\nhost: x\r\n\r\n'],
        ['an address that is not one', 'GET http://[ HTTP/1.1\r\nhost: x\r\n\r\n'],
        ['a Host header that is not one', 'GET / HTTP/1.1\r\nhost: [\r\n\r\n'],
    ] as const) {
        it(`${name}: 400, and the proxy goes on`, async () => {
            const proxy = await startProxy();

            try {
                const phone = await connectTo(proxy.port);

                phone.write(request);

                const [answer] = (await once(phone, 'data')) as [Buffer];

                assert.match(answer.toString('latin1'), /^HTTP\/1\.1 400/);
                phone.destroy();

                const next = await connectTo(proxy.port);

                next.write('GET / HTTP/1.1\r\nhost: x\r\n\r\n');

                const [page] = (await once(next, 'data')) as [Buffer];

                assert.match(page.toString('latin1'), /^HTTP\/1\.1 200/);
                next.destroy();
            } finally {
                await withTimeout(proxy.close(), 2000);
            }
        });
    }

    it('a hot reload address that is not one closes that socket only', async () => {
        const local = await startLocalServer((_req, res) => res.end('page'));
        const proxy = await startProxy({ local: local.url });

        try {
            const hmr = await openStand(proxy.port);
            const ended = once(hmr, 'close');

            hmr.write(upgradeRequest.replace('/hmr', '*<'));
            hmr.resume();
            assert.ok(await isClosed(ended));
            assert.equal((await requestStand(proxy.port, '/')).statusCode, 200);
        } finally {
            await withTimeout(proxy.close(), 2000);
            local.stop();
        }
    });
});
