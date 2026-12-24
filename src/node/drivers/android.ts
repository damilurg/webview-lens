// Android implementation of DeviceDriver and InspectorSession over ADB + Chrome DevTools Protocol.

import { answerInTime } from '../../core/scope.ts';
import { errorMessage } from '../../shared/utils.ts';
import {
    AdbNotFoundError,
    type AdbRunner,
    describeDevices,
    findAdb,
    forwardSteps,
    isKeyguardShowing,
    parseDevices,
    parseFocusedPackage,
    parseWebViewSockets,
    PortTakenError,
    runAdb,
} from '../adb.ts';
import { adbFor, processAdb, runStepsAsync, syncAdb } from '../adb-async.ts';
import { type Cdp, connectCdp, type DevtoolsPage, getVersion, listPages } from '../cdp.ts';
import { diagnoseSteps, waitForPageWithAdb } from '../device.ts';
import { decodePerformanceMetrics } from '../protocol.ts';
import { captureCdpScreen } from '../screenshot.ts';
import { createProtocolInspectorSession } from './base-session.ts';
import type {
    ConnectedDevice,
    DeviceDriver,
    DoctorCheck,
    DoctorReport,
    DriverTargetOptions,
    InspectableTarget,
    InspectorCapabilities,
    InspectorSession,
    NetworkThrottlePreset,
    NetworkThrottleProfile,
    TargetPredicate,
} from './types.ts';

const ANDROID_CAPABILITIES: InspectorCapabilities = {
    lcp: true,
    cls: true,
    inp: true,
    cdpFetchOverride: true,
};

export const pageToTarget = (page: DevtoolsPage): InspectableTarget => ({
    id: page.id,
    platform: 'android',
    type: page.type,
    url: page.url,
    title: page.title,
    debuggerUrl: page.webSocketDebuggerUrl,
    ...(page.devtoolsFrontendUrl ? { frontendUrl: page.devtoolsFrontendUrl } : {}),
});

export const NETWORK_THROTTLE_PROFILES: Readonly<
    Record<NetworkThrottlePreset, NetworkThrottleProfile>
> = {
    none: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
    'fast-4g': {
        offline: false,
        latency: 40,
        downloadThroughput: 1_800_000,
        uploadThroughput: 750_000,
    },
    'slow-4g': {
        offline: false,
        latency: 150,
        downloadThroughput: 204_800,
        uploadThroughput: 96_000,
    },
    '3g': { offline: false, latency: 300, downloadThroughput: 93_750, uploadThroughput: 31_250 },
};

/** Wraps a raw CDP connection in the platform-agnostic InspectorSession contract. */
export const createCdpInspectorSession = (cdp: Cdp): InspectorSession => {
    let perfEnabled = false;
    const base = createProtocolInspectorSession(cdp, {
        platform: 'android',
        capabilities: ANDROID_CAPABILITIES,
        enableTelemetry: async () => {
            await cdp.send('Runtime.enable');
            await cdp.send('Network.enable');
        },
        captureScreen: () => captureCdpScreen(cdp),
    });

    return {
        ...base,
        async setNetworkThrottle(preset: NetworkThrottlePreset): Promise<void> {
            await cdp.send('Network.emulateNetworkConditions', NETWORK_THROTTLE_PROFILES[preset]);
        },
        async setCpuThrottle(rate: number): Promise<void> {
            await cdp.send('Emulation.setCPUThrottlingRate', { rate });
        },
        async getMemoryUsageMb(): Promise<number | null> {
            try {
                if (!perfEnabled) {
                    await cdp.send('Performance.enable');
                    perfEnabled = true;
                }
                const metrics = decodePerformanceMetrics(await cdp.send('Performance.getMetrics'));
                const used = metrics?.get('JSHeapUsedSize');

                return used === undefined ? null : Math.round((used / (1024 * 1024)) * 10) / 10;
            } catch {
                return null;
            }
        },
    };
};

/** The page answers at once, unless its app is frozen in the background or the phone is gone. */
const CONNECT_TIMEOUT_MS = 10_000;

export interface AndroidDriverDeps {
    findAdb?: typeof findAdb;
    runAdb?: AdbRunner;
    listPages?: typeof listPages;
    getVersion?: typeof getVersion;
    connectCdp?: typeof connectCdp;
    defaultPort?: string | number;
}

/** Creates an Android DeviceDriver backed by ADB and CDP. */
export const createAndroidDriver = (deps: AndroidDriverDeps = {}): DeviceDriver => {
    const findAdbFn = deps.findAdb ?? findAdb;
    const runAdbFn = deps.runAdb ?? runAdb;
    const adbAccess = deps.runAdb ? syncAdb(deps.runAdb) : processAdb;
    const listPagesFn = deps.listPages ?? listPages;
    const getVersionFn = deps.getVersion ?? getVersion;
    const connectCdpFn = deps.connectCdp ?? connectCdp;
    const defaultPort = deps.defaultPort ?? '9223';

    // Synchronous, as callers know it: `adb devices` asks the adb server, never the phone.
    const listDevices = (): ConnectedDevice[] => {
        try {
            if (!findAdbFn().adb) return [];

            return parseDevices(runAdbFn(['devices'])).map(({ serial, state }) => ({
                id: serial,
                platform: 'android',
                state,
            }));
        } catch {
            return [];
        }
    };

    return {
        platform: 'android',
        listDevices,
        isAvailable: () => listDevices().some((d) => d.state === 'device'),
        async diagnose({
            port = defaultPort,
            serial,
            app,
            signal,
        }: DriverTargetOptions = {}): Promise<string> {
            const { run, atExit } = adbFor(serial, adbAccess);
            const steps = diagnoseSteps(port, {
                ...(serial ? { serial } : {}),
                ...(app ? { app } : {}),
                release: atExit,
            });

            return runStepsAsync(steps, run, signal ? { signal } : {});
        },
        async doctor({
            port = defaultPort,
            serial,
            app,
            signal,
        }: DriverTargetOptions = {}): Promise<DoctorReport> {
            const checks: DoctorCheck[] = [];
            const { run, atExit } = adbFor(serial, adbAccess);
            const callOptions = signal ? { signal } : {};
            const { adb, checked } = findAdbFn();

            if (!adb) {
                checks.push({
                    ok: false,
                    message: `adb not found, looked in: ${checked.join('; ')}`,
                });

                return { platform: 'android', checks, targets: [] };
            }
            checks.push({ ok: true, message: `adb: ${adb}` });

            try {
                const devicesProblem = describeDevices(await run(['devices'], callOptions), serial);

                checks.push({
                    ok: !devicesProblem,
                    message: devicesProblem ?? 'phone connected, debugging allowed',
                });
                if (devicesProblem) return { platform: 'android', checks, targets: [] };

                const window = await run(['shell', 'dumpsys', 'window'], callOptions);

                checks.push({
                    ok: !isKeyguardShowing(window),
                    message: isKeyguardShowing(window) ? 'screen locked' : 'screen unlocked',
                });
                checks.push({
                    ok: true,
                    message: `app on screen: ${parseFocusedPackage(window) ?? 'unknown'}`,
                });

                const sockets = parseWebViewSockets(
                    await run(['shell', 'cat', '/proc/net/unix'], callOptions),
                );

                checks.push({
                    ok: sockets.length > 0,
                    message: `debuggable WebViews: ${sockets.join(', ') || 'none'}`,
                });
                // Without the forward the page list below would be empty, or another phone's.
                const steps = forwardSteps(port, {
                    ...(app ? { app } : {}),
                    ...(serial ? { serial } : {}),
                    release: atExit,
                });

                await runStepsAsync(steps, run, callOptions);
            } catch (error) {
                signal?.throwIfAborted();
                checks.push({
                    ok: false,
                    message:
                        error instanceof AdbNotFoundError
                            ? 'adb not found'
                            : `${error instanceof PortTakenError ? '' : 'adb: '}${errorMessage(error)}`,
                });

                return { platform: 'android', checks, targets: [] };
            }

            const pages = await listPagesFn(port);
            const targets = (pages ?? []).map(pageToTarget);

            checks.push({
                ok: Boolean(pages),
                message: pages
                    ? `port ${port}: ${pages.length} page(s)`
                    : `port ${port}: no answer from the WebView`,
            });

            return { platform: 'android', checks, targets };
        },
        async listTargets({ port = defaultPort }: DriverTargetOptions = {}): Promise<
            InspectableTarget[] | null
        > {
            const pages = await listPagesFn(port);

            return pages ? pages.map(pageToTarget) : null;
        },
        async waitForTarget(
            predicate: TargetPredicate,
            { port = defaultPort, log, intervalMs, serial, app, signal }: DriverTargetOptions = {},
        ): Promise<InspectableTarget> {
            const page = await waitForPageWithAdb(port, (p) => predicate(pageToTarget(p)), {
                adb: adbAccess,
                listPages: listPagesFn,
                ...(log ? { log } : {}),
                ...(intervalMs !== undefined ? { intervalMs } : {}),
                ...(serial ? { serial } : {}),
                ...(app ? { app } : {}),
                ...(signal ? { signal } : {}),
            });

            return pageToTarget(page);
        },
        async getDeviceDescription({
            port = defaultPort,
        }: DriverTargetOptions = {}): Promise<string> {
            const version = await getVersionFn(port);

            return String(version['User-Agent'] ?? version.Browser ?? 'unknown');
        },
        async connectInspector(target: InspectableTarget): Promise<InspectorSession> {
            const cdp = await connectCdpFn(target.debuggerUrl);

            try {
                await answerInTime(
                    cdp.send('Page.enable').then(() => cdp.send('Network.enable')),
                    CONNECT_TIMEOUT_MS,
                );
            } catch (error) {
                // Nobody else holds this connection yet.
                cdp.close();
                throw error;
            }

            return createCdpInspectorSession(cdp);
        },
    };
};
