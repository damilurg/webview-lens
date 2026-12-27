// What the real CLI needs to run `dev` on Android in its own process: a script in the place of adb,
// and a WebView behind the forwarded port that speaks as much of the DevTools protocol as `dev` uses.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
    buildWebSocketAcceptResponse,
    decodeWsFrames,
    encodeWsFrame,
} from '../../src/node/ws-server.ts';
import { sleep } from '../../src/shared/utils.ts';
import { type AdbAnswer, HANGS } from './fake-adb.ts';

const CLI_PATH = path.resolve(import.meta.dirname, '../../src/cli.ts');

export const STAND = 'https://stand.example.test';

/** Passes the arguments to the test process, and waits as long as the answer takes. */
const ADB = `#!${process.execPath}
fetch(process.env.FAKE_ADB, { method: 'POST', body: JSON.stringify(process.argv.slice(2)) })
    .then(async (response) => {
        process.stdout.write(await response.text());
        process.exitCode = response.ok ? 0 : 1;
    });
`;

export const listenOn = async (server: net.Server, port = 0): Promise<number> => {
    server.listen(port, 'localhost');
    await once(server, 'listening');

    return (server.address() as AddressInfo).port;
};

export const freePort = async (): Promise<number> => {
    const server = net.createServer();
    const port = await listenOn(server);

    server.close();
    await once(server, 'close');

    return port;
};

/**
 * One page; `served` is what it got for its document, asked for again on every reload; `answer` is what
 * a script on it gives; `onCommand` sees what the page is told.
 */
export const createFakeWebView = (
    port: number,
    served: string[],
    answer: () => string = () => 'ok',
    onCommand: (command: { method: string; params: unknown }) => void = () => undefined,
) => {
    const sockets = new Set<net.Socket>();
    let requests = 0;

    const replies = (method: string): object => {
        if (method === 'Network.getCookies') return { cookies: [] };
        if (method === 'Runtime.evaluate') return { result: { type: 'string', value: answer() } };

        return {};
    };
    const page = {
        id: 'page-1',
        type: 'page',
        url: `${STAND}/`,
        title: 'Stand',
        webSocketDebuggerUrl: `ws://localhost:${port}/devtools/page/page-1`,
        description: JSON.stringify({ attached: true }),
    };
    const server = http.createServer((request, response) => {
        const answers: Record<string, unknown> = {
            '/json/list': [page],
            '/json/version': { 'WebKit-Version': '537.36 (@0123abcd)' },
        };

        response.end(JSON.stringify(answers[request.url ?? ''] ?? {}));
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
            const { frames, remainder } = decodeWsFrames(Buffer.concat([buffer, chunk]));

            buffer = Buffer.from(remainder);
            for (const { opcode, payload } of frames) {
                // The answer to a close, as RFC 6455 wants it: without it the CLI would not end.
                if (opcode === 8) socket.end(encodeWsFrame(payload, 8));
                if (opcode !== 1) continue;

                const { id, method, params } = JSON.parse(payload.toString());

                onCommand({ method, params });
                send({ id, result: replies(method) });
                if (method === 'Fetch.fulfillRequest') {
                    served.push(Buffer.from(params.body, 'base64').toString());
                }
                if (method === 'Page.navigate') send({ method: 'Page.loadEventFired', params: {} });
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
        server,
        close: () => {
            server.close();
            for (const socket of sockets) socket.destroy();
        },
    };
};

/** The CLI with an Android phone in its own process, with `adb` in the place of adb. */
export const runCli = async (
    adb: { answer: (argv: string[]) => AdbAnswer | Promise<AdbAnswer> },
    args: string[],
    { opening = () => undefined }: { opening?: () => Promise<unknown> | undefined } = {},
) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-dev-'));
    const adbFile = path.join(dir, 'adb.cjs');
    const server = http.createServer((request, response) => {
        const chunks: Buffer[] = [];

        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', async () => {
            try {
                const output = await adb.answer(JSON.parse(Buffer.concat(chunks).toString()));

                if (output === HANGS) return;
                // The forwarded port is open by the time adb ends.
                void Promise.resolve(opening()).then(() => response.end(output));
            } catch (error) {
                response.statusCode = 500;
                response.end(String(error));
            }
        });
    });

    fs.writeFileSync(adbFile, ADB, { mode: 0o755 });

    const url = `http://localhost:${await listenOn(server)}`;
    const child = spawn(process.execPath, [CLI_PATH, ...args, '--platform', 'android'], {
        cwd: dir,
        env: { ...process.env, ADB: adbFile, FAKE_ADB: url },
    });
    let output = '';

    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));

    return {
        child,
        dir,
        output: () => output,
        until: async (what: string, isDone: () => boolean | Promise<boolean>) => {
            const deadline = Date.now() + 20_000;

            while (!(await isDone())) {
                if (Date.now() > deadline)
                    throw new Error(`No ${what} in 20 s. Output:\n${output}`);
                await sleep(20);
            }
        },
        stop: () => {
            child.kill('SIGKILL');
            server.closeAllConnections();
            server.close();
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
};
