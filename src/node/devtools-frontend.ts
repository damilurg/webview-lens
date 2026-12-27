// Shared Chrome DevTools frontend loader and HTTP link server skeleton (used by Android & iOS links).
// Supports overriding the origin via `DEVTOOLS_FRONTEND_ORIGIN` for corporate mirrors/VPNs.

import http from 'node:http';
import net from 'node:net';

import { errorMessage, stripTrailingSlashes } from '../shared/utils.ts';
import { createSocketSet } from './fs-utils.ts';
import { createLogger, createReporter } from './logger.ts';

// Silent unless logging is configured (--verbose); callers pass their own callbacks to show it.
const frontendLog = createLogger('devtools');

export const DEFAULT_FRONTEND_ORIGIN = 'https://chrome-devtools-frontend.appspot.com';

export interface FrontendFile {
    status: number;
    type: string;
    body: Buffer;
}

export interface FrontendLoaderOptions {
    /** Base origin hosting `/serve_rev/*`. Defaults to `DEVTOOLS_FRONTEND_ORIGIN` or appspot. */
    origin?: string;
    fetchImpl?: typeof fetch;
}

/** The UI's CSP blocks ws://localhost: removed from headers (not forwarded) and from `<meta>`. */
export const stripCspMeta = (html: string): string =>
    html.replace(/<meta[^>]+http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi, '');

/** Creates a memoized loader for immutable `/serve_rev/*` DevTools frontend files. */
export const createFrontendLoader = ({
    origin = process.env.DEVTOOLS_FRONTEND_ORIGIN ?? DEFAULT_FRONTEND_ORIGIN,
    fetchImpl = fetch,
}: FrontendLoaderOptions = {}): ((pathname: string) => Promise<FrontendFile>) => {
    const baseOrigin = stripTrailingSlashes(origin);
    const cache = new Map<string, FrontendFile>();

    return async (pathname: string): Promise<FrontendFile> => {
        const cached = cache.get(pathname);

        if (cached) return cached;

        const response = await fetchImpl(baseOrigin + pathname);

        if (!response.ok) {
            return { status: response.status, type: 'text/plain', body: Buffer.alloc(0) };
        }

        const type = response.headers.get('content-type') ?? 'application/octet-stream';
        const raw = Buffer.from(await response.arrayBuffer());
        const body = type.includes('text/html')
            ? Buffer.from(stripCspMeta(raw.toString('utf8')))
            : raw;
        const file: FrontendFile = { status: 200, type, body };

        cache.set(pathname, file);

        return file;
    };
};

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Why a request to the DevTools server is not from its own tab, or undefined. Any site open in the
 * same browser can send requests to localhost, and DevTools of the phone reads its cookies and runs
 * code in the page. The browser names the site in `Origin`; under a name that only points here (DNS
 * rebinding) the name is in `Host`. Programs send no `Origin`; `devtools:` is chrome://inspect.
 */
const foreignRequest = ({ host = '', origin }: http.IncomingHttpHeaders): string | undefined => {
    const own = `http://${host}`;

    if (!URL.canParse(own) || !LOOPBACK_NAMES.has(new URL(own).hostname)) {
        return 'a request for another host';
    }
    if (origin === undefined) return undefined;
    if (!URL.canParse(origin)) return 'a page without an address';

    const { protocol, hostname, port, host: site } = new URL(origin);
    const isOwnTab =
        protocol === 'http:' && LOOPBACK_NAMES.has(hostname) && port === new URL(own).port;

    return isOwnTab || protocol === 'devtools:' ? undefined : `${protocol}//${site}`;
};

export interface DevtoolsHttpServerOptions {
    port: string | number;
    label: string;
    waitingPage: string;
    resolveRedirectPath: () => Promise<string | undefined>;
    onUpgrade: (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => void;
    loadFrontendFile?: (pathname: string) => Promise<FrontendFile>;
    log?: (line: string) => void;
}

export interface DevtoolsServerHandle {
    url: string;
    close(): void;
}

const sharedFrontendLoader = createFrontendLoader();

/**
 * Starts a local HTTP server that serves `/serve_rev/*` assets without CSP, redirects `/` to the
 * active WebView inspector URL (or renders a refreshing waiting page), and delegates WebSocket
 * upgrades to `onUpgrade`.
 */
export const startDevtoolsHttpServer = ({
    port,
    label,
    waitingPage,
    resolveRedirectPath,
    onUpgrade,
    loadFrontendFile = sharedFrontendLoader,
    log = frontendLog.warn,
}: DevtoolsHttpServerOptions): DevtoolsServerHandle => {
    const sockets = createSocketSet();
    const report = createReporter(log);
    const server = http.createServer(async (request, response) => {
        if (foreignRequest(request.headers)) {
            response.writeHead(403).end();

            return;
        }
        if (!URL.canParse(request.url ?? '/', 'http://localhost')) {
            response.writeHead(400).end();

            return;
        }

        const url = new URL(request.url ?? '/', 'http://localhost');

        try {
            if (url.pathname.startsWith('/serve_rev/')) {
                const file = await loadFrontendFile(url.pathname);

                response.writeHead(file.status, { 'content-type': file.type });
                response.end(file.body);

                return;
            }

            const location = await resolveRedirectPath();

            if (!location) {
                response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
                response.end(waitingPage);

                return;
            }

            response.writeHead(302, {
                location,
                'cache-control': 'no-store',
            });
            response.end();
        } catch (error) {
            response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            response.end(`${label} unavailable: ${errorMessage(error)}`);
        }
    });

    server.on('connection', (socket: net.Socket) => sockets.add(socket));
    server.on('upgrade', (request, socket, head) => {
        // The tab may close before the phone answers, when nothing else listens yet.
        socket.on('error', () => socket.destroy());

        // An HTTP server hands upgrades a net.Socket; the type says only Duplex.
        if (!(socket instanceof net.Socket)) {
            socket.destroy();

            return;
        }

        const foreign = foreignRequest(request.headers);

        if (foreign) {
            report(
                `${label} refused ${foreign}: only the tab opened at http://localhost:${port} may connect`,
            );
            socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');

            return;
        }
        onUpgrade(request, socket, head);
    });
    server.on('error', (error: NodeJS.ErrnoException) => {
        log(`${label} on :${port} did not start: ${error.code ?? error.message}`);
    });
    server.listen(Number(port), 'localhost');

    return {
        url: `http://localhost:${port}`,
        close: () => {
            server.close();
            // An open DevTools tab would otherwise keep the process running.
            sockets.destroyAll();
        },
    };
};
