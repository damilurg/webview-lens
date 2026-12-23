// `dev --transport wifi` as a person runs it: the real CLI in its own process, a script in the place
// of adb and a WebView that speaks the DevTools protocol. The network drops the way it was recorded:
// adb notices nothing, the sockets stay open and nobody answers (see test/helpers/fake-adb.ts).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
    buildWebSocketAcceptResponse,
    decodeWsFrames,
    encodeWsFrame,
} from '../../src/node/ws-server.ts';
import { sleep } from '../../src/shared/utils.ts';
import { addressOf, createFakeAdb, createFakePhone, HANGS } from '../helpers/fake-adb.ts';

const CLI_PATH = path.resolve(import.meta.dirname, '../../src/cli.ts');
const STAND = 'https://stand.example.test';

/** Passes the arguments to the test process, and waits as long as the answer takes. */
const ADB = `#!${process.execPath}
fetch(process.env.FAKE_ADB, { method: 'POST', body: JSON.stringify(process.argv.slice(2)) })
    .then(async (response) => {
        process.stdout.write(await response.text());
        process.exitCode = response.ok ? 0 : 1;
    });
`;

const listen = async (server: net.Server, port = 0): Promise<number> => {
    server.listen(port, 'localhost');
    await once(server, 'listening');

    return (server.address() as AddressInfo).port;
};

const freePort = async (): Promise<number> => {
    const server = net.createServer();
    const port = await listen(server);

    server.close();
    await once(server, 'close');

    return port;
};

/** The DevTools socket of a WebView: on a reload the page asks for its document again. */
const createWebView = (port: number, isReachable: () => boolean) => {
    const served: string[] = [];
    const sockets = new Set<net.Socket>();
    let requests = 0;

    const replies = (method: string): object => {
        if (method === 'Network.getCookies') return { cookies: [] };
        if (method === 'Runtime.evaluate') return { result: { type: 'string', value: 'ok' } };

        return {};
    };
    const server = http.createServer((request, response) => {
        if (!isReachable()) return;
        response.end(
            request.url === '/json/list'
                ? JSON.stringify([
                      {
                          id: 'page-1',
                          type: 'page',
                          url: `${STAND}/`,
                          title: 'Stand',
                          webSocketDebuggerUrl: `ws://localhost:${port}/devtools/page/page-1`,
                          description: JSON.stringify({ attached: true }),
                      },
                  ])
                : '{}',
        );
    });

    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => undefined);
    });
    server.on('upgrade', (request, socket) => {
        let buffer = Buffer.alloc(0);
        const send = (message: object) => socket.write(encodeWsFrame(JSON.stringify(message)));

        socket.write(buildWebSocketAcceptResponse(request.headers['sec-websocket-key'] ?? ''));
        socket.on('data', (chunk: Buffer) => {
            if (!isReachable()) return;

            const { frames, remainder } = decodeWsFrames(Buffer.concat([buffer, chunk]));

            buffer = Buffer.from(remainder);
            for (const { opcode, payload } of frames) {
                if (opcode !== 1) continue;

                const { id, method, params } = JSON.parse(payload.toString());

                send({ id, result: replies(method) });
                if (method === 'Fetch.fulfillRequest') {
                    served.push(Buffer.from(params.body, 'base64').toString());
                }
                if (method !== 'Page.reload') continue;
                requests += 1;
                send({
                    method: 'Fetch.requestPaused',
                    params: {
                        requestId: `r${requests}`,
                        request: { url: `${STAND}/`, method: 'GET', headers: {} },
                    },
                });
            }
        });
    });

    return {
        served,
        server,
        close: () => {
            server.close();
            for (const socket of sockets) socket.destroy();
        },
    };
};

// Windows starts no script by its first line; the parts are covered by test/adb-wifi.test.ts there.
describe('Feature: `dev` without a cable', { skip: process.platform === 'win32' }, () => {
    it('Given `dev --transport wifi`, When the network drops, the code changes and the phone comes back on another port, Then the page shows the new code by itself', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-wifi-'));
        const adbFile = path.join(dir, 'adb.cjs');
        const phone = createFakePhone();
        const port = await freePort();
        const linkPort = await freePort();
        let code = 'before the drop';
        let webView: ReturnType<typeof createWebView> | undefined;
        const served: string[] = [];
        const adb = createFakeAdb({
            phones: [phone],
            onForward: () => {
                webView = createWebView(port, () => phone.isReachable);
            },
            onForwardGone: () => {
                served.push(...(webView?.served ?? []));
                webView?.close();
                webView = undefined;
            },
        });
        const adbServer = http.createServer((request, response) => {
            const chunks: Buffer[] = [];

            request.on('data', (chunk: Buffer) => chunks.push(chunk));
            request.on('end', () => {
                const before = webView;

                try {
                    const output = adb.answer(JSON.parse(Buffer.concat(chunks).toString()));

                    if (output === HANGS) return;
                    if (!webView || webView === before) {
                        response.end(output);

                        return;
                    }
                    // The forwarded port is open by the time adb ends.
                    void listen(webView.server, port).then(() => response.end(output));
                } catch (error) {
                    response.statusCode = 500;
                    response.end(String(error));
                }
            });
        });
        const local = http.createServer((_request, response) => {
            response.end(code);
        });

        fs.writeFileSync(adbFile, ADB, { mode: 0o755 });
        adb.connect(addressOf(phone));

        const adbUrl = `http://localhost:${await listen(adbServer)}`;
        const localUrl = `http://localhost:${await listen(local)}`;
        const ports = ['--port', String(port), '--link-port', String(linkPort)];
        const child = spawn(
            process.execPath,
            [CLI_PATH, 'dev', localUrl, '--transport', 'wifi', '--hmr-port', '5199', ...ports],
            { cwd: dir, env: { ...process.env, ADB: adbFile, FAKE_ADB: adbUrl } },
        );
        let output = '';

        child.stdout.on('data', (chunk) => (output += chunk));
        child.stderr.on('data', (chunk) => (output += chunk));

        const until = async (what: string, isDone: () => boolean) => {
            const deadline = Date.now() + 40_000;

            while (!isDone()) {
                if (Date.now() > deadline)
                    throw new Error(`No ${what} in 40 s. Output:\n${output}`);
                await sleep(20);
            }
        };

        try {
            await until('page', () => webView?.served.includes('before the drop') === true);

            phone.isReachable = false;
            code = 'changed during the drop';
            await until('notice of the drop', () => output.includes('is lost'));
            phone.port = 42001;
            phone.isReachable = true;
            await until('new code', () => webView?.served.includes(code) === true);

            assert.match(output, /The phone is back over Wi-Fi \(192\.168\.1\.86:42001\)/);
            assert.equal(served.includes(code), false, 'the page before the drop never got it');
            assert.deepEqual(
                adb.calls.filter((call) => call.includes(' reverse tcp:')),
                [
                    '-s 192.168.1.86:41235 reverse tcp:5199 tcp:5199',
                    '-s 192.168.1.86:42001 reverse tcp:5199 tcp:5199',
                ],
            );
            assert.doesNotMatch(output, /The WebView page closed|cable|Cannot connect/);

            child.kill('SIGINT');
            await once(child, 'exit');
            assert.equal(child.exitCode, 0, output);
            assert.deepEqual(adb.forwards(), [], 'the port of the new connection is freed too');
            assert.ok(adb.calls.includes('-s 192.168.1.86:42001 reverse --remove tcp:5199'));
        } finally {
            child.kill('SIGKILL');
            webView?.close();
            for (const server of [adbServer, local]) {
                server.closeAllConnections();
                server.close();
            }
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
