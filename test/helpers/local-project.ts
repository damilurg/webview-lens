// A project on this computer as a dev server gives it: pages made on the server, a sign-in with a
// cookie, redirects, and a hot reload socket that takes only `vite-hmr`, as Vite's does. The pages
// act by themselves and tell the server what they see (POST /report), so the same pages work in the
// stand-in for Playwright and in a real WebKit.
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import { parseJson } from '../../src/shared/decode.ts';
import { withTimeout } from '../../src/shared/utils.ts';
import {
    buildWebSocketAcceptResponse,
    decodeWsFrames,
    encodeCloseFrame,
    encodeWsFrame,
    WS_OPCODE_BINARY,
    WS_OPCODE_TEXT,
} from '../../src/node/ws-server.ts';

export type Report = Record<string, unknown>;

export interface Asked {
    method: string;
    path: string;
    headers: http.IncomingHttpHeaders;
    body: string;
}

const page = (name: string, script = '') => `<!doctype html><title>${name}</title><script>
    const report = (seen) => fetch('/report', {
        method: 'POST',
        body: JSON.stringify({ page: ${JSON.stringify(name)}, at: location.href, ...seen }),
    });
    ${script}
</script>`;

/** `[status, headers, body]` of the paths that always answer the same. */
const ANSWERS: Readonly<Record<string, [number, http.OutgoingHttpHeaders, string?]>> = {
    '/': [200, {}, page('home', 'report({ cookies: document.cookie });')],
    '/new': [200, {}, page('new', 'report();')],
    '/old': [302, { location: '/new?from=old' }],
    '/moved': [308, { location: 'new#part' }],
    '/loop': [302, { location: '/loop' }],
    '/data': [302, { location: '/data.json' }],
    '/data.json': [200, { 'content-type': 'application/json' }, '{"data":1}'],
    '/reads-data': [
        200,
        {},
        page('reads', "fetch('/data').then((a) => a.text()).then((data) => report({ data }));"),
    ],
    '/sign-in': [
        200,
        {},
        page(
            'sign-in',
            `fetch('/session', { method: 'POST', body: 'user=test' })
                .then(({ status }) => report({ status }))
                .then(() => location.assign('/account'));`,
        ),
    ],
    '/leave': [
        200,
        {},
        page('leave', "fetch('/sign-out').then(() => location.assign('/account'));"),
    ],
    '/session': [
        303,
        {
            location: '/welcome',
            'set-cookie': [
                'session=synthetic; Path=/; HttpOnly; SameSite=Lax',
                'theme=dark; Path=/; Max-Age=3600',
            ],
        },
    ],
    '/welcome': [200, { 'content-type': 'text/plain' }, 'signed in'],
    '/sign-out': [200, { 'set-cookie': 'session=; Path=/; Max-Age=0' }, 'signed out'],
    '/hot': [
        200,
        {},
        page(
            'hot',
            `const socket = new WebSocket(location.origin.replace(/^http/, 'ws') + '/?token=t', 'vite-hmr');
            socket.onmessage = ({ data }) => {
                if (typeof data !== 'string') return report({ bytes: data.size ?? data.length });
                const { type } = JSON.parse(data);
                if (type === 'connected') socket.send('ready');
                report({ type, protocol: socket.protocol });
            };
            report({ type: 'loaded' });`,
        ),
    ],
};

/** `answers`: more paths, or others in the place of these. */
export const startLocalProject = async (
    answers: (origin: string) => typeof ANSWERS = () => ({}),
    port = 0,
) => {
    const asked: Asked[] = [];
    const reports: Report[] = [];
    const taken = new Set<Report>();
    const sockets = new Set<Duplex>();
    const upgrades: http.IncomingMessage[] = [];
    let origin = '';
    let wake = () => {};

    const server = http.createServer((request, response) => {
        const chunks: Buffer[] = [];

        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            const { method = '', url = '', headers } = request;
            const body = Buffer.concat(chunks).toString();
            const { pathname } = new URL(url, origin);

            // What `isServerUp` asks is not a visit.
            if (method !== 'HEAD') asked.push({ method, path: url, headers, body });
            if (pathname === '/report') {
                reports.push(parseJson(body) as Report);
                wake();
                response.writeHead(204).end();

                return;
            }
            if (pathname === '/account') {
                const signedIn = headers.cookie?.includes('session=synthetic');

                if (!signedIn) {
                    response.writeHead(302, { location: '/denied' }).end();

                    return;
                }
                response
                    .writeHead(200, { 'content-type': 'text/html' })
                    .end(page('account', 'report({ cookies: document.cookie });'));

                return;
            }
            if (pathname === '/denied') {
                response
                    .writeHead(200, { 'content-type': 'text/html' })
                    .end(page('denied', 'report();'));

                return;
            }

            const [status, extra, text = ''] = answers(origin)[pathname] ??
                ANSWERS[pathname] ?? [404, {}, 'not found'];

            response.writeHead(status, { 'content-type': 'text/html', ...extra }).end(text);
        });
    });

    server.on('upgrade', (request, socket) => {
        upgrades.push(request);
        socket.on('error', () => undefined);
        if (request.headers['sec-websocket-protocol'] !== 'vite-hmr') {
            socket.destroy();

            return;
        }
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.write(
            buildWebSocketAcceptResponse(String(request.headers['sec-websocket-key'])).replace(
                '\r\n\r\n',
                '\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\n',
            ),
        );
        // At once, as Vite does: the page has to be open for it.
        socket.write(encodeWsFrame('{"type":"connected"}'));
        socket.on('data', (data: Buffer) => {
            for (const { opcode, payload } of decodeWsFrames(data).frames) {
                if (opcode !== WS_OPCODE_TEXT) return void socket.end(encodeCloseFrame());
                reports.push({ page: 'server', heard: payload.toString() });
                wake();
            }
        });
    });
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    return {
        origin,
        port: (server.address() as AddressInfo).port,
        asked,
        upgrades,
        reports,
        /** The first report not taken yet that has all of `expected`. */
        report: async (expected: Report): Promise<Report> => {
            const find = () =>
                reports.find(
                    (one) =>
                        !taken.has(one) &&
                        Object.entries(expected).every(([key, value]) => one[key] === value),
                );
            const waiting = (async () => {
                for (;;) {
                    const found = find();

                    if (found) return found;
                    await new Promise<void>((resolve) => {
                        wake = resolve;
                    });
                }
            })();
            const answer = await withTimeout(waiting, 5000);

            if (answer.timedOut) {
                throw new Error(
                    `no report ${JSON.stringify(expected)} among ${JSON.stringify(reports)}`,
                );
            }
            taken.add(answer.value);

            return answer.value;
        },
        /** What a dev server says to its page after a file has changed. */
        push: (message: object) => {
            for (const socket of sockets) socket.write(encodeWsFrame(JSON.stringify(message)));
        },
        pushBytes: (bytes: Buffer) => {
            for (const socket of sockets) socket.write(encodeWsFrame(bytes, WS_OPCODE_BINARY));
        },
        openSockets: () => sockets.size,
        close: async () => {
            for (const socket of sockets) socket.destroy();
            server.closeAllConnections();
            server.close();
            await once(server, 'close');
        },
    };
};

export type LocalProject = Awaited<ReturnType<typeof startLocalProject>>;
