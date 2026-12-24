// Waiting for the WebView page on the phone, with one line of what to do while it is not there.

import { setTimeout as delay } from 'node:timers/promises';

import { bestEffort, errorMessage } from '../shared/utils.ts';
import {
    AdbNotFoundError,
    type AdbRunner,
    type AdbSteps,
    createAdbRunner,
    describeDevices,
    forwardSteps,
    type ForwardStepsOptions,
    isKeyguardShowing,
    PortTakenError,
    runAdb,
    runSteps,
} from './adb.ts';
import { type Adb, adbFor, processAdb, runStepsAsync, syncAdb } from './adb-async.ts';
import {
    type DevtoolsPage,
    isPageOnScreen,
    listPages,
    type PagePredicate,
    pickPage,
} from './cdp.ts';
import { createLogger } from './logger.ts';

// Silent unless logging is configured (--verbose); callers pass their own callbacks to show it.
const deviceLog = createLogger('device');

const firstLine = (error: unknown) => errorMessage(error).split('\n')[0] ?? '';

export const isAnyPage: PagePredicate = (page) => page.type === 'page';

export interface DiagnoseOptions {
    /** Target a specific device serial when multiple phones are connected. */
    serial?: string;
    /** Pin WebView socket selection to a specific Android package name. */
    app?: string;
}

/** Why `adb devices` gave no answer, with what to do. */
export const describeAdbError = (error: unknown): string => {
    if (!(error instanceof AdbNotFoundError)) return `adb does not respond: ${firstLine(error)}`;

    return [
        'adb not found. Looked in:',
        ...error.checked.map((place) => `    ${place}`),
        '  Install Android platform-tools (unpacking the archive into Downloads is enough) or set ADB=/path/to/adb',
    ].join('\n');
};

/** diagnose for both runners, over an adb that is already set to `serial`. */
export function* diagnoseSteps(
    port: string | number,
    { serial, app, release }: ForwardStepsOptions,
): AdbSteps<string> {
    try {
        const devicesProblem = describeDevices(yield ['devices'], serial);

        if (devicesProblem) return devicesProblem;
    } catch (error) {
        return describeAdbError(error);
    }

    if (isKeyguardShowing(yield ['shell', 'dumpsys', 'window'])) {
        return 'The phone screen is locked: unlock it, a locked WebView does not render';
    }

    const socket = yield* forwardSteps(port, {
        ...(app ? { app } : {}),
        ...(serial ? { serial } : {}),
        release,
    });

    if (socket) {
        return `Port ${port} → ${socket}. Waiting for the page: open the WebView screen in the app`;
    }
    if (app) {
        return `No debuggable WebView for app "${app}": open its WebView screen (must call WebView.setWebContentsDebuggingEnabled(true))`;
    }

    return 'No debuggable WebView: open the WebView screen in the app (its build must call WebView.setWebContentsDebuggingEnabled(true))';
}

/** Why there is no page yet: one line with what to do. Also refreshes the port forward. */
export const diagnose = (
    port: string | number,
    run: AdbRunner = runAdb,
    { serial, app }: DiagnoseOptions = {},
): string => {
    const deviceRun = createAdbRunner(serial, run);

    return runSteps(
        diagnoseSteps(port, {
            ...(app ? { app } : {}),
            ...(serial ? { serial } : {}),
            release: deviceRun,
        }),
        deviceRun,
    );
};

export interface WaitForPageOptions extends DiagnoseOptions {
    log?: (line: string) => void;
    intervalMs?: number;
    run?: AdbRunner;
    listPages?: typeof listPages;
    /** Ends the wait and the adb call in flight. */
    signal?: AbortSignal;
}

export interface WaitWithAdbOptions extends Omit<WaitForPageOptions, 'run'> {
    adb?: Adb;
}

/** waitForPage over an adb that does not block. */
export const waitForPageWithAdb = async (
    port: string | number,
    predicate: PagePredicate = isAnyPage,
    {
        log = deviceLog.info,
        intervalMs = 2000,
        adb = processAdb,
        listPages: listPagesFn = listPages,
        serial,
        app,
        signal,
    }: WaitWithAdbOptions = {},
): Promise<DevtoolsPage> => {
    let lastHint = '';
    const { run, atExit } = adbFor(serial, adb);
    const callOptions = signal ? { signal } : {};
    const targetOptions: ForwardStepsOptions = {
        ...(serial ? { serial } : {}),
        ...(app ? { app } : {}),
        release: atExit,
    };

    // The app on screen first: the port may still point at another app's WebView, whose page
    // would be found before the right one.
    try {
        await runStepsAsync(forwardSteps(port, targetOptions), run, callOptions);
    } catch (error) {
        if (error instanceof PortTakenError) throw error;
        // adb unavailable: diagnose below says so.
    }

    for (;;) {
        signal?.throwIfAborted();

        const page = pickPage(await listPagesFn(port), predicate);

        if (page) return page;

        let hint: string;

        try {
            hint = await runStepsAsync(diagnoseSteps(port, targetOptions), run, callOptions);
        } catch (error) {
            signal?.throwIfAborted();
            // Waiting does not free the port, and its pages belong to the other phone.
            if (error instanceof PortTakenError) throw error;
            hint = `adb: ${firstLine(error)}`;
        }

        if (hint !== lastHint) log(`… ${hint}`);
        lastHint = hint;
        // An aborted pause ends at once, and the loop throws the reason.
        await bestEffort(delay(intervalMs, undefined, callOptions));
    }
};

/**
 * The WebView page matching predicate. Until it shows up, every interval re-forwards the port to the
 * current socket, prints what blocks it (phone, adb, screen) and waits, so a caller survives app restarts.
 */
export const waitForPage = async (
    port: string | number,
    predicate: PagePredicate = isAnyPage,
    { run, ...options }: WaitForPageOptions = {},
): Promise<DevtoolsPage> =>
    waitForPageWithAdb(port, predicate, { ...options, ...(run ? { adb: syncAdb(run) } : {}) });

export interface WatchScreenOptions {
    intervalMs?: number;
    listPages?: typeof listPages;
    signal?: AbortSignal;
}

/**
 * Resolves with the new page once another WebView matching `predicate` is the one on screen while
 * `currentId` is not: apps recreate their WebView (rotation, a new screen) and leave the old one
 * alive but hidden. Never resolves while `currentId` stays on screen (or no page reports it).
 */
export const waitForOtherPageOnScreen = async (
    port: string | number,
    currentId: string,
    predicate: PagePredicate,
    { intervalMs = 2000, listPages: listPagesFn = listPages, signal }: WatchScreenOptions = {},
): Promise<DevtoolsPage> => {
    for (;;) {
        signal?.throwIfAborted();

        const pages = (await listPagesFn(port)) ?? [];
        const current = pages.find((page) => page.id === currentId);
        const onScreen = pages.filter(predicate).find(isPageOnScreen);

        if (onScreen && onScreen.id !== currentId && current && !isPageOnScreen(current)) {
            return onScreen;
        }
        // An aborted pause ends at once, and the loop throws the reason.
        await bestEffort(delay(intervalMs, undefined, signal ? { signal } : {}));
    }
};
