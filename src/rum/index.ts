// Browser side of RUM: Web Vitals and uncaught errors from real users, sent to your own endpoint.
//
// No dependency on a metrics library: feed it from `web-vitals` (onLCP(report)), Next.js
// (useReportWebVitals(report)) or anything else that yields { name, value, rating? }.
// Delivery uses sendBeacon, which survives the WebView being closed: CLS and INP are final only then.

import { isMetricName, isRating, rate, TIMING_NAME_PATTERN } from '../shared/thresholds.ts';
import { beaconTransport, type Transport } from './beacon.ts';
import {
    type ContextInput,
    detectWebViewEnv,
    type MetricLike,
    missingMetrics,
    sanitizeContext,
    sanitizePath,
    type TimingPayload,
    type VitalPayload,
} from './context.ts';
import {
    cleanContext,
    cleanErrorFields,
    COLLECTED,
    createEnvelope,
    type EnvelopeOptions,
    navigationTypeOf,
    type RumEnvelope,
    toRouteTemplate,
} from './envelope.ts';
import { scrubText } from './scrub.ts';

export {
    METRIC_NAMES,
    type MetricName,
    rate,
    type Rating,
    THRESHOLDS,
} from '../shared/thresholds.ts';
export {
    type ContextInput,
    detectWebViewEnv,
    type MetricLike,
    sanitizeContext,
    sanitizePath,
    type TimingPayload,
    type VitalPayload,
    type WebViewEnv,
} from './context.ts';
export {
    type EnvelopeOptions,
    RUM_SCHEMA,
    type RumEnvelope,
    type RumEnvironment,
    type RumFidelity,
} from './envelope.ts';
export {
    beaconTransport,
    isCrossOriginEndpoint,
    isServerRuntime,
    type Transport,
} from './beacon.ts';
// Re-exported and not used here, so that a bundler leaves it out of a page without a queue.
export {
    createDelivery,
    type Delivery,
    type DeliveryOptions,
    type DeliveryStats,
} from './delivery.ts';
export type { DroppedCounts, DropReason } from './batch.ts';

const currentPath = (): string => (typeof location === 'undefined' ? '/' : location.pathname);

/** What a reporter knows of the page around its events. */
interface PageContext {
    /** Whether anything is sent from here: a stand and a developer's computer are left out by default. */
    isCollected: boolean;
    /** Whether events have an envelope, and with it only the fields of its schema. */
    isClean: boolean;
    /** The common part of one event. */
    describePage: () => { path: string; context?: Record<string, string> } & Partial<RumEnvelope>;
}

const createPageContext = (
    path: () => string,
    context: (() => ContextInput) | undefined,
    envelope: EnvelopeOptions | undefined,
): PageContext => {
    if (!envelope) {
        return {
            isCollected: true,
            isClean: false,
            describePage: () => {
                const tags = sanitizeContext(context?.());

                return { path: sanitizePath(path()), ...(tags ? { context: tags } : {}) };
            },
        };
    }

    const { environment, runtime, collect = COLLECTED } = envelope;

    return {
        isCollected: collect.includes(environment),
        isClean: true,
        describePage: () => {
            const tags = cleanContext(context?.());

            return {
                path: sanitizePath(toRouteTemplate(path())),
                ...(tags ? { context: tags } : {}),
                ...createEnvelope(envelope, runtime ?? detectWebViewEnv()),
            };
        },
    };
};

/** What this browser cannot measure, or nothing where it does not say. */
const missingHere = () =>
    typeof PerformanceObserver === 'undefined'
        ? []
        : missingMetrics(
              PerformanceObserver.supportedEntryTypes,
              typeof PerformanceEventTiming !== 'undefined' &&
                  'interactionId' in PerformanceEventTiming.prototype,
          );

interface BaseReporterOptions {
    endpoint?: string;
    /**
     * Path to report. Default: `location.pathname`. Return a route template (`/event/[id]`)
     * to group pages and keep ids out of the data.
     */
    path?: () => string;
    /** Optional context tags attached to every report (appVersion, env, release, etc.). */
    context?: () => ContextInput;
    /**
     * Adds a versioned envelope to every event: schema, event id, environment, runtime, release. Such
     * events carry only the fields of the schema, with queries, tokens, e-mails, long numbers and
     * objects cut out of texts, and values in the path replaced by `:id`; `preview` and `development`
     * send nothing. Without it a reporter sends what it always did.
     */
    envelope?: EnvelopeOptions;
    transport?: Transport;
}

export interface VitalsReporterOptions extends BaseReporterOptions {
    /** Default `/api/vitals`. */
    endpoint?: string;
    /** Share of page loads that report, 0..1, decided once per load. Default 1. */
    sampleRate?: number;
    /** Also print each metric to the console: visible in the WebView DevTools right away. */
    debug?: boolean;
}

/**
 * A callback for metric sources. Create it once (module scope): Next.js re-subscribes when the
 * callback identity changes.
 */
export const createVitalsReporter = ({
    endpoint = '/api/vitals',
    path = currentPath,
    sampleRate = 1,
    context,
    envelope,
    debug = false,
    transport = beaconTransport,
}: VitalsReporterOptions = {}): ((metric: MetricLike) => void) => {
    const { isCollected, isClean, describePage } = createPageContext(path, context, envelope);
    const isSending = Math.random() < sampleRate && isCollected;
    const missing = isClean ? missingHere() : [];
    let isMissingTold = false;

    return (metric) => {
        // Next.js also reports its own metrics (Next.js-hydration and so on).
        if (!isMetricName(metric.name) || !Number.isFinite(metric.value) || metric.value < 0) {
            return;
        }
        // Some sources give 0 for what the browser does not measure: that is not a good value.
        if (metric.value === 0 && missing.includes(metric.name)) return;

        const payload: VitalPayload = {
            name: metric.name,
            value: metric.value,
            rating: isRating(metric.rating) ? metric.rating : rate(metric.name, metric.value),
            ...describePage(),
        };
        const navigationType = isClean
            ? navigationTypeOf(metric.navigationType)
            : metric.navigationType?.slice(0, 40);

        if (navigationType) payload.navigationType = navigationType;

        if (debug) {
            console.info(
                `[webview-lens] ${payload.name} ${payload.rating}`,
                Math.round(payload.value * 1000) / 1000,
            );
        }

        if (!isSending) return;

        const unsupported = isMissingTold ? [] : missing.filter((name) => name !== metric.name);

        if (unsupported.length > 0) payload.unsupported = unsupported;
        isMissingTold = true;
        transport(endpoint, JSON.stringify(payload));
    };
};

export interface TimingReporterOptions extends BaseReporterOptions {
    /** Default `/api/timings`. */
    endpoint?: string;
    sampleRate?: number;
}

/** Reports custom app/bridge timings (e.g. `bridge_init`, `hydration`) over sendBeacon. */
export const createTimingReporter = ({
    endpoint = '/api/timings',
    path = currentPath,
    sampleRate = 1,
    context,
    envelope,
    transport = beaconTransport,
}: TimingReporterOptions = {}): ((name: string, durationMs: number) => void) => {
    const { isCollected, isClean, describePage } = createPageContext(path, context, envelope);
    const isSending = Math.random() < sampleRate && isCollected;

    return (name, durationMs) => {
        if (!TIMING_NAME_PATTERN.test(name) || !Number.isFinite(durationMs) || durationMs < 0) {
            return;
        }
        // The name of an operation, never a value of it: `pay_996700123456` is dropped.
        if (!isSending || (isClean && scrubText(name) !== name)) return;

        const payload: TimingPayload = {
            name,
            duration: durationMs,
            ...describePage(),
        };

        transport(endpoint, JSON.stringify(payload));
    };
};

export interface ErrorReporterOptions extends BaseReporterOptions {
    /** Default `/api/client-log`. */
    endpoint?: string;
    /** Reports per page load; a render loop must not flood the log. Default 10. */
    maxReports?: number;
}

/**
 * Sends `{ message, ...fields }` to the client log endpoint; `createClientLogHandler` reads it. With an
 * `envelope` only `source`, `message`, `stack`, `file`, `line` and `column` are sent, scrubbed.
 */
export const createErrorReporter = ({
    endpoint = '/api/client-log',
    path = currentPath,
    context,
    envelope,
    maxReports = 10,
    transport = beaconTransport,
}: ErrorReporterOptions = {}): ((report: Record<string, unknown>) => void) => {
    const { isCollected, isClean, describePage } = createPageContext(path, context, envelope);
    let sent = 0;
    const seen = new Set<string>();

    return (report) => {
        if (!isCollected || sent >= maxReports) return;

        const fields = isClean ? cleanErrorFields(report) : report;
        const key = `${String(fields.source)}|${String(fields.message)}`;

        if (seen.has(key)) return;
        sent += 1;
        seen.add(key);

        transport(
            endpoint,
            JSON.stringify({
                ...describePage(),
                ...fields,
            }),
        );
    };
};

const describe = (reason: unknown): { message: string; stack?: string } => {
    if (reason instanceof Error) {
        return reason.stack
            ? { message: reason.message, stack: reason.stack }
            : { message: reason.message };
    }

    return { message: String(reason) };
};

/**
 * Reports uncaught errors and unhandled promise rejections. Returns a function that stops it.
 * On the server (SSR / SSG prerender) it does nothing and returns a no-op.
 */
export const captureGlobalErrors = (
    report: (fields: Record<string, unknown>) => void,
    target?: Pick<Window, 'addEventListener' | 'removeEventListener'>,
): (() => void) => {
    // SSR / SSG prerender: nothing to listen to; safe to call from shared app setup code.
    if (!target && typeof window === 'undefined') return () => undefined;

    const host = target ?? window;
    const onError = (event: ErrorEvent) => {
        report({
            source: 'window.error',
            ...describe(event.error ?? event.message),
            file: event.filename,
            line: event.lineno,
            column: event.colno,
        });
    };
    const onRejection = (event: PromiseRejectionEvent) => {
        report({ source: 'unhandledrejection', ...describe(event.reason) });
    };

    host.addEventListener('error', onError);
    host.addEventListener('unhandledrejection', onRejection);

    return () => {
        host.removeEventListener('error', onError);
        host.removeEventListener('unhandledrejection', onRejection);
    };
};
