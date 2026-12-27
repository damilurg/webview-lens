// How much the iOS proxy takes on at once. All of the phone's Wi-Fi traffic goes through it, so an
// ordinary phone must never meet these numbers; a stuck app or a broken page must not take the
// computer's memory or sockets with it.

import type http from 'node:http';

export interface ProxyLimits {
    /** Connections from phones open at once; the next one is refused. */
    connections: number;
    /** Of those, from one client: the others still get theirs. */
    clientConnections: number;
    /** New connections from one client in `clientBurstMs`; more are refused until it is over. */
    clientBurst: number;
    clientBurstMs: number;
    /** Requests to the intercepted host answered at once; the next one gets 503. */
    requests: number;
    /** Of those, from one client. */
    clientRequests: number;
    /** One request body (kept in memory until the local server has it); a longer one gets 413. */
    bodyBytes: number;
    /** All request bodies kept at once; one that does not fit gets 503. */
    totalBodyBytes: number;
    /** How long a request waits until the person at the terminal lets its device in. */
    approvalMs: number;
    /** From CONNECT to the first whole request: the TLS handshake and the headers. */
    firstRequestMs: number;
    /** Reaching another host, or the local server for a WebSocket. */
    connectMs: number;
    /** An HTTP connection without a byte either way. */
    httpIdleMs: number;
    /** A tunnel to another host without a byte either way. */
    tunnelIdleMs: number;
    /** Silence after which the system asks whether the phone is still there (TCP keep-alive). */
    keepAliveMs: number;
}

const MIB = 1024 * 1024;
const MINUTE = 60_000;

export const PROXY_LIMITS: Readonly<ProxyLimits> = {
    connections: 1024,
    clientConnections: 768,
    clientBurst: 1000,
    clientBurstMs: 10_000,
    requests: 256,
    clientRequests: 192,
    bodyBytes: 256 * MIB,
    totalBodyBytes: 512 * MIB,
    approvalMs: MINUTE,
    firstRequestMs: MINUTE,
    connectMs: 15_000,
    // Longer than fetch waits for the local server (5 minutes): its error says more.
    httpIdleMs: 10 * MINUTE,
    tunnelIdleMs: 60 * MINUTE,
    keepAliveMs: 5 * MINUTE,
};

export type RequestBody =
    { status: 200; body: Buffer; release: () => void } | { status: 413 | 503 };

/**
 * Reads request bodies into memory, within the limit for one and for all of them together. Call
 * `release` once the body is no longer needed. Rejects when the client leaves before the end.
 */
export const createBodyReader = ({
    bodyBytes,
    totalBodyBytes,
}: Pick<ProxyLimits, 'bodyBytes' | 'totalBodyBytes'>): ((
    req: http.IncomingMessage,
) => Promise<RequestBody>) => {
    let held = 0;

    return (req) =>
        new Promise((resolve, reject) => {
            const chunks: Buffer[] = [];
            let size = 0;
            const release = () => {
                held -= size;
                size = 0;
            };
            const stop = () => {
                req.off('data', onData);
                req.pause();
                release();
                chunks.length = 0;
            };
            const onData = (chunk: Buffer) => {
                size += chunk.length;
                held += chunk.length;
                if (size > bodyBytes) {
                    stop();
                    resolve({ status: 413 });

                    return;
                }
                if (held > totalBodyBytes) {
                    stop();
                    resolve({ status: 503 });

                    return;
                }
                chunks.push(chunk);
            };

            // Refused by its announced length: no reason to receive it first.
            if (Number(req.headers['content-length']) > bodyBytes) {
                resolve({ status: 413 });

                return;
            }
            req.on('data', onData);
            req.on('end', () => resolve({ status: 200, body: Buffer.concat(chunks), release }));
            req.on('error', reject);
            req.on('close', () => {
                if (req.complete) return;
                stop();
                reject(new Error('the client closed the connection'));
            });
        });
};
