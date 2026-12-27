// The limits of the iOS proxy, made small enough to reach in a test. Real sockets on 127.0.0.1, a
// Node client in the place of the iPhone.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';

import { PROXY_LIMITS, type ProxyLimits } from '../src/node/drivers/ios/mitm-limits.ts';
import { startLimitedProxy } from '../src/node/drivers/ios/mitm-proxy.ts';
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

const start = async (limits: Partial<ProxyLimits>, handler: http.RequestListener) => {
    const local = await startLocalServer(handler);
    const errors: string[] = [];
    const proxy = await startLimitedProxy(
        {
            remote: `https://${STAND}`,
            local: local.url,
            port: 0,
            host: '127.0.0.1',
            ca: testCa,
            logger: { request: () => undefined, error: (line) => errors.push(line) },
        },
        { ...PROXY_LIMITS, ...limits },
    );

    return {
        proxy,
        local,
        errors,
        stop: async () => {
            local.stop();
            assert.ok(!(await withTimeout(proxy.close(), 2000)).timedOut, 'close() did not settle');
        },
    };
};

const upgrade = `GET /hmr HTTP/1.1\r\nhost: ${STAND}\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n`;

const echo: http.RequestListener = (req, res) => {
    let size = 0;

    req.on('data', (chunk: Buffer) => (size += chunk.length));
    req.on('end', () => res.end(String(size)));
};

const closesWithin = async (socket: net.Socket, ms: number): Promise<boolean> => {
    socket.resume();

    return !(await withTimeout(once(socket, 'close'), ms)).timedOut;
};

describe('iOS proxy limits: request bodies', () => {
    it('a body up to the limit passes, a longer one gets 413 and never reaches the local server', async () => {
        let requests = 0;
        const { proxy, errors, stop } = await start({ bodyBytes: 100_000 }, (req, res) => {
            requests += 1;
            echo(req, res);
        });

        try {
            const fits = await requestStand(proxy.port, '/upload', {
                method: 'POST',
                body: Buffer.alloc(100_000),
            });

            assert.equal((await readAll(fits)).toString(), '100000');

            const announced = await requestStand(proxy.port, '/upload', {
                method: 'POST',
                headers: { 'content-length': '100001' },
                body: Buffer.alloc(100_001),
            });
            const chunked = await requestStand(proxy.port, '/upload', {
                method: 'POST',
                headers: { 'transfer-encoding': 'chunked' },
                body: Buffer.alloc(100_001),
            });

            assert.equal(announced.statusCode, 413);
            assert.equal(chunked.statusCode, 413);
            assert.equal(requests, 1);
            assert.equal(errors.length, 1, 'the same limit is said once a minute');
            assert.match(errors[0] ?? '', /413: a request body is over/);
        } finally {
            await stop();
        }
    });

    it('an upload that asks first (Expect: 100-continue) goes through', async () => {
        const { proxy, stop } = await start({}, echo);

        try {
            const answer = await requestStand(proxy.port, '/upload', {
                method: 'POST',
                headers: { expect: '100-continue' },
                body: Buffer.alloc(100_000),
            });

            assert.equal((await readAll(answer)).toString(), '100000');
        } finally {
            await stop();
        }
    });

    it('bodies that do not fit together get 503; the room comes back when they are gone', async () => {
        const { proxy, stop } = await start({ bodyBytes: 80_000, totalBodyBytes: 100_000 }, echo);

        try {
            const holding = await openStand(proxy.port);

            holding.write(`POST /slow HTTP/1.1\r\nhost: ${STAND}\r\ncontent-length: 80000\r\n\r\n`);
            holding.write(Buffer.alloc(70_000));
            await sleep(100);

            const post = () =>
                requestStand(proxy.port, '/upload', { method: 'POST', body: Buffer.alloc(60_000) });

            assert.equal((await post()).statusCode, 503);
            // The phone gives the first upload up: what it had sent is forgotten.
            holding.destroy();
            await sleep(100);
            assert.equal((await post()).statusCode, 200);
            assert.equal((await post()).statusCode, 200);
        } finally {
            await stop();
        }
    });
});

describe('iOS proxy limits: the numbers', () => {
    it('are those of the iOS guide (docs/ios.md)', () => {
        const MIB = 1024 * 1024;

        assert.deepEqual(PROXY_LIMITS, {
            connections: 1024,
            clientConnections: 768,
            clientBurst: 1000,
            clientBurstMs: 10_000,
            requests: 256,
            clientRequests: 192,
            bodyBytes: 256 * MIB,
            totalBodyBytes: 512 * MIB,
            approvalMs: 60_000,
            firstRequestMs: 60_000,
            connectMs: 15_000,
            httpIdleMs: 600_000,
            tunnelIdleMs: 3_600_000,
            keepAliveMs: 300_000,
        });
    });
});

describe('iOS proxy limits: what an upload leaves behind', () => {
    it('a body over the limit by its announced length is refused before it is sent', async () => {
        const { proxy, stop } = await start({ bodyBytes: 100_000 }, echo);

        try {
            const phone = await openStand(proxy.port);

            phone.write(
                `POST /upload HTTP/1.1\r\nhost: ${STAND}\r\ncontent-length: 100001\r\n\r\n`,
            );

            const answer = await withTimeout(once(phone, 'data'), 2000);

            assert.ok(!answer.timedOut, 'the proxy waits for a body that it is not going to take');
            assert.match(String(answer.value[0]), /^HTTP\/1\.1 413 /);
            phone.destroy();
        } finally {
            await stop();
        }
    });

    it('bodies that were refused hold no memory of the others', async () => {
        const { proxy, stop } = await start({ bodyBytes: 50_000, totalBodyBytes: 90_000 }, echo);
        const post = (bytes: number) =>
            requestStand(proxy.port, '/upload', {
                method: 'POST',
                headers: { 'transfer-encoding': 'chunked' },
                body: Buffer.alloc(bytes),
            });

        try {
            for (let i = 0; i < 4; i += 1) assert.equal((await post(60_000)).statusCode, 413);
            assert.equal((await readAll(await post(50_000))).toString(), '50000');
        } finally {
            await stop();
        }
    });

    it('phones that leave in the middle of an upload do not use up the requests', async () => {
        const { proxy, stop } = await start({ requests: 2, clientRequests: 2 }, echo);

        try {
            for (let i = 0; i < 3; i += 1) {
                const phone = await openStand(proxy.port);

                phone.write(
                    `POST /slow HTTP/1.1\r\nhost: ${STAND}\r\ncontent-length: 80000\r\n\r\n`,
                );
                phone.write(Buffer.alloc(1000));
                await sleep(50);
                phone.destroy();
                await sleep(50);
            }
            assert.equal((await requestStand(proxy.port, '/')).statusCode, 200);
        } finally {
            await stop();
        }
    });

    it('uploads to a local server that is down hold nothing after their error', async () => {
        const { proxy, local, errors, stop } = await start(
            { bodyBytes: 80_000, totalBodyBytes: 100_000, requests: 1, clientRequests: 1 },
            echo,
        );

        local.stop();
        try {
            for (let i = 0; i < 3; i += 1) {
                const answer = await requestStand(proxy.port, '/upload', {
                    method: 'POST',
                    body: Buffer.alloc(60_000),
                });

                assert.equal(answer.statusCode, 502);
                assert.equal(String(await readAll(answer)), 'webview-lens local proxy error');
            }
            assert.match(errors[0] ?? '', /MITM FAIL POST \/upload: .*ECONNREFUSED/);
        } finally {
            await stop();
        }
    });

    it('a whole body counts until the local server has answered, also after many others', async () => {
        const waiting: http.ServerResponse[] = [];
        const { proxy, stop } = await start(
            { bodyBytes: 80_000, totalBodyBytes: 100_000 },
            (req, res) => {
                req.resume();
                req.on('end', () => {
                    if (req.url === '/quick') {
                        res.end();

                        return;
                    }
                    waiting.push(res);
                });
            },
        );
        const post = (path = '/upload') =>
            requestStand(proxy.port, path, { method: 'POST', body: Buffer.alloc(60_000) });

        try {
            // Each of these gives back what it took, and no more than that.
            for (let i = 0; i < 3; i += 1) assert.equal((await post('/quick')).statusCode, 200);

            const first = post();

            for (let i = 0; i < 100 && waiting.length === 0; i += 1) await sleep(10);
            assert.equal(waiting.length, 1);

            const second = await withTimeout(post(), 2000);

            assert.equal(second.timedOut ? 'taken' : second.value.statusCode, 503);
            waiting[0]?.end('done');
            assert.equal((await first).statusCode, 200);
        } finally {
            await stop();
        }
    });
});

describe('iOS proxy limits: connections and requests', () => {
    it('refuses the connection over the limit, and takes a new one when one is closed', async () => {
        const { proxy, errors, stop } = await start({ connections: 2 }, echo);

        try {
            const first = await connectTo(proxy.port);
            const second = await connectTo(proxy.port);

            assert.ok(await closesWithin(await connectTo(proxy.port), 1000));
            assert.match(errors[0] ?? '', /refused a connection: 2 are open already/);
            first.destroy();
            await sleep(50);
            assert.equal(await closesWithin(await connectTo(proxy.port), 200), false);
            second.destroy();
        } finally {
            await stop();
        }
    });

    it('answers 503 over the number of requests at once', async () => {
        const waiting: http.ServerResponse[] = [];
        const { proxy, stop } = await start({ requests: 2 }, (req, res) => {
            if (req.url === '/slow') {
                waiting.push(res);

                return;
            }
            res.end('quick');
        });

        try {
            const slow = [1, 2].map(() => requestStand(proxy.port, '/slow'));

            while (waiting.length < 2) await sleep(10);
            assert.equal((await requestStand(proxy.port, '/quick')).statusCode, 503);
            for (const res of waiting) res.end('done');
            await Promise.all(slow.map(async (answer) => readAll(await answer)));
            assert.equal((await requestStand(proxy.port, '/quick')).statusCode, 200);
        } finally {
            await stop();
        }
    });
});

describe('iOS proxy limits: time', () => {
    it('closes a connection that never finishes its handshake or its first request', async () => {
        const { proxy, stop } = await start({ firstRequestMs: 200 }, echo);

        try {
            const noHandshake = await openTunnel(proxy.port, `${STAND}:443`);

            assert.ok(await closesWithin(noHandshake, 1500));

            const halfRequest = await openStand(proxy.port);

            halfRequest.write('GET / HTTP/1.1\r\nhost:');
            assert.ok(await closesWithin(halfRequest, 1500));
        } finally {
            await stop();
        }
    });

    it('a request that takes longer than that is not cut', async () => {
        const { proxy, stop } = await start({ firstRequestMs: 200 }, (_req, res) => {
            setTimeout(() => res.end('compiled'), 500);
        });

        try {
            const answer = await requestStand(proxy.port, '/');

            assert.equal((await readAll(answer)).toString(), 'compiled');
        } finally {
            await stop();
        }
    });

    it('closes an idle tunnel, keeps a busy one and a silent hot reload socket', async () => {
        const other = net.createServer((socket) => socket.on('error', () => undefined).resume());
        const otherPort = await listen(other);
        const { proxy, local, stop } = await start({ tunnelIdleMs: 300, httpIdleMs: 300 }, echo);

        local.server.on('upgrade', (_req, socket) => {
            socket.on('error', () => undefined);
            socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        });

        try {
            const idle = await openTunnel(proxy.port, `127.0.0.1:${otherPort}`);
            const busy = await openTunnel(proxy.port, `127.0.0.1:${otherPort}`);
            const hmr = await openStand(proxy.port);

            hmr.write(upgrade);
            await once(hmr, 'data');

            const beat = setInterval(() => busy.write('.'), 50);

            try {
                assert.ok(await closesWithin(idle, 1500), 'the idle tunnel stays');
                assert.equal(await closesWithin(busy, 600), false, 'the busy tunnel was closed');
                assert.equal(await closesWithin(hmr, 10), false, 'hot reload was closed');
            } finally {
                clearInterval(beat);
            }
        } finally {
            await stop();
            other.close();
        }
    });

    it('gives up on a server that takes the connection and never answers', async () => {
        const silent = net.createServer((socket) => socket.on('error', () => undefined).resume());
        const port = await listen(silent);
        const proxy = await startLimitedProxy(
            {
                remote: `https://${STAND}`,
                local: `https://127.0.0.1:${port}`,
                port: 0,
                host: '127.0.0.1',
                ca: testCa,
                logger: { request: () => undefined, error: () => undefined },
            },
            { ...PROXY_LIMITS, connectMs: 200 },
        );

        try {
            const hmr = await openStand(proxy.port);

            hmr.write(upgrade);
            assert.ok(await closesWithin(hmr, 1500));
        } finally {
            await withTimeout(proxy.close(), 2000);
            silent.close();
        }
    });
});

describe('iOS proxy under load', () => {
    it('hundreds of phones that come, break off and stay: it answers all the while and stops at once', async () => {
        const { proxy, local, stop } = await start(
            { connections: 120, requests: 60, bodyBytes: 200_000, totalBodyBytes: 2_000_000 },
            (req, res) => {
                if (req.url === '/endless') {
                    const beat = setInterval(() => res.write(Buffer.alloc(16_384)), 2);

                    res.on('close', () => clearInterval(beat));

                    return;
                }
                echo(req, res);
            },
        );
        const outcomes = { answered: 0, refused: 0 };
        const visit = async (n: number) => {
            try {
                if (n % 4 === 0) {
                    const page = await openStand(proxy.port);

                    page.write(`GET /endless HTTP/1.1\r\nhost: ${STAND}\r\n\r\n`);
                    await sleep(n % 50);
                    page.destroy();
                    outcomes.answered += 1;

                    return;
                }
                if (n % 4 === 1) {
                    const phone = await connectTo(proxy.port);

                    phone.write('CONNECT ');
                    await sleep(n % 30);
                    phone.destroy();
                    outcomes.answered += 1;

                    return;
                }

                const answer = await requestStand(proxy.port, '/upload', {
                    method: 'POST',
                    body: Buffer.alloc(n % 4 === 2 ? 150_000 : 250_000),
                });

                await readAll(answer);
                outcomes.answered += 1;
            } catch {
                outcomes.refused += 1;
            }
        };

        for (let round = 0; round < 4; round += 1) {
            const visits = Array.from({ length: 150 }, (_, n) => withTimeout(visit(n), 8000));
            const done = await Promise.all(visits);

            assert.ok(
                done.every((one) => !one.timedOut),
                'a phone was left without an answer',
            );
        }
        assert.ok(outcomes.answered > 0);

        // Nothing is left behind: the limits are free again and the local server is alone.
        await sleep(200);

        const page = await requestStand(proxy.port, '/', { method: 'POST', body: Buffer.alloc(9) });

        assert.equal((await readAll(page)).toString(), '9');
        await stop();
        assert.equal(
            await new Promise((resolve) => local.server.getConnections((_, n) => resolve(n))),
            0,
        );
    });
});
