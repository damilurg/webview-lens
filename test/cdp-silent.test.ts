// A DevTools address that stopped answering: the socket stays open and nothing comes. Seen with a
// phone whose network dropped (test/helpers/fake-adb.ts), and how an app frozen in the background
// looks from here.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';

import { connectCdp, openCdp } from '../src/node/cdp.ts';
import { createAndroidDriver } from '../src/node/drivers/android.ts';
import { startOverride } from '../src/node/override.ts';
import { killProcessTree } from '../src/node/fs-utils.ts';
import { buildWebSocketAcceptResponse } from '../src/node/ws-server.ts';
import { sleep, withTimeout } from '../src/shared/utils.ts';
import { createFakeCdp } from './helpers/fake-cdp.ts';

const cleanups: (() => void)[] = [];

afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Accepts connections; `shakesHands`: opens the WebSocket too, and then says no more. */
const startSilentPage = async ({ shakesHands }: { shakesHands: boolean }) => {
    const sockets = new Set<net.Socket>();
    const server = http.createServer();

    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('error', () => undefined);
        socket.on('close', () => sockets.delete(socket));
    });
    server.on('upgrade', (request, socket) => {
        // Read, or its end is never noticed.
        socket.resume();
        socket.on('end', () => socket.end());
        if (!shakesHands) return;
        socket.write(buildWebSocketAcceptResponse(String(request.headers['sec-websocket-key'])));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => {
        server.close();
        for (const socket of sockets) socket.destroy();
    });

    return {
        sockets,
        url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/devtools/page/1`,
    };
};

const soon = async <T>(promise: Promise<T>, ms = 4000): Promise<T> => {
    const result = await withTimeout(promise, ms);

    if (result.timedOut) throw new Error('still waiting');

    return result.value;
};

describe('a DevTools connection that went silent', () => {
    it('close() ends the calls under way at once, `closed` settles, and a second close() changes nothing', async () => {
        const { url } = await startSilentPage({ shakesHands: true });
        const cdp = await connectCdp(url);
        const call = cdp.send('Runtime.evaluate');

        call.catch(() => undefined);
        cdp.close();
        cdp.close();
        await assert.rejects(soon(call, 200), /DevTools connection closed/);
        await soon(cdp.closed);
        cdp.close();
        await assert.rejects(cdp.send('Runtime.enable'), /DevTools connection closed/);
    });

    it('a connection that does not open ends by the time limit, with what to do', async () => {
        const { url } = await startSilentPage({ shakesHands: false });

        await assert.rejects(soon(openCdp(url, { timeoutMs: 50 })), /did not answer .* the front/);
    });

    it('a connection that does not open ends when it is cancelled, and leaves no socket', async () => {
        const { url, sockets } = await startSilentPage({ shakesHands: false });
        const stop = new AbortController();
        const opening = openCdp(url, { signal: stop.signal });

        opening.catch(() => undefined);
        while (sockets.size === 0) await sleep(5);

        const [first] = sockets;

        assert.ok(first);
        stop.abort(new Error('enough'));
        await assert.rejects(soon(opening, 500), /enough/);
        // Node may open a spare connection to the same host, and closes it after some seconds.
        for (let i = 0; i < 100 && sockets.has(first); i += 1) await sleep(10);
        assert.equal(sockets.has(first), false);
        await assert.rejects(openCdp(url, { signal: stop.signal }), /enough/);
    });

    it('an open connection closes when it is cancelled', async () => {
        const { url } = await startSilentPage({ shakesHands: true });
        const stop = new AbortController();
        const cdp = await openCdp(url, { signal: stop.signal });

        stop.abort();
        await soon(cdp.closed);
    });
});

describe('attaching that fails half way leaves no connection', () => {
    const page = {
        id: 'p1',
        type: 'page',
        url: 'https://stand.example.test/',
        title: 'Stand',
        webSocketDebuggerUrl: 'ws://fake',
    };
    /** A page whose answer to `method` is `answer`. */
    const pageWith = (method: string, answer: () => Promise<unknown>) => {
        const { cdp } = createFakeCdp();
        let closes = 0;

        return {
            closes: () => closes,
            connect: async () => ({
                ...cdp,
                send: (called: string, params?: object) =>
                    called === method ? answer() : cdp.send(called, params),
                close: () => {
                    closes += 1;
                    cdp.close();
                },
            }),
        };
    };
    const start = (connect: ReturnType<typeof pageWith>['connect']) =>
        startOverride({ page, remote: 'https://stand.example.test', local: 'http://x', connect });

    it('startOverride: a command that the page refuses', async () => {
        const { connect, closes } = pageWith('Fetch.enable', () =>
            Promise.reject(new Error('refused')),
        );

        await assert.rejects(start(connect), /refused/);
        assert.equal(closes(), 1);
    });

    it('startOverride: a page that does not answer, after 15 s', async (t) => {
        const { connect, closes } = pageWith('Runtime.enable', () => new Promise(() => undefined));

        t.mock.timers.enable({ apis: ['setTimeout'] });

        const starting = start(connect);

        starting.catch(() => undefined);
        for (let i = 0; i < 50; i += 1) await Promise.resolve();
        t.mock.timers.tick(15_000);
        await assert.rejects(starting, /did not answer .* the front/);
        assert.equal(closes(), 1);
    });

    it('startOverride: the first load of the page may take as long as the local server does', async (t) => {
        let load = (_value: unknown) => {};
        const { connect, closes } = pageWith(
            'Page.reload',
            () => new Promise((resolve) => (load = resolve)),
        );

        t.mock.timers.enable({ apis: ['setTimeout'] });

        const starting = start(connect);

        for (let i = 0; i < 50; i += 1) await Promise.resolve();
        t.mock.timers.tick(120_000);
        load({});
        await starting;
        assert.equal(closes(), 0);
    });

    it('the Android driver: a command that the page refuses', async () => {
        const { connect, closes } = pageWith('Network.enable', () =>
            Promise.reject(new Error('refused')),
        );
        const driver = createAndroidDriver({ connectCdp: connect });

        await assert.rejects(
            driver.connectInspector({ ...page, platform: 'android', debuggerUrl: 'ws://fake' }),
            /refused/,
        );
        assert.equal(closes(), 1);
    });

    it('the Android driver: a page that does not answer, after 10 s', async (t) => {
        const { connect, closes } = pageWith('Page.enable', () => new Promise(() => undefined));
        const driver = createAndroidDriver({ connectCdp: connect });

        t.mock.timers.enable({ apis: ['setTimeout'] });

        const connecting = driver.connectInspector({
            ...page,
            platform: 'android',
            debuggerUrl: 'ws://fake',
        });

        connecting.catch(() => undefined);
        for (let i = 0; i < 50; i += 1) await Promise.resolve();
        t.mock.timers.tick(10_000);
        await assert.rejects(connecting, /did not answer/);
        assert.equal(closes(), 1);
    });
});

describe('stopping a process twice', () => {
    it('one that ended by a signal is not signalled again: its number may be another program by now', () => {
        const signals: unknown[] = [];

        killProcessTree(
            {
                pid: 4242,
                exitCode: null,
                signalCode: 'SIGTERM',
                kill: (signal) => signals.push(signal) > 0,
            },
            'linux',
        );
        assert.deepEqual(signals, []);
    });
});
