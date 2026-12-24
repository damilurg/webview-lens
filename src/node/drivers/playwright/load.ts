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

export interface PlaywrightPage {
    goto(url: string, options: { timeout: number; waitUntil: 'commit' }): Promise<unknown>;
    on(event: 'close', listener: () => void): unknown;
}

export interface PlaywrightContext {
    /** Runs in every document before its own scripts. */
    addInitScript(script: { content: string }): Promise<unknown>;
    newPage(): Promise<PlaywrightPage>;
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
const SUPPORTED_TEXT = `${SUPPORTED.major}.${SUPPORTED.minor} or a newer ${SUPPORTED.major}.x`;

export const isSupportedPlaywright = (version: string): boolean => {
    const [major, minor] = version.split('.').map(Number);

    return major === SUPPORTED.major && minor !== undefined && minor >= SUPPORTED.minor;
};

/**
 * What an error of Playwright says, in one line: without the name of the call before it, the frame
 * around it and the call log or stack after it.
 */
export const summaryOf = (error: unknown): string =>
    errorMessage(error)
        .split('\n')
        .map((line) =>
            ['browserType.launch:', 'page.goto:', '║']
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
}

/** Throws with the commands to run when there is no Playwright, or one that cannot be used. */
export const loadPlaywright = ({
    from = [process.cwd(), import.meta.dirname],
}: LoadPlaywrightOptions = {}): Playwright => {
    const found = from.map(findIn).find((place) => place !== undefined);

    if (!found) {
        throw new Error(
            'Playwright is not installed. Only `emulate` needs it: its WebKit shows the page. In the project folder run `npm install --save-dev playwright`, then `npx playwright install webkit`',
        );
    }

    const { entry, requireFrom } = found;
    const dir = path.dirname(entry);
    const version = str(readPackageJson(dir)?.version) ?? 'without a version';

    if (!isSupportedPlaywright(version)) {
        throw new Error(
            `Playwright ${version} is not supported, \`emulate\` needs ${SUPPORTED_TEXT}. Run \`npm install --save-dev playwright@^${SUPPORTED.major}.${SUPPORTED.minor}\`, then \`npx playwright install webkit\``,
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
