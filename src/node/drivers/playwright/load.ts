// Finds Playwright, which is optional: nothing here imports it, and it is loaded only when a command
// asks for its WebKit. It is taken from the project (or from beside webview-lens when both are
// installed globally).

import { createRequire } from 'node:module';
import path from 'node:path';

import type { Size } from '../../../core/device-profile.ts';
import { str } from '../../../shared/decode.ts';
import { errorMessage, isRecord } from '../../../shared/utils.ts';
import { readPackageJson } from '../../fs-utils.ts';

// The part of Playwright's API that is used, in its own words: checked against the types of 1.50.0
// and 1.66.1. There is no type import, so that the package needs no Playwright to compile or to use.

export interface PlaywrightFrame {
    url(): string;
    /** null: the page itself, not a frame in it. */
    parentFrame(): unknown;
}

/** What a picture of a page is taken with. Always PNG. */
export interface PlaywrightPictureOptions {
    type: 'png';
    /** `css`: one pixel of the picture for each CSS px, whatever the page's DPR is. */
    scale: 'css';
    /** Those that end are at their end, the others at their start. */
    animations: 'disabled';
    caret: 'hide';
    timeout: number;
}

/** The first element that a selector finds. Each waits for it until the time is up. */
export interface PlaywrightElement {
    /** Of the whole element, scrolled to first. */
    screenshot(options: PlaywrightPictureOptions): Promise<Buffer>;
    /** As typed: the page hears it. For fields with text. */
    fill(value: string, options: { timeout: number }): Promise<void>;
    /** By its value or its text. */
    selectOption(value: string, options: { timeout: number }): Promise<unknown>;
    setChecked(checked: boolean, options: { timeout: number }): Promise<void>;
    click(options: { timeout: number }): Promise<void>;
}

export interface PlaywrightPage {
    /** `null`: the address differs from the one before in its fragment only. */
    goto(
        url: string,
        options: { timeout: number; waitUntil: 'commit' },
    ): Promise<{ status(): number } | null>;
    reload(options: { timeout: number; waitUntil: 'commit' }): Promise<unknown>;
    url(): string;
    /** The value of an expression, by value. */
    evaluate(expression: string): Promise<unknown>;
    /** Of the page. Playwright takes it for the size of the screen as well. */
    setViewportSize(size: Size): Promise<void>;
    /** Rejects when the time is up. */
    waitForLoadState(state: 'networkidle', options: { timeout: number }): Promise<void>;
    /** The part of the page that is in the window. */
    screenshot(options: PlaywrightPictureOptions): Promise<Buffer>;
    locator(selector: string): {
        /** The first one on the page; without it more than one is an error. */
        first(): PlaywrightElement;
    };
    on(event: 'close', listener: () => void): unknown;
    on(event: 'framenavigated', listener: (frame: PlaywrightFrame) => void): unknown;
}

export interface PlaywrightRequest {
    url(): string;
    method(): string;
    /** Names in lower case; without the cookies. */
    headers(): Record<string, string>;
    postDataBuffer(): Buffer | null;
    isNavigationRequest(): boolean;
    /** The request that the network redirected to this one. */
    redirectedFrom(): PlaywrightRequest | null;
}

export interface PlaywrightAnswer {
    status(): number;
    /** Names in lower case, as they came: the body is unpacked, `content-encoding` is still there. */
    headers(): Record<string, string>;
    body(): Promise<Buffer>;
}

export interface PlaywrightRoute {
    request(): PlaywrightRequest;
    /** Asks the server from this process, with the cookies of the context, and keeps those it sets. */
    fetch(options: { maxRedirects: number; timeout: number }): Promise<PlaywrightAnswer>;
    /** Lets the browser ask by itself. */
    continue(): Promise<void>;
    fulfill(answer: {
        status: number;
        headers: Record<string, string>;
        body: Buffer | string;
    }): Promise<void>;
    abort(reason: 'connectionrefused' | 'failed' | 'internetdisconnected'): Promise<void>;
}

/** The side of a routed socket that the page holds. It opens when the handler has returned. */
export interface PlaywrightSocket {
    url(): string;
    /** Since 1.60. */
    protocols(): string[];
    onMessage(handler: (message: string | Buffer) => void): void;
    onClose(handler: () => void): void;
    send(message: string | Buffer): void;
    close(options: { code: number; reason: string }): Promise<void>;
}

export interface PlaywrightCookie {
    name: string;
    value: string;
    /** With a dot in front: of the domain and all below it. */
    domain: string;
    path: string;
    /** In seconds; -1 or none: until the browser ends. */
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface PlaywrightContext {
    /** Runs in every document before its own scripts. */
    addInitScript(script: { content: string }): Promise<unknown>;
    newPage(): Promise<PlaywrightPage>;
    pages(): PlaywrightPage[];
    route(
        matches: (url: URL) => boolean,
        handler: (route: PlaywrightRoute) => Promise<void>,
    ): Promise<unknown>;
    routeWebSocket(
        matches: (url: URL) => boolean,
        handler: (socket: PlaywrightSocket) => Promise<void>,
    ): Promise<unknown>;
    cookies(url: string): Promise<PlaywrightCookie[]>;
    addCookies(cookies: PlaywrightCookie[]): Promise<void>;
    clearCookies(which: { name: string; domain: string; path: string }): Promise<void>;
    /** For its pages. Playwright does not say when WebKit has not taken it. */
    setOffline(offline: boolean): Promise<void>;
    on(
        event: 'request' | 'requestfinished' | 'requestfailed',
        listener: (request: PlaywrightRequest) => void,
    ): unknown;
    close(): Promise<void>;
}

export interface PlaywrightContextOptions {
    viewport: Size;
    screen: Size;
    deviceScaleFactor: number;
    hasTouch: boolean;
    /** The page's `<meta name="viewport">` counts, as on a phone. */
    isMobile: boolean;
    userAgent: string;
    serviceWorkers?: 'block';
}

export interface PlaywrightBrowser {
    version(): string;
    newContext(options: PlaywrightContextOptions): Promise<PlaywrightContext>;
    on(event: 'disconnected', listener: () => void): unknown;
    close(): Promise<void>;
}

export interface PlaywrightWebKit {
    executablePath(): string;
    launch(options: {
        headless: boolean;
        timeout: number;
        handleSIGINT: boolean;
        handleSIGTERM: boolean;
    }): Promise<PlaywrightBrowser>;
}

export interface Playwright {
    readonly version: string;
    readonly webkit: PlaywrightWebKit;
}

/** The first version that is supported; the next major one has to be looked at first. */
const SUPPORTED = { major: 1, minor: 50 };
/** The first one that tells the protocols of a routed WebSocket: hot reload of Vite needs them. */
const ROUTING = { major: 1, minor: 60 };

export const isSupportedPlaywright = (version: string, from = SUPPORTED): boolean => {
    const [major, minor] = version.split('.').map(Number);

    return major === from.major && minor !== undefined && minor >= from.minor;
};

/**
 * What an error of Playwright says, in one line: without the name of the call before it, the frame
 * around it and the call log or stack after it.
 */
export const summaryOf = (error: unknown): string =>
    errorMessage(error)
        .split('\n')
        .map((line) =>
            [
                'browserType.launch:',
                'page.goto:',
                'page.evaluate:',
                'page.screenshot:',
                'locator.screenshot:',
                'route.fetch:',
                'locator.fill:',
                'locator.selectOption:',
                'locator.setChecked:',
                'locator.click:',
                '║',
            ]
                .reduce((text, noise) => text.replaceAll(noise, ''), line)
                .trim(),
        )
        .find((line) => line !== '' && !line.startsWith('╔')) ?? 'no reason given';

const isWebKit = (value: unknown): value is PlaywrightWebKit =>
    isRecord(value) &&
    typeof value.launch === 'function' &&
    typeof value.executablePath === 'function';

/** The package as a module in `dir` would find it: there or in a folder above. */
const findIn = (dir: string) => {
    const requireFrom = createRequire(path.join(dir, 'index.js'));

    try {
        return { entry: requireFrom.resolve('playwright'), requireFrom };
    } catch {
        // Not there: the next place, or the message below.
        return undefined;
    }
};

export interface LoadPlaywrightOptions {
    /** Folders to look from, in order. Default: the current one, then the one of webview-lens. */
    from?: readonly string[];
    /** For a page at the origin of a stand (`--remote`), which needs a newer one. */
    routing?: boolean;
}

/** Throws with the commands to run when there is no Playwright, or one that cannot be used. */
export const loadPlaywright = ({
    from = [process.cwd(), import.meta.dirname],
    routing = false,
}: LoadPlaywrightOptions = {}): Playwright => {
    const found = from.map(findIn).find((place) => place !== undefined);

    if (!found) {
        throw new Error(
            'Playwright is not installed. Only `emulate` and `audit` need it: its WebKit shows the page. In the project folder run `npm install --save-dev playwright`, then `npx playwright install webkit`',
        );
    }

    const { entry, requireFrom } = found;
    const dir = path.dirname(entry);
    const version = str(readPackageJson(dir)?.version) ?? 'without a version';

    const needed = routing ? ROUTING : SUPPORTED;

    if (!isSupportedPlaywright(version, needed)) {
        const first = `${needed.major}.${needed.minor}`;

        throw new Error(
            `Playwright ${version} is not supported, \`emulate${routing ? ' --remote' : ''}\` needs ${first} or a newer ${needed.major}.x. Run \`npm install --save-dev playwright@^${first}\`, then \`npx playwright install webkit\``,
        );
    }

    const webkit = loadWebKit(() => requireFrom(entry), `Playwright ${version} in ${dir}`);

    return { version, webkit };
};

const loadWebKit = (load: () => unknown, name: string): PlaywrightWebKit => {
    let loaded: unknown;

    try {
        loaded = load();
    } catch (error) {
        throw new Error(`${name} could not be loaded: ${summaryOf(error)}`, { cause: error });
    }

    const webkit = isRecord(loaded) ? loaded.webkit : undefined;

    if (!isWebKit(webkit)) throw new Error(`${name} has no WebKit: is it another package?`);

    return webkit;
};
