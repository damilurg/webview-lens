import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import tls from 'node:tls';

import { type CertPair, generateRootCa } from '../../src/node/drivers/ios/certs.ts';

/** The stand the test proxies intercept; no request reaches a real host of that name. */
export const STAND = 'stand.example.test';

/** One CA for all tests of a file: generating a key takes longer than most of them. */
export const testCa: CertPair = generateRootCa('webview-lens Test CA');

export const listen = async (server: net.Server): Promise<number> => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    return (server.address() as AddressInfo).port;
};

/** A local server as `dev` sees it: its port, and how to stop it with the sockets still open. */
export const startLocalServer = async (
    handler: http.RequestListener,
): Promise<{ server: http.Server; port: number; url: string; stop: () => void }> => {
    const server = http.createServer(handler);
    const sockets = new Set<net.Socket>();

    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('error', () => undefined);
        socket.on('close', () => sockets.delete(socket));
    });

    const port = await listen(server);

    return {
        server,
        port,
        url: `http://127.0.0.1:${port}`,
        stop: () => {
            server.close();
            for (const socket of sockets) socket.destroy();
        },
    };
};

/** A plain connection to the proxy, as the phone opens it. */
export const connectTo = async (port: number): Promise<net.Socket> => {
    const socket = net.connect(port, '127.0.0.1');

    socket.on('error', () => undefined);
    await once(socket, 'connect');

    return socket;
};

/** `CONNECT host:port` through the proxy; resolves with the socket after the proxy's answer. */
export const openTunnel = async (proxyPort: number, authority: string): Promise<net.Socket> => {
    const socket = await connectTo(proxyPort);

    socket.write(`CONNECT ${authority} HTTP/1.1\r\nhost: ${authority}\r\n\r\n`);

    const [answer] = (await once(socket, 'data')) as [Buffer];

    if (!answer.toString('latin1').startsWith('HTTP/1.1 200')) {
        throw new Error(`CONNECT refused: ${answer.toString('latin1').split('\r\n')[0]}`);
    }

    return socket;
};

/** The phone's HTTPS connection to the stand, which the proxy decrypts. */
export const openStand = async (proxyPort: number): Promise<tls.TLSSocket> => {
    const tunnel = await openTunnel(proxyPort, `${STAND}:443`);
    const socket = tls.connect({ socket: tunnel, servername: STAND, ca: testCa.certPem });

    socket.on('error', () => undefined);
    await once(socket, 'secureConnect');

    return socket;
};

/** One request to the stand over a new connection; resolves with the answer's head. */
export const requestStand = async (
    proxyPort: number,
    path: string,
    options: http.RequestOptions & { body?: Buffer } = {},
): Promise<http.IncomingMessage> => {
    const { body, ...rest } = options;
    const socket = await openStand(proxyPort);
    const request = http.request({
        ...rest,
        path,
        headers: { host: STAND, ...(rest.headers as http.OutgoingHttpHeaders | undefined) },
        createConnection: () => socket,
    });

    request.on('error', () => undefined);
    request.end(body);

    return new Promise((resolve, reject) => {
        request.on('response', resolve);
        request.on('error', reject);
    });
};

export const readAll = async (response: http.IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = [];

    for await (const chunk of response) chunks.push(chunk as Buffer);

    return Buffer.concat(chunks);
};
