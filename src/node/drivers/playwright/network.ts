// A slow or lost network for a page of the WebKit lab. WebKit of Playwright can be taken off the
// network, but it has no slow one (`Network.emulateNetworkConditions` is Chromium's). So a slow network
// is made here: each request is asked from this process, and its answer is handed to the page when it
// would have come. It comes whole then, not bit by bit, and the browser itself has no time of the
// server for it. WebSockets are as fast as they are.

import { gzipSync } from 'node:zlib';

import { pause } from '../../../core/scope.ts';
import { num } from '../../../shared/decode.ts';
import { bestEffort, errorMessage, isHttpUrl } from '../../../shared/utils.ts';
import { createLogger } from '../../logger.ts';
import { DROP_RESPONSE_HEADERS } from '../../override.ts';
import type { NetworkThrottleProfile } from '../types.ts';
import { type PlaywrightContext, type PlaywrightRoute, summaryOf } from './load.ts';
import { redirectPage } from './redirect-page.ts';

const networkLog = createLogger('lab-network');

/** As browsers do. */
const MAX_REDIRECTS = 20;
/** A local server may compile the page first. */
const ANSWER_TIMEOUT_MS = 120_000;

export interface LabNetwork {
    /** Waits as long as a request and its answer of these sizes, in bytes, would be on the way. */
    hold(size: { sent: number; received: number }): Promise<void>;
    /** From now on nothing gets through. */
    lose(): void;
    isLost(): boolean;
}

export interface LabNetworkOptions {
    /** Undefined: as fast as it is. */
    profile?: NetworkThrottleProfile | undefined;
    signal: AbortSignal;
    now?: () => number;
    wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** One line in each direction: what comes at the same time shares it, one after another. */
const createLine = (bytesPerSecond: number) => {
    let freeAt = 0;

    return {
        /** When `bytes` that may start at `from` have arrived. */
        take: (bytes: number, from: number): number => {
            if (bytes === 0) return from;
            freeAt = Math.max(from, freeAt) + (bytes / bytesPerSecond) * 1000;

            return freeAt;
        },
    };
};

export const createLabNetwork = ({
    profile,
    signal,
    now = () => performance.now(),
    wait = pause,
}: LabNetworkOptions): LabNetwork => {
    const down = profile && createLine(profile.downloadThroughput);
    const up = profile && createLine(profile.uploadThroughput);
    let isLost = false;

    return {
        hold: async ({ sent, received }) => {
            if (!profile || !down || !up) return;

            const start = now();
            const arrived = up.take(sent, start) + profile.latency;

            await wait(down.take(received, arrived) - start, signal);
        },
        lose: () => {
            isLost = true;
        },
        isLost: () => isLost,
    };
};

/** The bytes of an answer on the way. Its body is unpacked here, and one sent in parts has no length. */
export const wireSize = (headers: Readonly<Record<string, string>>, body: Buffer): number => {
    const { 'content-length': length, 'content-encoding': encoding = 'identity' } = headers;
    const given = length === undefined ? undefined : num(Number(length));

    if (given !== undefined) return given;

    return encoding === 'identity' ? body.length : gzipSync(body).length;
};

/**
 * What a browser would keep from the page: another origin's answer that does not allow it. Playwright
 * adds the permission to an answer without one.
 */
const isForbidden = (
    route: PlaywrightRoute,
    headers: Readonly<Record<string, string>>,
): boolean => {
    const request = route.request();
    const { origin } = request.headers();

    return (
        origin !== undefined &&
        !request.isNavigationRequest() &&
        origin !== new URL(request.url()).origin &&
        headers['access-control-allow-origin'] === undefined
    );
};

/** Its own requests, not the ones that a page keeps open: those never end. */
const isEndless = (accept = ''): boolean => accept.includes('text/event-stream');

export interface SlowDownOptions {
    network: LabNetwork;
    signal: AbortSignal;
    /** Requests that are answered elsewhere, by the server behind a stand's origin. */
    isElsewhere: (url: string) => boolean;
    log: (line: string) => void;
}

/** Sets the routes up, before the context has a page. */
export const slowDown = async (
    context: Pick<PlaywrightContext, 'route'>,
    { network, signal, isElsewhere, log }: SlowDownOptions,
): Promise<void> => {
    const answer = async (route: PlaywrightRoute): Promise<void> => {
        const request = route.request();
        const sent = request.postDataBuffer();
        const headers = request.headers();
        const isPage = request.isNavigationRequest();

        if (network.isLost()) return route.abort('internetdisconnected');
        // A file: Playwright does not hand over what the page sends, so the browser has to send it.
        if (isEndless(headers.accept) || (sent === null && headers['content-type'] !== undefined)) {
            await network.hold({ sent: 0, received: 0 });

            return route.continue();
        }

        const response = await route.fetch({
            // The address of a page has to change, and WebKit takes no redirect for an answer.
            maxRedirects: isPage ? 0 : MAX_REDIRECTS,
            timeout: ANSWER_TIMEOUT_MS,
        });
        const status = response.status();
        const given = response.headers();
        const body = await response.body();

        await network.hold({ sent: sent?.length ?? 0, received: wireSize(given, body) });
        if (network.isLost()) return route.abort('internetdisconnected');
        if (isForbidden(route, given)) return route.abort('failed');
        if (status > 299 && status < 400) {
            const { location } = given;
            const keepsMethod = status > 306 || request.method() === 'GET';

            if (!isPage || !location || (keepsMethod && request.method() !== 'GET')) {
                log(
                    `FAIL ${request.method()} ${new URL(request.url()).pathname} answered ${status}: that cannot be handed to this window with --throttle`,
                );

                return route.abort('failed');
            }

            return route.fulfill({
                status: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
                body: redirectPage(new URL(location, request.url()).href),
            });
        }

        return route.fulfill({
            status,
            // The cookies are in the context already.
            headers: Object.fromEntries(
                Object.entries(given).filter(([name]) => !DROP_RESPONSE_HEADERS.has(name)),
            ),
            body,
        });
    };

    await context.route(
        ({ href }) => isHttpUrl(href) && !isElsewhere(href),
        async (route) => {
            try {
                await answer(route);
            } catch (error) {
                if (signal.aborted) return;

                const { origin, pathname } = new URL(route.request().url());

                networkLog.debug(`${origin}${pathname}: ${errorMessage(error)}`);
                log(`FAIL ${route.request().method()} ${pathname}: ${summaryOf(error)}`);
                // Answered already, or gone with the page: the line above is what matters.
                await bestEffort(route.abort('connectionrefused'));
            }
        },
    );
};
