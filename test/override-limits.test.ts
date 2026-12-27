// `dev` on Android: what the bridge between the page and the local server holds at once, and what it
// lets go of. A fake page over CDP, a real WebSocket server.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

import { type OverrideOptions, startOverride } from '../src/node/override.ts';
import { buildWebSocketAcceptResponse, encodeWsFrame } from '../src/node/ws-server.ts';
import { sleep } from '../src/shared/utils.ts';
import { createFakeCdp } from './helpers/fake-cdp.ts';

const STAND = 'https://stand.example.test';

/** A dev server that only upgrades; its open sockets, oldest first. */
const startHmrServer = async () => {
    const server = http.createServer();
    const open = new Set<net.Socket>();

    server.on('upgrade', (request, socket) => {
        if (!(socket instanceof net.Socket)) return;
        open.add(socket);
        socket.on('error', () => undefined);
        // The other side closes with a frame and waits for the answer: closing at once will do.
        socket.on('data', () => socket.destroy());
        socket.on('close', () => open.delete(socket));
        socket.write(buildWebSocketAcceptResponse(String(request.headers['sec-websocket-key'])));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    return {
        open,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        stop: () => {
            server.close();
            for (const socket of open) socket.destroy();
        },
    };
};

const start = async (options: Partial<OverrideOptions>) => {
    const fake = createFakeCdp();
    const errors: string[] = [];
    const session = await startOverride({
        page: {
            id: 'p1',
            type: 'page',
            url: `${STAND}/`,
            title: 'Stand',
            webSocketDebuggerUrl: 'ws://fake',
        },
        remote: STAND,
        local: 'http://127.0.0.1:1',
        connect: async () => fake.cdp,
        logger: { request: () => undefined, error: (line) => errors.push(line) },
        ...options,
    });

    return {
        fake,
        errors,
        session,
        openSocket: (sid: number) =>
            fake.emit('Runtime.bindingCalled', {
                name: '__webviewLensWsSend',
                payload: JSON.stringify({ sid, type: 'open', url: `${STAND}/hmr` }),
            }),
        told: (sid: number, type: string) =>
            fake.calls.filter(({ params }) =>
                String((params as { expression?: string }).expression).includes(
                    `(${sid}, "${type}"`,
                ),
            ).length,
    };
};

const until = async (what: () => boolean, message: string): Promise<void> => {
    for (let i = 0; i < 150 && !what(); i += 1) await sleep(20);
    assert.ok(what(), message);
};

describe('dev on Android: hot reload sockets', () => {
    it('a page loaded again leaves no socket of the page before, and gets no message twice', async () => {
        const server = await startHmrServer();
        const { fake, openSocket, told, session } = await start({ local: server.url });

        try {
            openSocket(1);
            openSocket(2);
            await until(() => told(1, 'open') === 1 && told(2, 'open') === 1, 'both sockets open');

            fake.emit('Runtime.executionContextsCleared', {});
            openSocket(1);
            await until(() => told(1, 'open') === 2, 'the new page has its socket');
            await until(() => server.open.size === 1, `${server.open.size} sockets are open`);
            for (const socket of server.open) socket.write(encodeWsFrame('update'));
            await until(() => told(1, 'message') === 1, 'the update arrives');
            await sleep(50);
            assert.equal(told(1, 'message'), 1);
            assert.equal(told(1, 'close'), 0, 'the old socket closed the new one');
        } finally {
            session.close();
            server.stop();
        }
    });

    it('refuses the 65th socket of a page', async () => {
        const server = await startHmrServer();
        const { openSocket, told, errors, session } = await start({ local: server.url });

        try {
            for (let sid = 1; sid <= 65; sid += 1) openSocket(sid);
            await until(() => told(65, 'close') === 1, 'the page is told');
            await until(() => server.open.size === 64, `${server.open.size} sockets are open`);
            assert.match(errors.join('\n'), /has 64 open/);
        } finally {
            session.close();
            server.stop();
        }
    });

    it('closes the socket when the page takes no messages (a screen that is off)', async () => {
        const server = await startHmrServer();
        const { fake, openSocket, told, errors, session } = await start({ local: server.url });

        try {
            openSocket(1);
            await until(() => told(1, 'open') === 1, 'the socket opens');

            const { send } = fake.cdp;

            fake.cdp.send = (method, params) => {
                void send(method, params);

                return new Promise(() => undefined);
            };

            const [socket] = server.open;
            const frame = encodeWsFrame('x'.repeat(8 * 1024 * 1024));

            for (let i = 0; i < 8; i += 1) socket?.write(frame);
            await until(() => server.open.size === 0, 'the socket stays open');
            assert.match(errors.join('\n'), /does not take its messages/);
            assert.ok(told(1, 'message') < 8);
        } finally {
            session.close();
            server.stop();
        }
    });
});

describe('dev on Android: answers of the local server', () => {
    const pause = (requestId: string, path: string) => ({
        requestId,
        request: { url: `${STAND}${path}`, method: 'GET', headers: {} },
    });

    it('an answer longer than the DevTools connection carries fails alone, with the way out', async () => {
        let cancelled = false;
        const { fake, errors, session } = await start({
            fetchImpl: async () =>
                new Response(
                    new ReadableStream<Uint8Array>({
                        pull: (controller) => controller.enqueue(new Uint8Array(4 * 1024 * 1024)),
                        cancel: () => {
                            cancelled = true;
                        },
                    }),
                ),
        });

        fake.emit('Fetch.requestPaused', pause('r1', '/endless.bin?token=secret'));
        await fake.waitForCall('Fetch.failRequest', 5000);
        assert.ok(cancelled, 'the rest is still downloaded');
        assert.match(errors.join('\n'), /\/endless\.bin: .*64 MiB.*--bypass \/endless\.bin$/);
        session.close();
    });

    it('a page that is gone cancels its requests, without an error in the terminal', async () => {
        let signal: AbortSignal | null | undefined;
        const { fake, errors, session } = await start({
            fetchImpl: (_input, init) => {
                signal = init?.signal;

                return new Promise((_resolve, reject) => {
                    signal?.addEventListener('abort', () => reject(new Error('aborted')));
                });
            },
        });

        fake.emit('Fetch.requestPaused', pause('r1', '/slow'));
        await until(() => signal !== undefined, 'the request goes to the local server');
        session.close();
        await until(() => signal?.aborted === true, 'the request goes on');
        await sleep(20);
        assert.deepEqual(errors, []);
    });
});
