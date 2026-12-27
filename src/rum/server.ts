// Server side of RUM: request handlers on the Fetch API (Request → Response), so they plug into
// Next.js route handlers, Hono, Bun, Deno or a Node adapter without a framework dependency.
//
// The endpoints are public: any client can post to them. Bodies are read as a stream and cut at
// the limit, then checked field by field; only checked fields reach your callback.

import {
    CONTEXT_KEY_PATTERN,
    isMetricName,
    isRating,
    MAX_CONTEXT_KEYS,
    MAX_CONTEXT_VALUE_LENGTH,
    MAX_PATH_LENGTH,
    METRIC_NAMES,
    type MetricName,
    PATH_PATTERN,
    rate,
    TIMING_NAME_PATTERN,
} from '../shared/thresholds.ts';
import { redactSecrets } from '../node/redact.ts';
import { list, oneOf, parseJson } from '../shared/decode.ts';
import { isRecord } from '../shared/utils.ts';

export {
    createMetricsHandler,
    createRumAggregator,
    escapePromLabel,
    type MetricsHandlerOptions,
    type RumAggregator,
    type RumAggregatorOptions,
    type RumSnapshot,
    type TimingSummary,
    toPrometheusText,
    type VitalSummary,
} from './aggregator.ts';
export {
    estimateQuantile,
    type HistogramBuckets,
    type HistogramSeries,
    type QuantileEstimate,
} from './histogram.ts';
export {
    type DroppedCounter,
    type ErrorCounter,
    mergeReports,
    RUM_REPORT_SCHEMA,
    type RumReport,
    type SeriesOverflow,
    type TimingTotals,
    type UnsupportedCounter,
    type VitalTotals,
} from './report.ts';
export {
    createPrometheusSink,
    type PrometheusSink,
    type PrometheusSinkOptions,
} from './prometheus.ts';
export {
    createMetricsPipeline,
    type ErrorMetric,
    type MetricBatch,
    type MetricEvent,
    type MetricsPipeline,
    type MetricsPipelineOptions,
    type MetricsSink,
    type PipelineStats,
    type SinkFailure,
    type SinkStats,
    type SinkWriteResult,
} from './sinks.ts';
import { batchOf, type DroppedCounts, type RumBatch } from './batch.ts';
import { sanitizePath, type TimingPayload, type VitalPayload } from './context.ts';
import {
    cleanContext,
    cleanErrorFields,
    navigationTypeOf,
    parseEnvelope,
    type RumEnvelope,
    toRouteTemplate,
} from './envelope.ts';
import {
    type AllowOrigin,
    createBudget,
    findRefusal,
    type GuardOptions,
    isOriginAllowed,
    type Refusal,
    type RefusedReason,
    type WithinBudget,
} from './guard.ts';
import { scrubText } from './scrub.ts';

export type { DroppedCounts, DropReason } from './batch.ts';
export { RUM_SCHEMA, type RumEnvelope, type RumEnvironment, type RumFidelity } from './envelope.ts';
export {
    type AllowOrigin,
    createRateLimiter,
    type GuardOptions,
    type RateLimiter,
    type RateLimiterOptions,
    type RefusedReason,
} from './guard.ts';

/** A vital as the handler hands it to `onMetric`: the shape the browser reporter sends. */
export type VitalMetric = VitalPayload;

/** A custom timing as the handler hands it to `onTiming`. */
export type TimingMetric = TimingPayload;

export type RejectReason = 'method' | 'too-large' | 'invalid';

/**
 * Request body as text, at most maxBytes. Reading stops at the limit, so a huge body (chunked,
 * without Content-Length too) never sits in memory whole. null: the body is over the limit.
 */
export async function readLimitedText(request: Request, maxBytes: number): Promise<string | null> {
    if (Number(request.headers.get('content-length')) > maxBytes) return null;
    if (!request.body) return '';

    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;

    for (;;) {
        const { done, value } = await reader.read();

        if (done) break;

        size += value.byteLength;

        if (size > maxBytes) {
            await reader.cancel();

            return null;
        }

        chunks.push(value);
    }

    const all = new Uint8Array(size);
    let offset = 0;

    for (const chunk of chunks) {
        all.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return new TextDecoder().decode(all);
}

const isValidPath = (value: unknown): value is string =>
    typeof value === 'string' && value.length <= MAX_PATH_LENGTH && PATH_PATTERN.test(value);

/** Validates optional context tags; returns undefined when absent or null when malformed. */
export const parseContext = (input: unknown): Record<string, string> | undefined | null => {
    if (input === undefined) return undefined;
    if (!isRecord(input)) return null;

    const entries = Object.entries(input);

    if (entries.length > MAX_CONTEXT_KEYS) return null;

    const out: Record<string, string> = {};

    for (const [key, value] of entries) {
        if (!CONTEXT_KEY_PATTERN.test(key) || key === '__proto__' || key === 'constructor') {
            return null;
        }
        if (typeof value !== 'string' || value.length > MAX_CONTEXT_VALUE_LENGTH) return null;
        out[key] = value;
    }

    return out;
};

export interface ParseOptions {
    /**
     * Also clean bodies without an envelope, from clients that do not send one. Default true: false
     * takes them as they are, as 0.4.2 did.
     */
    scrubLegacy?: boolean;
}

export interface VitalParseOptions extends ParseOptions {
    /**
     * Rates the value here, by the thresholds of web.dev, and does not trust the rating in the body.
     * Default true: false keeps the rating of the page, as 0.4.2 did.
     */
    recalculateRating?: boolean;
}

/** The rules of the page once more, and those that need a newer engine: anyone can post here. */
const scrubOnServer = (text: string): string => redactSecrets(scrubText(text));

interface PageFields extends Partial<RumEnvelope> {
    path: string;
    context?: Record<string, string>;
}

/** The common part of a body, and whether it is held to the schema. null: broken. */
const parsePage = (
    input: Record<string, unknown>,
    { scrubLegacy = true }: ParseOptions = {},
): { page: PageFields; isClean: boolean } | null => {
    const { path } = input;
    const envelope = parseEnvelope(input);
    const context = parseContext(input.context);

    if (envelope === null || context === null || !isValidPath(path)) return null;

    const isClean = envelope !== undefined || scrubLegacy;
    const tags = isClean ? cleanContext(context, scrubOnServer) : context;

    return {
        isClean,
        page: {
            path: isClean ? sanitizePath(toRouteTemplate(path)) : path,
            ...(tags ? { context: tags } : {}),
            ...envelope,
        },
    };
};

const metricNameOf = oneOf(METRIC_NAMES);

/** Web Vitals the browser cannot measure; null: not a list of them, or the measured one is in it. */
const parseUnsupported = (
    input: unknown,
    measured: MetricName,
): MetricName[] | undefined | null => {
    if (input === undefined) return undefined;

    const names = list(metricNameOf)(input);

    if (names === undefined || names.includes(measured)) return null;

    return METRIC_NAMES.filter((name) => names.includes(name));
};

/** A metric from `createVitalsReporter`, or null for anything else. */
export const parseVital = (
    input: unknown,
    { recalculateRating = true, ...options }: VitalParseOptions = {},
): VitalMetric | null => {
    if (!isRecord(input)) return null;

    const { name, value, rating, navigationType } = input;

    if (!isMetricName(name) || !isRating(rating)) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;

    const parsed = parsePage(input, options);

    if (parsed === null) return null;
    if (
        navigationType !== undefined &&
        (typeof navigationType !== 'string' || navigationType.length > 40)
    ) {
        return null;
    }

    const { page, isClean } = parsed;
    const unsupported = page.schema ? parseUnsupported(input.unsupported, name) : undefined;
    const navigation = isClean ? navigationTypeOf(navigationType) : navigationType;

    if (unsupported === null) return null;

    return {
        name,
        value,
        rating: recalculateRating ? rate(name, value) : rating,
        ...page,
        ...(navigation !== undefined ? { navigationType: navigation } : {}),
        ...(unsupported ? { unsupported } : {}),
    };
};

/** A custom timing from `createTimingReporter`, or null for anything else. */
export const parseTiming = (input: unknown, options: ParseOptions = {}): TimingMetric | null => {
    if (!isRecord(input)) return null;

    const { name, duration } = input;

    if (typeof name !== 'string' || !TIMING_NAME_PATTERN.test(name)) return null;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) return null;

    const parsed = parsePage(input, options);

    if (parsed === null || (parsed.isClean && scrubOnServer(name) !== name)) return null;

    return { name, duration, ...parsed.page };
};

const empty = (status: number, headers?: Record<string, string>) =>
    new Response(null, headers ? { status, headers } : { status });

const rejectResponse = (reason: RejectReason, allow = 'POST') =>
    reason === 'method' ? empty(STATUS[reason], { allow }) : empty(STATUS[reason]);

const STATUS: Record<RejectReason | RefusedReason, number> = {
    method: 405,
    'too-large': 413,
    invalid: 400,
    origin: 403,
    'rate-limit': 429,
    unauthorized: 403,
    timeout: 503,
};

/** A page of another origin sees `Retry-After` only when it is exposed. */
const refuseResponse = ({ reason, retryAfter }: Refusal): Response =>
    empty(
        STATUS[reason],
        retryAfter !== undefined && Number.isFinite(retryAfter)
            ? {
                  'retry-after': String(retryAfter),
                  'access-control-expose-headers': 'retry-after',
              }
            : undefined,
    );

/** CORS response headers for an allowed cross-origin request; empty for anything else. */
export const corsHeaders = (
    allowOrigin: AllowOrigin | undefined,
    origin: string | null,
): Record<string, string> =>
    origin && isOriginAllowed(allowOrigin, origin)
        ? { 'access-control-allow-origin': origin, vary: 'origin' }
        : {};

const withHeaders = (response: Response, headers: Record<string, string>): Response => {
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);

    return response;
};

export interface BatchLimits {
    /** Default 64 KiB. */
    maxBytes?: number;
    /** Default 50. */
    maxEvents?: number;
}

/** Events the queue of a page gave up, and where: the numbers of a stand are not those of production. */
export interface DroppedEvents extends Partial<Pick<RumEnvelope, 'environment' | 'runtime'>> {
    counts: DroppedCounts;
}

export interface BatchOptions {
    /**
     * Also takes batches of `createDelivery`, up to these limits; each event is checked as a single
     * one and reaches the callback once, also when the page sends it again. Default false.
     */
    batch?: boolean | BatchLimits;
    /** With `batch`: what a page gave up before this batch. Give it to `recordDropped`. */
    onDropped?: (dropped: DroppedEvents, request: Request) => void | Promise<void>;
}

const batchLimitsOf = (batch: boolean | BatchLimits): Required<BatchLimits> | undefined => {
    if (batch === false) return undefined;

    const { maxBytes = 64 * 1024, maxEvents = 50 } = batch === true ? {} : batch;

    return { maxBytes, maxEvents };
};

/** Events a handler remembers. One sent again comes within minutes. */
const MAX_REMEMBERED = 10_000;

/**
 * Runs the work of a key once. A second call waits for the first and shares its result; work that
 * failed is forgotten, so it can be done again.
 */
const createOnce = (): ((key: string, work: () => void | Promise<void>) => Promise<void>) => {
    const done = new Map<string, Promise<void>>();

    return (key, work) => {
        const known = done.get(key);

        if (known) return known;

        const result = (async () => work())();

        done.set(key, result);
        result.catch(() => done.delete(key));
        for (const oldest of done.keys()) {
            if (done.size <= MAX_REMEMBERED) break;
            done.delete(oldest);
        }

        return result;
    };
};

const envelopeOf = (event: unknown): RumEnvelope | undefined =>
    isRecord(event) ? (parseEnvelope(event) ?? undefined) : undefined;

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** The size of an event of a batch. Lists in lists by the thousand can be read but not written again. */
const eventSize = (event: unknown): number => {
    try {
        return byteLength(JSON.stringify(event));
    } catch {
        return Infinity;
    }
};

interface JsonPostHandlerConfig<T> {
    maxBytes: number;
    parse: (body: unknown, request: Request) => T | null;
    onValid: (payload: T, request: Request) => void | Promise<void>;
    onReject?: ((reason: RejectReason, request: Request) => void) | undefined;
    allowOrigin?: AllowOrigin | undefined;
    batch: boolean | BatchLimits;
    onDropped?: BatchOptions['onDropped'];
    guard: GuardOptions;
}

/**
 * Shared Fetch API POST pipeline: CORS preflight for allowed origins, method guard (405+Allow), the
 * guard of the owner (403, 429), streaming cap (413), JSON parse & validate (400), callback (503 when it
 * is late), 204. Whatever is turned away has reached no callback and is not remembered.
 */
const createJsonPostHandler = <T>({
    maxBytes,
    parse,
    onValid,
    onReject,
    allowOrigin,
    batch,
    onDropped,
    guard,
}: JsonPostHandlerConfig<T>) => {
    const limits = batchLimitsOf(batch);
    const once = createOnce();

    /**
     * One after another, so that a callback that fails (500) or is late (503) leaves the rest for the
     * next attempt. False: the time was over first.
     */
    const takeBatch = async (
        { batchId, dropped, events }: RumBatch,
        request: Request,
        within: WithinBudget,
    ): Promise<boolean> => {
        for (const [index, event] of events.entries()) {
            const isTooLarge = eventSize(event) > maxBytes;
            const payload = isTooLarge ? null : parse(event, request);

            if (payload === null) {
                onReject?.(isTooLarge ? 'too-large' : 'invalid', request);
                continue;
            }

            const taken = await within(
                once(envelopeOf(event)?.eventId ?? `${batchId}:${index}`, () =>
                    onValid(payload, request),
                ),
            );

            if (taken.timedOut) return false;
        }

        if (!onDropped || Object.keys(dropped).length === 0) return true;

        // A page has one environment and one container, so any of its events tells them.
        const { environment, runtime } = envelopeOf(events[0]) ?? {};

        const told = await within(
            once(batchId, () =>
                onDropped(
                    {
                        counts: dropped,
                        ...(environment ? { environment } : {}),
                        ...(runtime ? { runtime } : {}),
                    },
                    request,
                ),
            ),
        );

        return !told.timedOut;
    };

    return async (request: Request): Promise<Response> => {
        const cors = corsHeaders(allowOrigin, request.headers.get('origin'));
        const reject = (reason: RejectReason) => {
            onReject?.(reason, request);

            return withHeaders(rejectResponse(reason, 'POST'), cors);
        };
        const refuse = (refusal: Refusal) => {
            guard.onRefused?.(refusal.reason, request);

            return withHeaders(refuseResponse(refusal), cors);
        };

        if (request.method === 'OPTIONS' && Object.keys(cors).length > 0) {
            return empty(204, {
                ...cors,
                'access-control-allow-methods': 'POST',
                'access-control-allow-headers': 'content-type',
                'access-control-max-age': '86400',
            });
        }
        if (request.method !== 'POST') return reject('method');

        const within = createBudget(guard.timeout);
        const refusal = await findRefusal(request, guard, within);

        if (refusal) return refuse(refusal);

        const text = await readLimitedText(
            request,
            Math.max(maxBytes, limits?.maxBytes ?? 0),
        ).catch(() => null);

        if (text === null) return reject('too-large');

        const body = parseJson(text);
        const received = limits && batchOf(body);

        if (limits && received) {
            if (received.events.length > limits.maxEvents) return reject('too-large');

            const isTaken = await takeBatch(received, request, within);

            return isTaken ? withHeaders(empty(204), cors) : refuse({ reason: 'timeout' });
        }
        if (limits && byteLength(text) > maxBytes) return reject('too-large');

        const payload = parse(body, request);

        if (payload === null) return reject('invalid');

        const eventId = limits && envelopeOf(body)?.eventId;
        const store = async () => onValid(payload, request);
        const taken = await within(eventId ? once(eventId, store) : store());

        return taken.timedOut ? refuse({ reason: 'timeout' }) : withHeaders(empty(204), cors);
    };
};

export interface VitalsHandlerOptions extends VitalParseOptions, BatchOptions, GuardOptions {
    /**
     * Pages of other origins that may read the answer (CORS; SSG on another host). Default: none. It keeps
     * nobody from posting: that is `onlyFrom`.
     */
    allowOrigin?: AllowOrigin;
    onMetric: (metric: VitalMetric, request: Request) => void | Promise<void>;
    onReject?: (reason: RejectReason, request: Request) => void;
    /** One metric is a couple of hundred bytes. Default 2 KiB. */
    maxBytes?: number;
}

/**
 * Handler for POST /api/vitals.
 *
 * @example Next.js: `export const POST = createVitalsHandler({ onMetric: (m) => log.info(m) });`
 */
export const createVitalsHandler = ({
    onMetric,
    onReject,
    allowOrigin,
    scrubLegacy = true,
    recalculateRating = true,
    batch = false,
    onDropped,
    maxBytes = 2 * 1024,
    ...guard
}: VitalsHandlerOptions) =>
    createJsonPostHandler({
        maxBytes,
        parse: (body) => parseVital(body, { scrubLegacy, recalculateRating }),
        onValid: onMetric,
        onReject,
        allowOrigin,
        batch,
        onDropped,
        guard,
    });

export interface TimingsHandlerOptions extends ParseOptions, BatchOptions, GuardOptions {
    /**
     * Pages of other origins that may read the answer (CORS; SSG on another host). Default: none. It keeps
     * nobody from posting: that is `onlyFrom`.
     */
    allowOrigin?: AllowOrigin;
    onTiming: (timing: TimingMetric, request: Request) => void | Promise<void>;
    onReject?: (reason: RejectReason, request: Request) => void;
    /** Default 2 KiB. */
    maxBytes?: number;
}

/** Handler for POST /api/timings: custom app/bridge timings from `createTimingReporter`. */
export const createTimingsHandler = ({
    onTiming,
    onReject,
    allowOrigin,
    scrubLegacy = true,
    batch = false,
    onDropped,
    maxBytes = 2 * 1024,
    ...guard
}: TimingsHandlerOptions) =>
    createJsonPostHandler({
        maxBytes,
        parse: (body) => parseTiming(body, { scrubLegacy }),
        onValid: onTiming,
        onReject,
        allowOrigin,
        batch,
        onDropped,
        guard,
    });

/** The address of a page as it may be stored: no query, fragment or credentials, a template of the path. */
const cleanAddress = (address: string): string => {
    if (!URL.canParse(address)) return scrubOnServer(address);

    const { protocol, host, pathname } = new URL(address);

    return `${protocol}//${host}${toRouteTemplate(pathname)}`;
};

/** The fields of an error report that is held to the schema, as in the page; null: broken. */
const parseErrorReport = (body: Record<string, unknown>): Record<string, unknown> | null => {
    const { path } = body;
    const fields = cleanErrorFields(body, scrubOnServer);

    if (parseEnvelope(body) !== undefined) {
        const parsed = parsePage(body);

        return parsed && { ...parsed.page, ...fields };
    }

    // It may come from other code than ours: what does not fit is left out, and no page is made up.
    const context = cleanContext(parseContext(body.context) ?? undefined, scrubOnServer);

    return {
        ...(typeof path === 'string' ? { path: sanitizePath(toRouteTemplate(path)) } : {}),
        ...(context ? { context } : {}),
        ...fields,
    };
};

export interface ClientLogEntry {
    message: string;
    fields: Record<string, unknown>;
    userAgent: string | null;
    referer: string | null;
}

export interface ClientLogHandlerOptions extends ParseOptions, BatchOptions, GuardOptions {
    /**
     * Pages of other origins that may read the answer (CORS; SSG on another host). Default: none. It keeps
     * nobody from posting: that is `onlyFrom`.
     */
    allowOrigin?: AllowOrigin;
    onLog: (entry: ClientLogEntry, request: Request) => void | Promise<void>;
    onReject?: (reason: RejectReason, request: Request) => void;
    /** Default 16 KiB. */
    maxBytes?: number;
    /** Default 20. */
    maxFields?: number;
    /** Longer strings are cut and end with `…`. Default 1000. */
    maxValueLength?: number;
}

/** Handler for POST /api/client-log: errors from the browser, so the server log shows them. */
export const createClientLogHandler = ({
    onLog,
    onReject,
    allowOrigin,
    scrubLegacy = true,
    batch = false,
    onDropped,
    maxBytes = 16 * 1024,
    maxFields = 20,
    maxValueLength = 1000,
    ...guard
}: ClientLogHandlerOptions) => {
    const truncate = (value: unknown): unknown =>
        typeof value === 'string' && value.length > maxValueLength
            ? `${value.slice(0, maxValueLength)}…`
            : value;

    return createJsonPostHandler<ClientLogEntry>({
        maxBytes,
        onReject,
        allowOrigin,
        batch,
        onDropped,
        guard,
        onValid: onLog,
        parse: (body, request) => {
            if (!isRecord(body) || Object.keys(body).length > maxFields) return null;

            const isClean = scrubLegacy || parseEnvelope(body) !== undefined;
            const report = isClean ? parseErrorReport(body) : body;

            if (report === null) return null;

            const { message, ...rest } = Object.fromEntries(
                Object.entries(report).map(([key, value]) => [key, truncate(value)]),
            );
            const clean = (header: string | null, scrub: (text: string) => string) =>
                header !== null && isClean ? scrub(header) : header;

            return {
                message: typeof message === 'string' ? message : 'browser error',
                fields: rest,
                userAgent: clean(request.headers.get('user-agent'), scrubOnServer),
                referer: clean(request.headers.get('referer'), cleanAddress),
            };
        },
    });
};

/** Structural subset of Node's `http.IncomingMessage` so this module stays Edge-runtime safe. */
export interface NodeIncomingMessage extends AsyncIterable<Uint8Array | string> {
    // `| undefined` as in Node's own types, so an http.IncomingMessage fits as it is.
    method?: string | undefined;
    url?: string | undefined;
    headers: Record<string, string | string[] | undefined>;
    socket?: { remoteAddress?: string | undefined } | undefined;
}

/** Structural subset of Node's `http.ServerResponse`. */
export interface NodeServerResponse {
    statusCode: number;
    setHeader(name: string, value: string): unknown;
    end(chunk?: Uint8Array | string): unknown;
}

export interface NodeHandlerOptions {
    /**
     * Name of a header to put the address of the connection into, for the `key` of a rate limiter; what
     * the client sent under this name is replaced. Behind a proxy that address is the proxy's: leave
     * this out and read the header that the proxy sets.
     */
    addressHeader?: string;
}

/**
 * Adapts a Fetch API handler (`createVitalsHandler` / `createClientLogHandler`) to `node:http`,
 * Express, Connect, or NestJS without any runtime dependencies.
 */
export const toNodeHandler =
    (
        handler: (request: Request) => Promise<Response>,
        { addressHeader }: NodeHandlerOptions = {},
    ) =>
    async (req: NodeIncomingMessage, res: NodeServerResponse): Promise<void> => {
        let response: Response;

        try {
            response = await handler(toFetchRequest(req, addressHeader));
        } catch {
            // A throwing callback or a malformed Host header must not become an unhandled
            // rejection that takes down a bare node:http server.
            res.statusCode = 500;
            res.end();

            return;
        }

        res.statusCode = response.status;
        response.headers.forEach((value, name) => res.setHeader(name, value));

        if (!response.body) {
            res.end();

            return;
        }

        res.end(new Uint8Array(await response.arrayBuffer()));
    };

const toFetchRequest = (req: NodeIncomingMessage, addressHeader?: string): Request => {
    const method = req.method ?? 'GET';
    const rawHost = req.headers.host;
    const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost) ?? 'localhost';
    const url = new URL(req.url ?? '/', `http://${host}`).toString();
    const headers = new Headers();

    for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (!Array.isArray(value)) {
            headers.set(name, value);
            continue;
        }
        for (const item of value) headers.append(name, item);
    }
    if (addressHeader !== undefined) headers.set(addressHeader, req.socket?.remoteAddress ?? '');

    const init: RequestInit & { duplex?: 'half' } = { method, headers };

    if (method !== 'GET' && method !== 'HEAD') {
        const iterator = req[Symbol.asyncIterator]();
        const encoder = new TextEncoder();

        init.body = new ReadableStream<Uint8Array>({
            async pull(controller) {
                const { done, value } = await iterator.next();

                if (done) {
                    controller.close();

                    return;
                }
                controller.enqueue(typeof value === 'string' ? encoder.encode(value) : value);
            },
            cancel() {
                void iterator.return?.();
            },
        });
        init.duplex = 'half';
    }

    return new Request(url, init);
};
