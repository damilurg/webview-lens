// WebKit without a phone: the build of WebKit that Playwright brings, with pages in contexts of
// their own. It is neither an iPhone nor the iOS Simulator, so it is not among the providers of
// phones (src/cli/providers.ts): no command takes it in place of a phone that is not there.

import type { DeviceProfile, Orientation, Size } from '../../../core/device-profile.ts';
import { createScope, untilAborted } from '../../../core/scope.ts';
import { bestEffort, errorMessage, isHttpUrl } from '../../../shared/utils.ts';
import { isFile } from '../../fs-utils.ts';
import { createLogger } from '../../logger.ts';
import {
    type Playwright,
    type PlaywrightBrowser,
    type PlaywrightContextOptions,
    type PlaywrightPage,
    type PlaywrightPictureOptions,
    summaryOf,
} from './load.ts';
import { type LabOriginOptions, serveOrigin } from './origin.ts';

const labLog = createLogger('webkit-lab');

const LAUNCH_TIMEOUT_MS = 30_000;
/** Until the answer begins: a local server may compile the page first. */
const OPEN_TIMEOUT_MS = 120_000;
const PICTURE_TIMEOUT_MS = 15_000;

export interface LabPageOptions {
    url: string;
    /** Its size, pixels, touch and user agent are what the page gets. */
    profile: DeviceProfile;
    /** Default: portrait. */
    orientation?: Orientation;
    /** `url` is at the origin of a stand and is answered by a local server. */
    origin?: LabOriginOptions;
    /** The window went to another origin than that of `url`, or came back to it. */
    onOrigin?: (origin: string) => void;
    /** Run in every document before its own scripts. */
    initScripts?: readonly string[];
    /** Gives up on a page that has not opened yet. */
    signal?: AbortSignal;
}

export interface LabPage {
    /** The value of an expression in the page, by value. Rejects when it throws. */
    evaluate(expression: string): Promise<unknown>;
    /** Lays the page out again in another size, as a turned phone or a smaller WebView does. */
    resize(size: Size): Promise<void>;
    /** The status that the server answered the address with. */
    readonly status: number | undefined;
    /**
     * Settles when the page has asked for nothing for half a second, or after `timeoutMs`: one that asks
     * again and again is never quiet, and that is no error.
     */
    quiet(timeoutMs: number): Promise<void>;
    /**
     * A PNG with a pixel for each CSS px: of what is in the window, or of the first element that a CSS
     * selector finds. Whatever the page shows is in it: src/node/lab-picture.ts covers what was typed.
     */
    picture(options?: { element?: string }): Promise<Buffer>;
    /** Closes the page with its cookies and storage. Later calls change nothing. */
    close(): Promise<void>;
    /** Settles when the page is gone, also when its window was closed by hand. */
    readonly closed: Promise<void>;
}

export interface WebKitLab {
    /** The versions of WebKit, as Playwright names it, and of Playwright. */
    readonly engine: { readonly webkit: string; readonly playwright: string };
    /** Opens an address in a context of its own: no cookies or storage of another page or browser. */
    openPage(options: LabPageOptions): Promise<LabPage>;
    close(): Promise<void>;
    readonly closed: Promise<void>;
}

/**
 * With `hasTouch` a page of Playwright's WebKit has touch events and `pointer: coarse`, but reads 0
 * touch points (seen with 1.66.1 on a Mac), and some sites take that for no touch. 5 is the number in
 * the WebKit patch that added the property (https://bugs.webkit.org/show_bug.cgi?id=198468) and what
 * an iPad gave (https://developer.apple.com/forums/thread/119186). Not read on an iPhone yet.
 */
const TOUCH_POINTS_SCRIPT = `Object.defineProperty(Navigator.prototype, 'maxTouchPoints', {
    configurable: true,
    enumerable: true,
    get: () => 5,
});`;

const contextOptions = (
    { viewport, screen, deviceScaleFactor, touch, userAgent }: DeviceProfile,
    orientation: Orientation,
): PlaywrightContextOptions => ({
    viewport: viewport[orientation],
    screen,
    deviceScaleFactor,
    hasTouch: touch,
    isMobile: true,
    userAgent,
});

const PICTURE: PlaywrightPictureOptions = {
    type: 'png',
    scale: 'css',
    animations: 'disabled',
    caret: 'hide',
    timeout: PICTURE_TIMEOUT_MS,
};

/** `css=`: without it Playwright takes `text=…` and `//…` as well, which the page itself does not know. */
const cssLocator = (page: PlaywrightPage, selector: string) =>
    page.locator(`css=${selector}`).first();

/** Tells when the page itself, not a frame in it, is at another origin than before. */
const watchOrigin = (
    page: PlaywrightPage,
    start: string,
    onOrigin: (origin: string) => void,
): void => {
    let current = start;

    page.on('framenavigated', (frame) => {
        // about:blank and the page of an error have no origin.
        if (frame.parentFrame() !== null || !isHttpUrl(frame.url())) return;

        const { origin } = new URL(frame.url());

        if (origin === current) return;
        current = origin;
        onOrigin(origin);
    });
};

/** Where the browser would be; undefined when there is none for this system. */
const browserPath = ({ webkit }: Playwright): string | undefined => {
    try {
        return webkit.executablePath();
    } catch {
        // Its only reason: "Browser is not supported on current platform".
        return undefined;
    }
};

const checkBrowser = (playwright: Playwright): void => {
    const file = browserPath(playwright);

    if (!file) {
        throw new Error(`Playwright ${playwright.version} has no WebKit for this system`);
    }
    if (!isFile(file)) {
        throw new Error(
            `WebKit for Playwright ${playwright.version} is not downloaded. In the project folder run \`npx playwright install webkit\``,
        );
    }
};

/** What to do about a browser that did not start. The whole message is in the log. */
const launchError = (error: unknown): Error => {
    const message = errorMessage(error);

    labLog.debug(`launch failed: ${message}`);
    if (message.includes('missing dependencies')) {
        return new Error(
            'WebKit did not start: system libraries are missing. Run `npx playwright install-deps webkit` (it asks for administrator rights)',
            { cause: error },
        );
    }
    if (message.includes('XServer')) {
        return new Error(
            'WebKit did not start: this computer has no display to show its window on',
            { cause: error },
        );
    }

    return new Error(`WebKit did not start: ${summaryOf(error)}`, { cause: error });
};

export interface WebKitLabOptions {
    playwright: Playwright;
    /** Without a window. Default: false. */
    headless?: boolean;
}

/** Starts WebKit. Rejects with what to run when its browser is not there or does not start. */
export const startWebKitLab = async ({
    playwright,
    headless = false,
}: WebKitLabOptions): Promise<WebKitLab> => {
    checkBrowser(playwright);

    const browser: PlaywrightBrowser = await playwright.webkit
        .launch({
            headless,
            timeout: LAUNCH_TIMEOUT_MS,
            // The command has its own way to stop. Playwright still ends the browser with the process.
            handleSIGINT: false,
            handleSIGTERM: false,
        })
        .catch((error: unknown) => {
            throw launchError(error);
        });
    const lab = createScope((error) => labLog.warn(`release failed: ${errorMessage(error)}`));

    lab.own(() => browser.close());
    browser.on('disconnected', () => void lab.close(new Error('the browser ended')));

    return {
        engine: { webkit: browser.version(), playwright: playwright.version },
        openPage: async ({
            url,
            profile,
            orientation = 'portrait',
            origin,
            onOrigin,
            initScripts = [],
            signal = lab.signal,
        }) => {
            const scope = lab.child();
            let opened: PlaywrightPage;
            let status: number | undefined;

            try {
                const context = await browser.newContext({
                    ...contextOptions(profile, orientation),
                    // The requests of a service worker are not routed: they would reach the stand.
                    ...(origin ? { serviceWorkers: 'block' } : {}),
                });

                scope.own(() => context.close());
                if (profile.touch) await context.addInitScript({ content: TOUCH_POINTS_SCRIPT });
                for (const content of initScripts) await context.addInitScript({ content });
                if (origin) await serveOrigin(context, scope.signal, origin);

                const page = await context.newPage();

                opened = page;
                page.on('close', () => void scope.close(new Error('its window was closed')));
                if (onOrigin) watchOrigin(page, new URL(url).origin, onOrigin);

                const answer = await untilAborted(
                    page.goto(url, { timeout: OPEN_TIMEOUT_MS, waitUntil: 'commit' }),
                    AbortSignal.any([signal, scope.signal]),
                );

                status = answer?.status();
            } catch (error) {
                await scope.close();
                throw new Error(`${url} did not open: ${summaryOf(error)}`, { cause: error });
            }

            return {
                evaluate: (expression) => opened.evaluate(expression),
                resize: (size) => opened.setViewportSize(size),
                status,
                // Its only other reason to fail is a page that has closed: the next call says so.
                quiet: (timeoutMs) =>
                    bestEffort(opened.waitForLoadState('networkidle', { timeout: timeoutMs })),
                picture: async ({ element } = {}) => {
                    const from = element === undefined ? opened : cssLocator(opened, element);

                    try {
                        return await from.screenshot(PICTURE);
                    } catch (error) {
                        throw new Error(`No picture of the page: ${summaryOf(error)}`, {
                            cause: error,
                        });
                    }
                },
                close: scope.close,
                closed: scope.closed,
            };
        },
        close: lab.close,
        closed: lab.closed,
    };
};
