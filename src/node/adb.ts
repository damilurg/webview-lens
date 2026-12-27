// adb: where to find it, how to read the phone's state, and the port forward to the WebView DevTools.
//
// The DevTools socket of a WebView is `webview_devtools_remote_<pid>`. After the app restarts the pid
// is new and an old `adb forward` leads nowhere, so the socket is looked up again
// (`adb shell cat /proc/net/unix`) and the port is forwarded to it.

import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { findFileInDirs, isFile } from './fs-utils.ts';
import { createLogger } from './logger.ts';

const log = createLogger('adb');

export interface FindAdbOptions {
    env?: Record<string, string | undefined>;
    home?: string;
    platform?: string;
}

export interface FindAdbResult {
    adb: string | undefined;
    /** Places looked at, for a hint when adb is nowhere. */
    checked: string[];
}

/**
 * adb without setup, in this order: `ADB`, `ANDROID_HOME` / `ANDROID_SDK_ROOT`, the default Android SDK,
 * `PATH`, an unpacked platform-tools archive in Downloads.
 */
export const findAdb = ({
    env = process.env,
    home = os.homedir(),
    platform = process.platform,
}: FindAdbOptions = {}): FindAdbResult => {
    const adbFile = platform === 'win32' ? 'adb.exe' : 'adb';
    const defaultSdk =
        platform === 'win32'
            ? path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'Android', 'Sdk')
            : path.join(home, platform === 'darwin' ? 'Library/Android/sdk' : 'Android/Sdk');
    const sdkRoots = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, defaultSdk].filter(
        (root): root is string => Boolean(root),
    );
    const pathDirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
    const downloads = path.join(home, 'Downloads');
    const checked: string[] = [];

    if (env.ADB) {
        checked.push(`ADB=${env.ADB}`);
        if (isFile(env.ADB)) return { adb: env.ADB, checked };
    }
    for (const file of [
        ...sdkRoots.map((root) => path.join(root, 'platform-tools', adbFile)),
        ...pathDirs.map((dir) => path.join(dir, adbFile)),
    ]) {
        if (isFile(file)) return { adb: file, checked };
    }
    checked.push('ANDROID_HOME, ANDROID_SDK_ROOT, Android SDK, PATH');

    const fromDownloads = findFileInDirs(downloads, ['platform-tools', adbFile], 2);

    checked.push(`${downloads} (platform-tools)`);

    return { adb: fromDownloads, checked };
};

export const ADB_INSTALL_HINT =
    'Install Android platform-tools (unpacking the archive into Downloads is enough) or set ADB=/path/to/adb';

/** In one line; `checked` are the places findAdb looked at. */
export const describeMissingAdb = (checked: readonly string[]): string =>
    `adb not found, looked in: ${checked.join('; ')}. ${ADB_INSTALL_HINT}`;

export class AdbNotFoundError extends Error {
    readonly checked: string[];

    constructor(checked: string[]) {
        super('adb not found');
        this.name = 'AdbNotFoundError';
        this.checked = checked;
    }
}

let resolved: string | undefined;

/** Path to adb, found once per process. Throws AdbNotFoundError. */
export const resolveAdb = (onFound?: (adbPath: string) => void): string => {
    if (resolved) return resolved;

    const { adb, checked } = findAdb();

    if (!adb) throw new AdbNotFoundError(checked);
    resolved = adb;
    onFound?.(adb);

    return adb;
};

/** Runs adb and returns stdout. */
export type AdbRunner = (args: string[]) => string;

/** Long enough for the first call of the day, which starts the adb server. */
export const ADB_TIMEOUT_MS = 15_000;

export const adbTimeoutError = (timeoutMs: number, cause: unknown): Error =>
    new Error(
        `adb did not answer in ${timeoutMs / 1000} s. Reconnect the phone and run \`adb kill-server\``,
        { cause },
    );

export interface AdbProcessOptions {
    resolve?: () => string;
    timeoutMs?: number;
    /** Written to adb's stdin: a pairing code stays out of the process list and of the log. */
    input?: string;
}

/** An AdbRunner over the real executable. A call that hangs (a stuck server or phone) is killed. */
export const createAdbProcess =
    ({
        resolve = resolveAdb,
        timeoutMs = ADB_TIMEOUT_MS,
        input,
    }: AdbProcessOptions = {}): AdbRunner =>
    (args) => {
        const started = Date.now();

        try {
            const output = execFileSync(resolve(), args, {
                encoding: 'utf8',
                stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
                ...(input === undefined ? {} : { input }),
                timeout: timeoutMs,
                killSignal: 'SIGKILL',
            });

            log.debug(`adb ${args.join(' ')}`, { ms: Date.now() - started, bytes: output.length });

            return output;
        } catch (error) {
            log.debug(`adb ${args.join(' ')} failed`, { ms: Date.now() - started });
            if (error instanceof Error && 'code' in error && error.code === 'ETIMEDOUT') {
                throw adbTimeoutError(timeoutMs, error);
            }
            throw error;
        }
    };

export const runAdb: AdbRunner = createAdbProcess();

/** Wraps an AdbRunner to target a specific device via `-s <serial>` (except global `adb devices`). */
export const createAdbRunner = (serial?: string, baseRun: AdbRunner = runAdb): AdbRunner => {
    if (!serial) return baseRun;

    return (args) => (args[0] === 'devices' ? baseRun(args) : baseRun(['-s', serial, ...args]));
};

/**
 * Work with adb written once for both runners: it yields the arguments of a call and gets its output,
 * or the error of the call. runStepsAsync (adb-async.ts) is the other one.
 */
export type AdbSteps<T> = Generator<string[], T, string>;

export const runSteps = <T>(steps: AdbSteps<T>, run: AdbRunner): T => {
    let step = steps.next();

    while (!step.done) {
        let output: string;

        try {
            output = run(step.value);
        } catch (error) {
            step = steps.throw(error);
            continue;
        }
        step = steps.next(output);
    }

    return step.value;
};

export interface AdbDevice {
    serial: string;
    state: string;
}

/**
 * Connected devices from `adb devices`. The columns are split by a tab: the serial of a phone over
 * Wi-Fi can hold a space (`adb-X (2)._adb-tls-connect._tcp`), and so can a state (`no permissions`).
 */
export const parseDevices = (output: string): AdbDevice[] =>
    output
        .split(/\r?\n/)
        .slice(1)
        .flatMap((line) => {
            const [serial, state] = line.trim().split(line.includes('\t') ? '\t' : /\s+/);

            return serial && state ? [{ serial, state }] : [];
        });

/** How adb reaches a phone. `wifi`: any network address, whatever the network is. */
export type AdbTransport = 'usb' | 'wifi' | 'emulator';

export interface ListedAdbDevice extends AdbDevice {
    transport: AdbTransport;
    /** `ro.product.model`, spaces restored. Only a phone that allowed debugging tells it. */
    model?: string;
}

/** The transport by the serial: a network address and an mDNS name are Wi-Fi, a plain id is USB. */
export const transportOf = (serial: string): AdbTransport => {
    if (/^emulator-\d+$/.test(serial)) return 'emulator';

    return /:\d+$|\._adb(?:-tls-connect)?\._tcp\.?$/.test(serial) ? 'wifi' : 'usb';
};

/** Connected devices from `adb devices -l`, where the columns are padded with spaces. */
export const parseDeviceList = (output: string): ListedAdbDevice[] =>
    output
        .split(/\r?\n/)
        .slice(1)
        .flatMap((line) => {
            const [, serial, state, details = ''] =
                line
                    .trim()
                    .match(
                        /^(.+?)\s+(no permissions|device|offline|unauthorized|authorizing|connecting|bootloader|recovery|rescue|sideload|host|detached|unknown)(?=\s|$)(.*)$/,
                    ) ?? [];
            const model = details.match(/\smodel:(\S+)/)?.[1]?.replaceAll('_', ' ');

            if (!serial || !state) return [];

            return [{ serial, state, transport: transportOf(serial), ...(model ? { model } : {}) }];
        });

/**
 * Package of the app on screen, from `dumpsys window`: the focused app (mFocusedApp), which the
 * notification shade and system windows do not override; otherwise the focused window (mCurrentFocus).
 */
export const parseFocusedPackage = (dumpsysOutput: string): string | undefined =>
    dumpsysOutput.match(/mFocusedApp=ActivityRecord\{[^}]*?\s([\w.]+)\/[^}\s]+/)?.[1] ??
    dumpsysOutput.match(/mCurrentFocus=Window\{[^}]*?\s([\w.]+)\/[^}\s]+\}/)?.[1];

/**
 * Process names by pid, from `ps -A -o PID,NAME` (toybox, Android 8+) or plain `ps` (toolbox,
 * Android 5–7: `USER PID PPID VSIZE RSS WCHAN PC [S] NAME`). Columns are found by the header.
 */
export const parsePackagesByPid = (psOutput: string): Map<number, string> => {
    const lines = psOutput.split(/\r?\n/).filter((line) => line.trim());
    const header = lines[0]?.trim().split(/\s+/) ?? [];
    const hasHeader = header.includes('PID');
    const pidColumn = hasHeader ? header.indexOf('PID') : 0;

    return new Map(
        lines.slice(hasHeader ? 1 : 0).flatMap((line) => {
            const columns = line.trim().split(/\s+/);
            const pid = columns[pidColumn];
            // The name is the last column in both formats (toolbox may add a state column).
            const name = columns.length > pidColumn + 1 ? columns.at(-1) : undefined;

            return pid && name && /^\d+$/.test(pid) ? [[Number(pid), name] as const] : [];
        }),
    );
};

/**
 * Process table of the phone: toybox `ps -A -o PID,NAME` (Android 8+), falling back to toolbox
 * `ps` (Android 5–7, which rejects or ignores those flags). An empty map when neither works.
 */
export function* readPackagesByPid(): AdbSteps<Map<number, string>> {
    for (const args of [
        ['shell', 'ps', '-A', '-o', 'PID,NAME'],
        ['shell', 'ps'],
    ]) {
        try {
            const packages = parsePackagesByPid(yield args);

            if (packages.size > 0) return packages;
        } catch {
            // Try the next form.
        }
    }

    return new Map();
}

/** WebView DevTools socket names from `cat /proc/net/unix`. */
export const parseWebViewSockets = (unixOutput: string): string[] => [
    ...new Set(unixOutput.match(/webview_devtools_remote_\d+/g) ?? []),
];

/**
 * The socket to attach to: an explicitly pinned `preferredPackage` (if given), otherwise the WebView
 * of the app on screen (a debug and a release build can both hold a WebView), otherwise the newest process.
 */
export const pickWebViewSocket = (
    socketNames: readonly string[],
    focusedPackage: string | undefined,
    packagesByPid: ReadonlyMap<number, string>,
    preferredPackage?: string,
): string | undefined => {
    const sockets = [...new Set(socketNames)]
        .map((name) => ({ name, pid: Number(name.split('_').at(-1)) }))
        .sort((a, b) => b.pid - a.pid);

    if (preferredPackage) {
        return sockets.find(({ pid }) => packagesByPid.get(pid) === preferredPackage)?.name;
    }

    const onScreen = sockets.find(({ pid }) => packagesByPid.get(pid) === focusedPackage);

    return (onScreen ?? sockets[0])?.name;
};

export interface ForwardWebViewOptions {
    /** Pin discovery to a specific Android package name (e.g. `com.example.app.debug`). */
    app?: string;
    /** The phone `run` talks to. With it, a port that leads to another phone is refused. */
    serial?: string;
}

export interface AdbForward {
    serial: string;
    local: string;
    remote: string;
}

/** Port forwards of every connected phone, from `adb forward --list`. */
export const parseForwards = (output: string): AdbForward[] =>
    output.split(/\r?\n/).flatMap((line) => {
        const columns = line.trim().split(/\s+/);
        const [local, remote] = columns.slice(-2);
        // The serial of a phone over Wi-Fi can hold a space.
        const serial = columns.slice(0, -2).join(' ');

        return serial && local && remote ? [{ serial, local, remote }] : [];
    });

/** The port already leads to another phone: attaching through it would show that phone's page. */
export class PortTakenError extends Error {
    constructor(port: string, serial: string) {
        super(
            `Port ${port} already leads to another phone (${serial}). Give this one its own ports, such as --port ${Number(port) + 1} --link-port 3301. If nothing uses ${serial} now: adb -s ${serial} forward --remove tcp:${port}`,
        );
        this.name = 'PortTakenError';
    }
}

interface OwnedForward {
    port: string;
    serial: string | undefined;
    /** Every socket this process pointed the port to: a call that was cancelled may have got through. */
    remotes: Set<string>;
    run: AdbRunner;
    /** adb is being asked for it, so `forward --list` may not show it yet. */
    isPending: boolean;
}

/** Forwards this process created, by phone and port: the only ones it may remove. */
const owned = new Map<string, OwnedForward>();

const forwardsOf = (output: string, port: string): AdbForward[] =>
    parseForwards(output).filter(({ local }) => local === `tcp:${port}`);

/**
 * Removes the port forwards this process created. One that another process has since pointed
 * elsewhere stays, and so do those that were there before.
 */
export const releaseForwards = (): void => {
    for (const [key, { port, remotes, run, serial }] of owned) {
        owned.delete(key);
        try {
            const current = forwardsOf(run(['forward', '--list']), port).find(
                (forward) => remotes.has(forward.remote) && (!serial || forward.serial === serial),
            );

            if (!current) continue;
            // Without --serial a phone plugged in later would make adb ask which one is meant.
            createAdbRunner(
                serial ? undefined : current.serial,
                run,
            )(['forward', '--remove', `tcp:${port}`]);
            log.debug(`forward tcp:${port} removed`);
        } catch {
            // The phone is gone, and adb dropped its forwards with it.
        }
    }
};

export interface ForwardStepsOptions extends ForwardWebViewOptions {
    /** Removes the forward in releaseForwards. */
    release: AdbRunner;
}

/** The WebView socket on the phone to attach to, by pickWebViewSocket. */
function* findSocket(app: string | undefined): AdbSteps<string | undefined> {
    const sockets = parseWebViewSockets(yield ['shell', 'cat', '/proc/net/unix']);

    if (sockets.length === 0) return undefined;

    const socket = pickWebViewSocket(
        sockets,
        app ? undefined : parseFocusedPackage(yield ['shell', 'dumpsys', 'window']),
        yield* readPackagesByPid(),
        app,
    );

    if (!socket) log.debug('no WebView socket matches', { sockets, app: app });

    return socket;
}

/** forwardWebView for both runners. */
export function* forwardSteps(
    port: string | number,
    { app, serial, release }: ForwardStepsOptions,
): AdbSteps<string | null> {
    const socket = yield* findSocket(app);

    if (!socket && !serial) return null;

    const local = String(port);
    const current = forwardsOf(yield ['forward', '--list'], local);
    // Two phones in one process: the port the other one is asking for right now is not listed yet.
    const pending = [...owned.values()].filter((one) => one.isPending && one.port === local);
    const other = serial
        ? [...current, ...pending].find((one) => one.serial && one.serial !== serial)?.serial
        : undefined;

    // Also without a WebView here: the caller lists the pages behind the port all the same.
    if (other) throw new PortTakenError(local, other);
    if (!socket) return null;

    const remote = `localabstract:${socket}`;

    // In place already: made by this process, or by another one on the same phone, which removes it.
    if (current.some((forward) => forward.remote === remote)) return socket;

    const key = `${serial ?? ''} ${local}`;
    const claim: OwnedForward = {
        port: local,
        serial,
        remotes: new Set([...(owned.get(key)?.remotes ?? []), remote]),
        run: release,
        isPending: true,
    };

    owned.set(key, claim);
    try {
        yield ['forward', `tcp:${port}`, remote];
    } finally {
        claim.isPending = false;
    }
    log.info(`forward tcp:${port} → ${socket}`, { app: app });

    return socket;
}

/**
 * Forwards `localhost:port` to the DevTools socket of the WebView on screen (or the pinned `app`).
 * Returns the socket name, or null when no matching WebView with debugging enabled is running.
 * Throws PortTakenError when the port leads to another phone than `serial`.
 */
export const forwardWebView = (
    port: string | number,
    run: AdbRunner = runAdb,
    options: ForwardWebViewOptions = {},
): string | null => runSteps(forwardSteps(port, { ...options, release: run }), run);

/** Exposes a local TCP port on the phone via `adb reverse` (useful for separate HMR ports). */
export const reversePort = (
    remotePort: string | number,
    localPort: string | number = remotePort,
    run: AdbRunner = runAdb,
): void => {
    run(['reverse', `tcp:${remotePort}`, `tcp:${localPort}`]);
};

/** Removes a previously created `adb reverse` rule for the given port. */
export const removeReversePort = (remotePort: string | number, run: AdbRunner = runAdb): void => {
    run(['reverse', '--remove', `tcp:${remotePort}`]);
};

/** What to do about a phone that adb lists and cannot reach. */
export const reconnectHint = (serial: string): string =>
    transportOf(serial) === 'wifi'
        ? 'turn Wireless debugging off and on in its Developer options'
        : 'reconnect the cable';

/**
 * What blocks work with the phone, from `adb devices`: a hint for a person, or null when the
 * target phone is connected and allowed debugging.
 */
export const describeDevices = (output: string, serial?: string): string | null => {
    const devices = parseDevices(output);

    if (devices.length === 0) {
        return 'No phone found: connect it over USB and turn on USB debugging (Settings → Developer options)';
    }

    if (serial) {
        const match = devices.find((device) => device.serial === serial);

        if (!match) {
            return `Phone "${serial}" not found (connected: ${devices.map((d) => d.serial).join(', ')})`;
        }
        if (match.state === 'device') return null;
        if (match.state === 'unauthorized') {
            return `Phone "${serial}" has not allowed debugging: confirm "Allow USB debugging" on its screen`;
        }

        return `Phone "${serial}" is "${match.state}": ${reconnectHint(serial)}`;
    }

    const online = devices.filter((device) => device.state === 'device');

    if (online.length === 1) return null;
    if (online.length > 1) {
        return `Multiple phones connected (${online.map((d) => d.serial).join(', ')}): pass --serial <id>`;
    }
    if (devices.some((device) => device.state === 'unauthorized')) {
        return 'The phone has not allowed debugging: confirm "Allow USB debugging" on its screen';
    }

    return `The phone is "${devices[0]?.state ?? 'unknown'}": ${reconnectHint(devices[0]?.serial ?? '')}`;
};

/** Whether the screen is locked, from `dumpsys window`: a locked WebView does not render. */
export const isKeyguardShowing = (dumpsysOutput: string): boolean =>
    /isKeyguardShowing=true|mDreamingLockscreen=true/.test(dumpsysOutput);
