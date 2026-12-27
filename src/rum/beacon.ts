// How a body leaves the page: sendBeacon, or `fetch` with keepalive. Used by the reporters as they are
// and by the queue of delivery.ts.

/** Sends a JSON body to an endpoint without waiting for the answer. */
export type Transport = (endpoint: string, body: string) => void;

/** True during SSR / SSG prerender (Node, Deno, Bun, Edge workers): no document to report from. */
export const isServerRuntime = (): boolean =>
    typeof window === 'undefined' || typeof document === 'undefined';

/**
 * Whether `endpoint` is on another origin than the page (an SSG site on a CDN posting to an API
 * host). Relative endpoints are same-origin.
 */
export const isCrossOriginEndpoint = (
    endpoint: string,
    pageHref: string = typeof location === 'undefined' ? '' : location.href,
): boolean => {
    if (!pageHref) return false;
    try {
        return new URL(endpoint, pageHref).origin !== new URL(pageHref).origin;
    } catch {
        return false;
    }
};

const contentTypeFor = (endpoint: string): string =>
    isCrossOriginEndpoint(endpoint) ? 'text/plain;charset=UTF-8' : 'application/json';

/** Whether the browser took the body to send it later, also after the page is gone. Not that it arrived. */
export const sendAsBeacon = (endpoint: string, body: string): boolean => {
    try {
        return (
            typeof navigator !== 'undefined' &&
            typeof navigator.sendBeacon === 'function' &&
            navigator.sendBeacon(endpoint, new Blob([body], { type: contentTypeFor(endpoint) }))
        );
    } catch {
        // An address the browser cannot read, for one: the app must not see an error of its metrics.
        return false;
    }
};

/**
 * The answer of the server, for a request that goes on when the page is closed meanwhile. `async`, so
 * that a `fetch` replaced by one that throws rejects here and does not throw into the app.
 */
export const postKeepalive = async (
    endpoint: string,
    body: string,
    init: RequestInit = {},
): Promise<Response> =>
    fetch(endpoint, {
        method: 'POST',
        body,
        keepalive: true,
        headers: { 'content-type': contentTypeFor(endpoint) },
        ...init,
    });

/**
 * sendBeacon, or one `fetch` with keepalive if the beacon is unavailable, refused or throws. A no-op on the
 * server, so reporters can be created in code shared by SSR and the browser.
 *
 * Same-origin bodies go as `application/json`. Cross-origin ones go as `text/plain`, a CORS-safelisted
 * type that needs no preflight; the handlers parse the body whatever its Content-Type.
 */
export const beaconTransport: Transport = (endpoint, body) => {
    if (isServerRuntime()) return;

    if (sendAsBeacon(endpoint, body)) return;

    // Fire-and-forget telemetry: a lost beacon must never surface as an app error.
    postKeepalive(endpoint, body).catch(() => undefined);
};
