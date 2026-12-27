// Selective HTTPS MITM proxy for iOS WKWebView `webview-lens dev`.
// Intercepts ONLY the configured --remote hostname (forwarding HTTP and native WebSocket HMR to
// your local dev server) while tunneling all other domains untouched via raw TCP CONNECT.

import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { pipeline } from 'node:stream';
import tls from 'node:tls';

import { errorMessage, unbracketHost, withTimeout } from '../../../shared/utils.ts';
import { createCredentialGate, type LookupAll, withoutCredentials } from '../../credentials.ts';
import { createLogger, createReporter } from '../../logger.ts';
import { connectAndPipe, createSocketSet } from '../../fs-utils.ts';
import {
    createUrlMapper,
    DROP_RESPONSE_HEADERS,
    forwardedHeadersFor,
    stripHopByHopHeaders,
    type OverrideLogger,
    type UrlMapper,
} from '../../override.ts';
import {
    buildIosMobileConfig,
    type CertPair,
    ensureRootCa,
    generateLeafCert,
    hasUntiedCa,
    nameOfCa,
    rootCaNotes,
} from './certs.ts';
import {
    createAdmission,
    createDestinationGuard,
    createRate,
    createShare,
    isNowhere,
    isThisComputer as isLoopbackClient,
} from './mitm-access.ts';
import { detectLanAddresses } from './network.ts';
import { createBodyReader, PROXY_LIMITS, type ProxyLimits } from './mitm-limits.ts';
import {
    certLandingPage,
    INTERCEPT_CHECK_PATH,
    notLetInPage,
    page,
    PROXY_CHECK_HOST,
} from './mitm-pages.ts';

export { INTERCEPT_CHECK_PATH, PROXY_CHECK_HOST };

const debugLog = createLogger('mitm');

const DROP_REQUEST_HEADERS = new Set([
    'host',
    'connection',
    'proxy-connection',
    'keep-alive',
    'transfer-encoding',
    'accept-encoding',
    // Answered by the proxy itself; fetch refuses to send it.
    'expect',
]);

export interface ConnectTarget {
    host: string;
    port: number;
}

const isPort = (port: number): boolean => Number.isInteger(port) && port > 0 && port <= 65535;

/** Parses an HTTP CONNECT authority (`host:port` or `[::1]:443`). */
export const parseConnectTarget = (authority: string): ConnectTarget | null => {
    const trimmed = authority.trim();

    if (!trimmed) return null;

    if (trimmed.startsWith('[')) {
        const match = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);

        if (!match?.[1]) return null;

        const port = match[2] ? Number(match[2]) : 443;

        return isPort(port) ? { host: match[1], port } : null;
    }

    const idx = trimmed.lastIndexOf(':');

    if (idx === -1) return { host: trimmed, port: 443 };

    const host = trimmed.slice(0, idx);
    const port = Number(trimmed.slice(idx + 1));

    if (!host || !isPort(port)) return null;

    return { host, port };
};

const PRIVATE_NETWORKS = (() => {
    const list = new net.BlockList();

    for (const [prefix, bits] of [
        ['127.0.0.0', 8],
        ['10.0.0.0', 8],
        ['172.16.0.0', 12],
        ['192.168.0.0', 16],
        ['169.254.0.0', 16],
        ['100.64.0.0', 10],
    ] as const) {
        list.addSubnet(prefix, bits, 'ipv4');
    }
    list.addAddress('::1', 'ipv6');
    list.addSubnet('fe80::', 10, 'ipv6');
    list.addSubnet('fc00::', 7, 'ipv6');

    return list;
})();

/**
 * Whether a client address is loopback, private (RFC 1918 / RFC 4193), link-local or CGNAT
 * (RFC 6598). The proxy listens on all interfaces; this keeps it from being an open proxy.
 */
export const isPrivateNetworkAddress = (address: string | undefined): boolean => {
    if (!address) return false;

    const family = net.isIP(address);

    if (family === 0) return false;

    return PRIVATE_NETWORKS.check(address, family === 6 ? 'ipv6' : 'ipv4');
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Selective MITM rule: intercept only exact target host (case-insensitive). */
export const shouldInterceptHost = (host: string, targetHost: string): boolean =>
    host.toLowerCase() === targetHost.toLowerCase();

/** Classifies TLS handshake errors into actionable iOS certificate/pinning diagnostics. */
export const classifyTlsError = (
    error: Error,
    caName = 'the webview-lens certificate of this stand',
): string => {
    const msg = error.message || String(error);

    if (
        /unknown[_\s]ca|certificate[_\s]unknown|bad[_\s]certificate|alert.*certificate/i.test(msg)
    ) {
        // The raw OpenSSL text ("…:ssl/tls alert certificate unknown:…:SSL alert number 46") says
        // little to a person; name the alert and the fix instead.
        const alert = msg.match(/alert ([a-z ]+?)(?::|$)/i)?.[1]?.trim() ?? 'certificate rejected';

        return `iOS does not trust the proxy certificate (TLS alert: ${alert}). On the iPhone: Settings → General → About → Certificate Trust Settings → turn on "${caName}" (install it first from http://<mac-ip>:<proxy-port>/). An app with SSL pinning rejects it too: use a test build without pinning.`;
    }
    if (/ECONNRESET|socket hang up/i.test(msg)) {
        return `iOS closed the TLS handshake (${msg}). Check Certificate Trust Settings and verify SSL Pinning is disabled in the test build.`;
    }

    return `TLS handshake error: ${msg}`;
};

/**
 * "fetch failed" with its cause (ECONNREFUSED, CERT_HAS_EXPIRED, …) and, for certificate errors on
 * bypassed requests to a stand with a private CA, the fix: Node does not use the system keychain.
 */
export const describeFetchError = (error: unknown): string => {
    const cause = error instanceof Error ? error.cause : undefined;
    const code =
        typeof cause === 'object' && cause !== null && 'code' in cause ? String(cause.code) : '';
    const message = code ? `${errorMessage(error)} (${code})` : errorMessage(error);

    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(code)) {
        return `${message}: the stand's certificate is not trusted by Node; start webview-lens with NODE_EXTRA_CA_CERTS=/path/to/stand-ca.pem`;
    }

    return message;
};

export interface DecryptedRequestInput {
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body?: Uint8Array;
    mapper: UrlMapper;
    bypassPrefixes?: readonly string[];
    /** Reverse-proxy mode for SSR (see `OverrideOptions.forwardedHeaders`). */
    forwardedHeaders?: boolean;
    /** Leave out `Cookie`, `Authorization` and the like for the local server; the stand gets its own. */
    withholdCredentials?: boolean;
    fetchImpl?: typeof fetch;
}

export interface DecryptedResponseOutput {
    status: number;
    headers: Record<string, string>;
    setCookies: string[];
    body: Buffer;
    targetUrl: string;
    bypassed: boolean;
}

/** The answer to a decrypted request with its headers for the phone; the body is not read yet. */
interface OpenedResponse extends Omit<DecryptedResponseOutput, 'body'> {
    response: Response;
}

const openDecryptedResponse = async (
    {
        method,
        url,
        headers,
        body,
        mapper,
        bypassPrefixes = [],
        forwardedHeaders = false,
        withholdCredentials = false,
        fetchImpl = fetch,
    }: DecryptedRequestInput,
    signal?: AbortSignal,
): Promise<OpenedResponse> => {
    const remoteUrl = `${mapper.remoteOrigin}${url.startsWith('/') ? url : `/${url}`}`;
    const remotePath = new URL(remoteUrl).pathname;
    const bypassed =
        !mapper.matchesRemote(remoteUrl) ||
        bypassPrefixes.some((prefix) => remotePath.startsWith(prefix));
    const targetUrl = bypassed ? remoteUrl : mapper.toLocal(remoteUrl);

    const passedHeaders = stripHopByHopHeaders(headers);
    const cleanedHeaders =
        withholdCredentials && !bypassed ? withoutCredentials(passedHeaders) : passedHeaders;
    const outHeaders: Record<string, string> = {};

    for (const [rawName, rawValue] of Object.entries(cleanedHeaders)) {
        if (rawValue === undefined) continue;
        const lower = rawName.toLowerCase();

        if (DROP_REQUEST_HEADERS.has(lower)) continue;

        const value = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;

        const rewrite = !bypassed && !forwardedHeaders;

        if (rewrite && lower === 'origin') {
            outHeaders.origin = mapper.localOrigin;
            continue;
        }
        if (rewrite && lower === 'referer') {
            outHeaders.referer = mapper.toLocal(value);
            continue;
        }
        outHeaders[lower] = value;
    }
    if (!bypassed && forwardedHeaders) Object.assign(outHeaders, forwardedHeadersFor(mapper));

    const init: RequestInit = {
        method,
        headers: outHeaders,
        redirect: 'manual',
        ...(signal ? { signal } : {}),
    };

    if (body && body.byteLength > 0 && method !== 'GET' && method !== 'HEAD') {
        init.body = body;
    }

    const response = await fetchImpl(targetUrl, init);
    const responseHeaders: Record<string, string> = {};

    response.headers.forEach((value, name) => {
        if (DROP_RESPONSE_HEADERS.has(name)) return;
        responseHeaders[name] = !bypassed && name === 'location' ? mapper.toRemote(value) : value;
    });

    return {
        response,
        status: response.status,
        headers: responseHeaders,
        setCookies: response.headers.getSetCookie(),
        targetUrl,
        bypassed,
    };
};

/** Handles one decrypted HTTPS request: proxies to local server or bypasses to real stand. */
export const handleDecryptedRequest = async (
    input: DecryptedRequestInput,
): Promise<DecryptedResponseOutput> => {
    const { response, ...answer } = await openDecryptedResponse(input);

    return { ...answer, body: Buffer.from(await response.arrayBuffer()) };
};

/** Passes an answer on as it comes, no faster than the phone takes it. */
const sendBody = async (
    { body }: Response,
    res: http.ServerResponse,
    signal: AbortSignal,
): Promise<void> => {
    for await (const chunk of body ?? []) {
        if (signal.aborted) return;
        if (!res.write(chunk)) await once(res, 'drain', { signal });
    }
    res.end();
};

interface UpgradeRequestLike {
    method?: string | undefined;
    url?: string | undefined;
    headers: Record<string, string | string[] | undefined>;
}

/** Builds a raw HTTP/1.1 WebSocket upgrade handshake targeting the local dev server. */
export const buildWsUpgradeHandshake = (
    request: UpgradeRequestLike,
    mapper: UrlMapper,
    { withholdCredentials = false }: Pick<DecryptedRequestInput, 'withholdCredentials'> = {},
): string => {
    const remoteUrl = `${mapper.remoteOrigin}${request.url ?? '/'}`;
    const localUrl = new URL(mapper.toLocal(remoteUrl));
    const localPath = `${localUrl.pathname}${localUrl.search}`;
    const headers: string[] = [`host: ${localUrl.host}`];

    const passedHeaders = withholdCredentials
        ? withoutCredentials(request.headers)
        : request.headers;

    for (const [name, value] of Object.entries(passedHeaders)) {
        if (value === undefined) continue;
        const lower = name.toLowerCase();

        if (lower === 'host') continue;
        if (lower === 'origin') {
            headers.push(`origin: ${mapper.localOrigin}`);
            continue;
        }
        headers.push(`${name}: ${Array.isArray(value) ? value.join(', ') : value}`);
    }

    return [`${request.method ?? 'GET'} ${localPath} HTTP/1.1`, ...headers, '', ''].join('\r\n');
};

const megabytes = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MiB`;

/** Returns non-internal IPv4 LAN addresses of this machine for iPhone Wi-Fi Proxy setup. */

export interface IosMitmProxyOptions {
    /** Stand origin to intercept, e.g. `https://stand.example.com`. */
    remote: string;
    /** Local dev server URL, e.g. `http://localhost:3000`. */
    local: string;
    remoteBase?: string;
    localBase?: string;
    /** Proxy listening port (default: 8888). */
    port?: number;
    /** Listening host (default: `0.0.0.0` so iPhone on Wi-Fi can reach it). */
    host?: string;
    /**
     * Which client addresses may use the proxy. Default: loopback and private networks only
     * (`isPrivateNetworkAddress`), so a public interface does not expose an open proxy.
     */
    allowClient?: (address: string | undefined) => boolean;
    bypassPrefixes?: readonly string[];
    quietPrefixes?: readonly string[];
    /** Reverse-proxy mode for SSR (see `OverrideOptions.forwardedHeaders`). */
    forwardedHeaders?: boolean;
    /** Cookies and tokens for a `local` on another computer (see `OverrideOptions.allowCredentials`). */
    allowCredentials?: boolean;
    /** A CA of your own. Default: the one of this stand in `certDir`, made when there is none. */
    ca?: CertPair;
    /** Where the CAs of the stands are. Default: `~/.webview-lens/certs`. */
    certDir?: string;
    fetchImpl?: typeof fetch;
    logger?: OverrideLogger;
}

export interface IosMitmProxy {
    readonly port: number;
    readonly ca: CertPair;
    readonly targetHost: string;
    /** Client connections accepted so far (none means the phone is not reaching this computer). */
    connections(): number;
    close(): Promise<void>;
}

/** The way for one client to a host. */
interface Route {
    /** Whether the address is closed to the client: known at once, or after `lookup`. */
    isRefused: () => boolean;
    /** For a device on the network: finds and checks the address, over connections of its own. */
    lookup?: net.LookupFunction;
    agent?: http.Agent;
}

/** Forwards an absolute-form plain HTTP proxy request (`GET http://host/path`) as is. */
const forwardPlainHttp = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    target: URL,
    { isRefused, lookup, agent }: Route,
    connectMs: number,
): void => {
    const headers = stripHopByHopHeaders(req.headers);

    headers.host = target.host;

    const upstream = http.request(
        {
            hostname: unbracketHost(target.hostname),
            port: Number(target.port) || 80,
            method: req.method,
            path: `${target.pathname}${target.search}`,
            headers,
            ...(agent ? { agent } : {}),
            ...(lookup ? { lookup } : {}),
        },
        (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode ?? 502, stripHopByHopHeaders(upstreamRes.headers));
            // An answer that breaks off closes the phone's connection: it must not look complete.
            pipeline(upstreamRes, res, () => undefined);
        },
    );
    const connecting = setTimeout(
        () => upstream.destroy(new Error(`${target.host} does not answer`)),
        connectMs,
    );

    upstream.on('socket', (socket) => {
        if (!socket.connecting) {
            clearTimeout(connecting);

            return;
        }
        socket.once('connect', () => clearTimeout(connecting));
    });
    upstream.on('close', () => clearTimeout(connecting));
    upstream.on('error', () => {
        if (res.headersSent) {
            res.destroy();

            return;
        }
        res.writeHead(isRefused() ? 403 : 502).end();
    });
    // The phone left: nobody reads the answer any more.
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
};

/**
 * Starts the selective HTTPS MITM proxy for iOS `webview-lens dev`.
 * Also serves the Root CA profile at `/webview-lens.mobileconfig` and `/ca.cer`.
 */
export const startIosMitmProxy = (options: IosMitmProxyOptions): Promise<IosMitmProxy> =>
    startLimitedProxy(options, PROXY_LIMITS);

/** What the commands and the tests add to the public options. */
export interface ProxyInternals {
    /**
     * Asks whether a device on the network may use the proxy; the setup page needs no answer.
     * Default: a private address is enough (`allowClient`).
     */
    approve?: (client: string) => Promise<boolean>;
    /** Whether a client is a program of this computer and not a device on the network. */
    isThisComputer?: (address: string | undefined) => boolean;
    lookup?: LookupAll;
}

/** The CA of the stand, and a word to the person when the iPhone needs something for it. */
const loadRootCa = (
    host: string,
    origin: string,
    dir: string | undefined,
    logger: OverrideLogger,
): CertPair => {
    const rootCa = ensureRootCa({ host, ...(dir === undefined ? {} : { dir }) });

    for (const note of rootCaNotes(rootCa, origin)) logger.error(note);
    if (hasUntiedCa(dir)) {
        logger.error(
            `The certificate of an earlier version is still on this computer. It is tied to no stand and not used any more. Remove it: webview-lens cert remove --remote ${origin}, then start this command again; and on the iPhone: Settings → General → VPN & Device Management → "webview-lens Local CA" → Remove Profile`,
        );
    }

    return rootCa;
};

/** `startIosMitmProxy` for the commands, which ask about a device, and for tests with other limits. */
export const startLimitedProxy = async (
    {
        remote,
        local,
        remoteBase = '',
        localBase = '',
        port = 8888,
        host = '0.0.0.0',
        allowClient = isPrivateNetworkAddress,
        bypassPrefixes = [],
        quietPrefixes = [],
        forwardedHeaders = false,
        allowCredentials = false,
        ca,
        certDir,
        fetchImpl = fetch,
        logger = { request: debugLog.info, error: debugLog.error },
    }: IosMitmProxyOptions,
    limits: ProxyLimits,
    { approve, isThisComputer = isLoopbackClient, lookup }: ProxyInternals = {},
): Promise<IosMitmProxy> => {
    const mapper = createUrlMapper({ remote, local, remoteBase, localBase });
    const targetHost = new URL(mapper.remoteOrigin).hostname;
    const localUrl = new URL(mapper.localOrigin);
    const rootCa = ca ?? loadRootCa(targetHost, mapper.remoteOrigin, certDir, logger);
    const caName = nameOfCa(rootCa.certPem);
    const leafCert = generateLeafCert(targetHost, rootCa);
    const mobileConfig = buildIosMobileConfig(rootCa.certPem);
    const sockets = createSocketSet();
    const readBody = createBodyReader(limits);
    /** Decrypted connections without a whole request yet. */
    const waiting = new Map<net.Socket, NodeJS.Timeout>();
    const stopWaiting = (socket: net.Socket) => {
        clearTimeout(waiting.get(socket));
        waiting.delete(socket);
    };
    const reportLimit = createReporter(logger.error);
    const connectionShare = createShare(limits.clientConnections);
    const requestShare = createShare(limits.clientRequests);
    const keepsPace = createRate(limits.clientBurst, limits.clientBurstMs);
    const guard = createDestinationGuard({ localUrl, lookup });
    const credentials = createCredentialGate({
        local: mapper.localOrigin,
        allowCredentials,
        log: logger.error,
        ...(lookup ? { lookup } : {}),
    });
    /** Not the shared agent: it may hold connections that no device was allowed to open. */
    const networkAgent = new http.Agent({ keepAlive: true });
    let answering = 0;

    const admission = approve ? createAdmission(approve) : undefined;
    /** Whether the device may go on; waits for the answer, but not longer than a phone would. */
    const isLetIn = async (address: string | undefined): Promise<boolean> => {
        if (!admission || isThisComputer(address)) return true;

        const client = address ?? 'unknown';
        const answer = await withTimeout(admission(client), limits.approvalMs);

        if (answer.timedOut) {
            reportLimit(`${client} waits for your answer: press y to let it in, n to refuse it`);

            return false;
        }

        return answer.value;
    };
    /** Closed addresses are for devices only; `onRefused` is called while the client still listens. */
    const routeFor = (
        client: string | undefined,
        { host: name, port: targetPort }: ConnectTarget,
        onRefused = () => {},
    ): Route => {
        let refused = false;
        const isRefused = () => refused;

        if (isThisComputer(client)) return { isRefused };

        const refuseAddress = (address: string) => {
            const shown = `${name.slice(0, 253).replace(/[^\w.:-]/g, '?')}:${targetPort}`;

            debugLog.info(`refused ${client ?? 'unknown'} → ${shown}`, { address });
            refused = true;
            onRefused();
            if (isNowhere(address)) return;
            reportLimit(
                `Proxy refused ${client ?? 'unknown'} → ${shown}: only programs on this computer reach ${address}. A server the phone needs has to listen on the network; open it at this computer's address there instead.`,
            );
        };

        if (net.isIP(name) !== 0 && !guard.allows(name, targetPort)) {
            refuseAddress(name);

            return { isRefused };
        }

        return {
            isRefused,
            lookup: guard.lookupFor(targetPort, refuseAddress),
            agent: networkAgent,
        };
    };

    /** Refuses a request over a limit; the rest of its body is not waited for. */
    const refuse = (res: http.ServerResponse, status: 413 | 503, reason: string) => {
        reportLimit(`Proxy answered ${status}: ${reason}`);
        res.writeHead(status, {
            'content-type': 'text/plain; charset=utf-8',
            connection: 'close',
        });
        res.end(`webview-lens: ${reason}`);
    };

    // Internal HTTP server receiving decrypted TLS sockets for `targetHost`.
    const decryptedServer = http.createServer(async (req, res) => {
        stopWaiting(req.socket);
        if (req.url === INTERCEPT_CHECK_PATH) {
            logger.request(`interception check OK for ${targetHost}`);
            res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'no-store',
            });
            res.end(
                page(
                    'interception check',
                    `<h1>Interception: OK</h1><p>The webview-lens CA is trusted and requests to <b>${targetHost}</b> are served from <code>${mapper.localOrigin}</code>. Open <a href="${mapper.entryUrl}">${mapper.entryUrl}</a>.</p>`,
                ),
            );

            return;
        }

        const client = req.socket.remoteAddress ?? 'unknown';

        if (answering >= limits.requests) {
            refuse(res, 503, `${limits.requests} requests are being answered already`);

            return;
        }
        if (!requestShare.take(client)) {
            refuse(res, 503, `${client} has ${limits.clientRequests} requests being answered`);

            return;
        }

        const left = new AbortController();
        let release = () => {};

        // The page left or was closed: the local server need not go on either.
        res.on('close', () => left.abort());
        answering += 1;
        try {
            const read = await readBody(req);

            if (read.status !== 200) {
                refuse(
                    res,
                    read.status,
                    read.status === 413
                        ? `a request body is over ${megabytes(limits.bodyBytes)}`
                        : `request bodies together are over ${megabytes(limits.totalBodyBytes)}`,
                );

                return;
            }
            release = read.release;

            const { response, ...answer } = await openDecryptedResponse(
                {
                    method: req.method ?? 'GET',
                    url: req.url ?? '/',
                    headers: req.headers,
                    body: read.body,
                    mapper,
                    bypassPrefixes,
                    forwardedHeaders,
                    withholdCredentials: !(await credentials.isOpen()),
                    fetchImpl,
                },
                left.signal,
            );

            release();
            res.statusCode = answer.status;
            for (const [name, value] of Object.entries(answer.headers)) {
                res.setHeader(name, value);
            }
            if (answer.setCookies.length > 0) {
                res.setHeader('set-cookie', answer.setCookies);
            }

            const length = response.headers.get('content-length');

            // fetch has undone the compression, so the length holds only without one.
            if (length && !response.headers.has('content-encoding')) {
                res.setHeader('content-length', length);
            }
            // An event stream may stay silent for long: the page has to know that it is open.
            res.flushHeaders();

            const reqPath = new URL(answer.targetUrl).pathname;

            if (!quietPrefixes.some((prefix) => reqPath.startsWith(prefix))) {
                logger.request(
                    `${answer.status} ${req.method ?? 'GET'} ${reqPath}${answer.bypassed ? ' (bypass)' : ''}`,
                );
            }
            await sendBody(response, res, left.signal);
        } catch (error) {
            if (left.signal.aborted) {
                debugLog.debug(`the page left ${req.method ?? 'GET'} before the answer ended`);

                return;
            }
            logger.error(
                `MITM FAIL ${req.method ?? 'GET'} ${req.url ?? '/'}: ${describeFetchError(error)}`,
            );
            if (res.headersSent) {
                res.destroy();

                return;
            }
            res.statusCode = 502;
            res.end('webview-lens local proxy error');
        } finally {
            release();
            answering -= 1;
            requestShare.giveBack(client);
        }
    });

    decryptedServer.timeout = limits.httpIdleMs;

    // Native WebSocket HMR tunneling over the decrypted HTTPS connection.
    decryptedServer.on('upgrade', async (req, clientSocket, head) => {
        // An HTTP server hands upgrades and CONNECTs a net.Socket; the type says only Duplex.
        if (!(clientSocket instanceof net.Socket)) {
            clientSocket.destroy();

            return;
        }
        stopWaiting(clientSocket);
        // Hot reload may have nothing to say for hours; a phone that is gone is found by keep-alive.
        clientSocket.setTimeout(0);

        const isHttps = localUrl.protocol === 'https:';
        const localPort = Number(localUrl.port) || (isHttps ? 443 : 80);
        const localHost = unbracketHost(localUrl.hostname);
        // Local https dev servers (Vite/Angular `--https`) use self-signed certs: trust them on
        // loopback only.
        const secure = isHttps
            ? {
                  servername: net.isIP(localHost) ? undefined : localHost,
                  rejectUnauthorized: !LOOPBACK_HOSTS.has(localUrl.hostname),
              }
            : undefined;

        let handshake: string;

        try {
            handshake = buildWsUpgradeHandshake(req, mapper, {
                withholdCredentials: !(await credentials.isOpen()),
            });
        } catch {
            clientSocket.destroy();

            return;
        }
        // The page left while the name of the local server was looked up.
        if (clientSocket.destroyed) return;
        sockets.add(
            connectAndPipe(
                localPort,
                localHost,
                clientSocket,
                (upstream) => {
                    upstream.write(handshake);
                    if (head.length > 0) upstream.write(head);
                },
                { secure, connectMs: limits.connectMs },
            ),
        );
    });

    // Outer HTTP proxy + CA download server.
    const serverOptions = { keepAlive: true, keepAliveInitialDelay: limits.keepAliveMs };
    const proxyServer = http.createServer(serverOptions, async (req, res) => {
        const base = `http://${req.headers.host ?? 'localhost'}`;

        if (!URL.canParse(req.url ?? '/', base)) {
            res.writeHead(400).end();

            return;
        }

        const url = new URL(req.url ?? '/', base);

        // With the iPhone's Wi-Fi proxy set, plain http:// traffic arrives in absolute form
        // (`GET http://host/path`): forward it instead of answering with the landing page.
        if (/^http:\/\//i.test(req.url ?? '')) {
            if (!(await isLetIn(req.socket.remoteAddress))) {
                res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
                res.end(notLetInPage());

                return;
            }
            // The phone left while the question was open.
            if (req.socket.destroyed) return;
            if (url.hostname === PROXY_CHECK_HOST) {
                logger.request(`proxy check OK from ${req.socket.remoteAddress ?? 'unknown'}`);
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
                res.end(
                    page(
                        'proxy check',
                        `<h1>Proxy: OK</h1><p>This iPhone sends its traffic through webview-lens. Next: <a href="${mapper.remoteOrigin}${INTERCEPT_CHECK_PATH}">check the CA and interception</a>.</p>`,
                    ),
                );

                return;
            }

            const route = routeFor(req.socket.remoteAddress, {
                host: unbracketHost(url.hostname),
                port: Number(url.port) || 80,
            });

            if (route.isRefused()) {
                res.writeHead(403).end();

                return;
            }
            forwardPlainHttp(req, res, url, route, limits.connectMs);

            return;
        }

        const urlPath = url.pathname;

        if (urlPath === '/webview-lens.mobileconfig') {
            res.writeHead(200, {
                'content-type': 'application/x-apple-aspen-config',
                'content-disposition': 'attachment; filename="webview-lens.mobileconfig"',
            });
            res.end(mobileConfig);

            return;
        }
        if (urlPath === '/ca.cer') {
            res.writeHead(200, {
                'content-type': 'application/x-x509-ca-cert',
                'content-disposition': 'attachment; filename="webview-lens-ca.cer"',
            });
            res.end(rootCa.certPem);

            return;
        }

        const hostHint = detectLanAddresses()[0] ?? 'localhost';

        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(certLandingPage(hostHint, port, mapper.remoteOrigin, caName));
    });

    let connections = 0;
    /** Devices named in the terminal already. */
    const named = new Set<string>();

    proxyServer.timeout = limits.httpIdleMs;
    proxyServer.maxConnections = limits.connections;
    proxyServer.on('drop', () => {
        reportLimit(`Proxy refused a connection: ${limits.connections} are open already`);
    });
    proxyServer.on('connection', (socket: net.Socket) => {
        sockets.add(socket);

        const client = socket.remoteAddress ?? 'unknown';

        if (!allowClient(socket.remoteAddress)) {
            reportLimit(`Proxy refused client ${client} (not a private network)`);
            socket.destroy();

            return;
        }
        connections += 1;
        if (!keepsPace(client)) {
            reportLimit(
                `Proxy refused a connection of ${client}: more than ${limits.clientBurst} new connections in ${limits.clientBurstMs / 1000} s`,
            );
            socket.destroy();

            return;
        }
        if (!connectionShare.take(client)) {
            reportLimit(
                `Proxy refused a connection of ${client}: ${limits.clientConnections} connections are open already`,
            );
            socket.destroy();

            return;
        }
        socket.once('close', () => connectionShare.giveBack(client));
        if (admission || isThisComputer(socket.remoteAddress)) return;
        if (named.has(client) || named.size >= 100) return;
        named.add(client);
        logger.request(
            `${client} uses the proxy. Not your phone? Stop this command: any device on this network can open your local server through it`,
        );
    });

    let lastTlsError = '';
    let lastTlsErrorAt = 0;

    proxyServer.on('connect', async (req, clientSocket, head) => {
        // An HTTP server hands upgrades and CONNECTs a net.Socket; the type says only Duplex.
        if (!(clientSocket instanceof net.Socket)) {
            clientSocket.destroy();

            return;
        }
        // From here on the HTTP server no longer watches this socket.
        clientSocket.setTimeout(0);
        clientSocket.on('error', () => clientSocket.destroy());

        const target = parseConnectTarget(req.url ?? '');

        if (!target) {
            clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');

            return;
        }

        const forbid = () => clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');

        if (!(await isLetIn(clientSocket.remoteAddress))) {
            forbid();
            clientSocket.destroySoon();

            return;
        }
        if (clientSocket.destroyed) return;

        debugLog.debug(
            `CONNECT ${target.host}:${target.port} → ${shouldInterceptHost(target.host, targetHost) ? 'intercept' : 'tunnel'}`,
            { client: clientSocket.remoteAddress },
        );
        if (!shouldInterceptHost(target.host, targetHost)) {
            const route = routeFor(clientSocket.remoteAddress, target, forbid);

            if (route.isRefused()) {
                clientSocket.destroySoon();

                return;
            }
            sockets.add(
                connectAndPipe(
                    target.port,
                    target.host,
                    clientSocket,
                    (upstream) => {
                        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                        if (head.length > 0) upstream.write(head);
                    },
                    {
                        connectMs: limits.connectMs,
                        idleMs: limits.tunnelIdleMs,
                        lookup: route.lookup,
                    },
                ),
            );

            return;
        }

        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        // A client that did not wait for the answer: the start of its handshake, not of a request.
        if (head.length > 0) clientSocket.unshift(head);

        const tlsSocket = new tls.TLSSocket(clientSocket, {
            isServer: true,
            key: leafCert.keyPem,
            cert: leafCert.certPem,
        });

        tlsSocket.on('error', (error) => {
            // One rejected handshake per connection: Safari retries a lot, say it once a minute.
            const message = classifyTlsError(error, caName);
            const now = Date.now();

            if (message !== lastTlsError || now - lastTlsErrorAt > 60_000) logger.error(message);
            lastTlsError = message;
            lastTlsErrorAt = now;
            tlsSocket.destroy();
        });

        waiting.set(
            tlsSocket,
            setTimeout(() => tlsSocket.destroy(), limits.firstRequestMs),
        );
        tlsSocket.on('close', () => stopWaiting(tlsSocket));

        decryptedServer.emit('connection', tlsSocket);
    });

    await new Promise<void>((resolve, reject) => {
        proxyServer.once('error', reject);
        proxyServer.listen(port, host, () => {
            proxyServer.off('error', reject);
            resolve();
        });
    });
    proxyServer.on('error', (error) => logger.error(`Proxy: ${error.message}`));

    const address = proxyServer.address();
    const listeningPort = address && typeof address !== 'string' ? address.port : port;

    return {
        port: listeningPort,
        ca: rootCa,
        targetHost,
        connections: () => connections,
        close: () =>
            new Promise<void>((resolve) => {
                proxyServer.close(() => resolve());
                // Open pages, tunnels and hot reload sockets would otherwise hold close() forever:
                // Node no longer counts a socket as the server's after CONNECT or an upgrade.
                sockets.destroyAll();
                networkAgent.destroy();
            }),
    };
};
