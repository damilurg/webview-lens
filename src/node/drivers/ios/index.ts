// iOS implementation of DeviceDriver and InspectorSession over usbmuxd + IWDP + WIP↔CDP bridge.

import { errorMessage, sleep, withTimeout } from '../../../shared/utils.ts';
import { type Cdp, type connectCdp } from '../../cdp.ts';
import { createProtocolInspectorSession } from '../base-session.ts';
import type {
    ConnectedDevice,
    DeviceDriver,
    DoctorCheck,
    DoctorReport,
    DriverTargetOptions,
    InspectableTarget,
    InspectorCapabilities,
    InspectorSession,
    TargetPredicate,
} from '../types.ts';
import {
    findIwdp,
    iwdpInstallHint,
    type IwdpDeviceEntry,
    type IwdpPage,
    listIwdpDevices,
    listIwdpPages,
} from './iwdp.ts';
import { describeIosDevices, isSameUdid, listIosDevices } from './usbmux.ts';
import { connectWebKitInspector } from './webkit-targets.ts';
import { detectLanAddresses, networkChecks } from './network.ts';
import { createWipCdpBridge } from './wip-cdp-bridge.ts';
import { createLogger } from '../../logger.ts';
import { captureWipScreen } from '../../screenshot.ts';

// Silent unless logging is configured (--verbose); callers pass their own callbacks to show it.
const iosLog = createLogger('ios');

/**
 * Enables a WebKit domain when this iOS has it. Only "'…' was not found" is ignored: a closed socket
 * or a routing failure must surface (swallowing every error once hid "'Page' domain was not found").
 */
export const enableIfSupported = async (cdp: Cdp, method: string): Promise<void> => {
    try {
        await cdp.send(method);
    } catch (error) {
        if (/was not found|not supported/i.test(errorMessage(error))) return;
        throw error;
    }
};

/** Honest capabilities of iOS WKWebView (WebKit lacks CDP Fetch and several Web Vitals). */
const IOS_CAPABILITIES: InspectorCapabilities = {
    lcp: false,
    cls: false,
    inp: false,
    cdpFetchOverride: false,
};

export const iwdpPageToTarget = (page: IwdpPage, index: number): InspectableTarget => ({
    id: page.id ?? `ios-page-${index + 1}`,
    platform: 'ios',
    type: 'page',
    url: page.url,
    title: page.title,
    debuggerUrl: page.webSocketDebuggerUrl ?? '',
    ...(page.devtoolsFrontendUrl ? { frontendUrl: page.devtoolsFrontendUrl } : {}),
});

/** Wraps a raw WebKit Inspector Protocol socket into the unified InspectorSession contract. */
export const createIosInspectorSession = (rawWip: Cdp): InspectorSession =>
    createProtocolInspectorSession(createWipCdpBridge(rawWip), {
        platform: 'ios',
        capabilities: IOS_CAPABILITIES,
        enableTelemetry: async () => {
            await enableIfSupported(rawWip, 'Console.enable');
            await enableIfSupported(rawWip, 'Runtime.enable');
            await enableIfSupported(rawWip, 'Network.enable');
        },
        captureScreen: (area) => captureWipScreen(rawWip, area),
    });

export interface IosDriverDeps {
    platform?: string;
    controlPort?: number | string;
    defaultDevicePort?: number | string;
    listIosDevices?: typeof listIosDevices;
    findIwdp?: typeof findIwdp;
    listIwdpDevices?: typeof listIwdpDevices;
    listIwdpPages?: typeof listIwdpPages;
    connectWip?: typeof connectCdp;
    lanAddresses?: () => string[];
    /** How long a page may take to answer the first commands. Default: 5 s. */
    connectTimeoutMs?: number;
}

/** Systems nobody has connected an iPhone to yet, as far as this project knows. */
const NOT_CHECKED: ReadonlyMap<string, string> = new Map([
    ['linux', 'Linux'],
    ['win32', 'Windows'],
]);

/** Said by `doctor` there next to every result, so that a passed check is not read as support. */
const notCheckedRemark = (platform: string): string => {
    const system = NOT_CHECKED.get(platform);

    return system
        ? `. iOS on ${system} has not been checked with an iPhone yet, see https://damilurg.github.io/webview-lens/ios`
        : '';
};

const parsePortFromIwdpUrl = (url: string, fallback: number | string): string => {
    const match = url.match(/:(\d+)$/);

    return match?.[1] ?? String(fallback);
};

/** Creates a cross-platform iOS DeviceDriver (macOS; Windows and Linux not checked with an iPhone). */
export const createIosDriver = (deps: IosDriverDeps = {}): DeviceDriver => {
    const hostPlatform = deps.platform ?? process.platform;
    const controlPort = deps.controlPort ?? 9221;
    const defaultDevicePort = deps.defaultDevicePort ?? 9222;
    const listIosDevicesFn = deps.listIosDevices ?? listIosDevices;
    const findIwdpFn = deps.findIwdp ?? findIwdp;
    const listIwdpDevicesFn = deps.listIwdpDevices ?? listIwdpDevices;
    const listIwdpPagesFn = deps.listIwdpPages ?? listIwdpPages;
    const connectWipFn = deps.connectWip ?? connectWebKitInspector;
    const lanAddressesFn = deps.lanAddresses ?? detectLanAddresses;
    const connectTimeoutMs = deps.connectTimeoutMs ?? 5000;

    const resolveIwdpDevice = async (
        serial?: string,
    ): Promise<{ entry?: IwdpDeviceEntry; port?: string }> => {
        const entries = await listIwdpDevicesFn(controlPort);

        if (!entries || entries.length === 0) {
            return { port: String(defaultDevicePort) };
        }
        const matched = serial ? entries.find((e) => isSameUdid(e.deviceId, serial)) : entries[0];

        // The default port would lead to the first iPhone, which is another one.
        return matched
            ? { entry: matched, port: parsePortFromIwdpUrl(matched.url, defaultDevicePort) }
            : {};
    };

    /** An explicit port, unless the proxy says that another iPhone than `serial` is behind it. */
    const checkedPort = async (port: string, serial?: string): Promise<string | undefined> => {
        const entries = serial ? await listIwdpDevicesFn(controlPort) : null;
        const owner = entries?.find(({ url }) => parsePortFromIwdpUrl(url, '') === port)?.deviceId;

        return serial && owner && !isSameUdid(owner, serial) ? undefined : port;
    };

    const listDevices = async (): Promise<ConnectedDevice[]> => {
        const status = await listIosDevicesFn({ platform: hostPlatform });

        if (!status.available) return [];

        return status.devices.map((device) => ({
            id: device.udid,
            platform: 'ios',
            state: 'connected',
        }));
    };

    const listTargets = async ({
        port: explicitPort,
        serial,
        app,
    }: DriverTargetOptions = {}): Promise<InspectableTarget[] | null> => {
        const port = explicitPort
            ? await checkedPort(String(explicitPort), serial)
            : (await resolveIwdpDevice(serial)).port;

        if (port === undefined) return [];

        const pages = await listIwdpPagesFn(port);

        if (!pages) return null;

        const filtered = app ? pages.filter((p) => !p.appId || p.appId === app) : pages;

        return filtered
            .filter((p) => Boolean(p.webSocketDebuggerUrl))
            .map((p, index) => iwdpPageToTarget(p, index));
    };

    const diagnose = async (options: DriverTargetOptions = {}): Promise<string> => {
        const { serial } = options;
        const status = await listIosDevicesFn({ platform: hostPlatform });
        const problem = describeIosDevices(status, serial, hostPlatform);

        if (problem) return problem;

        const { iwdp } = findIwdpFn({ platform: hostPlatform });
        const targets = await listTargets(options);

        if (targets === null && !iwdp) {
            return `ios_webkit_debug_proxy not found: install it (${iwdpInstallHint(hostPlatform)}) and run it`;
        }
        // The proxy exits at once without usbmuxd, which on Linux is there only while an iPhone is.
        if (targets === null && hostPlatform === 'linux') {
            return `ios_webkit_debug_proxy does not show this iPhone on :${controlPort}: on Linux it has to start after the iPhone is plugged in. Stop this command and run it again, or start "${iwdp}"`;
        }
        if (targets === null) {
            return `ios_webkit_debug_proxy is not running on :${controlPort}: start "${iwdp}"`;
        }
        if (targets.length === 0) {
            return 'No inspectable WKWebView yet: open the app on the screen with the WebView (unlocked). If it is open: Settings → Safari → Advanced → Web Inspector on, and the test build sets webView.isInspectable = true';
        }

        return `Found ${targets.length} iOS WebView page(s); waiting for one matching the filter`;
    };

    return {
        platform: 'ios',
        listDevices,
        isAvailable: async () => (await listDevices()).length > 0,
        diagnose,
        async doctor(options: DriverTargetOptions = {}): Promise<DoctorReport> {
            const { serial } = options;
            const remark = notCheckedRemark(hostPlatform);
            const checks: DoctorCheck[] = [];
            const status = await listIosDevicesFn({ platform: hostPlatform });
            const usbProblem = describeIosDevices(status, serial, hostPlatform);

            checks.push({
                ok: !usbProblem,
                message:
                    (usbProblem ??
                        `iPhone connected over usbmuxd (${[...new Set(status.devices.map((d) => d.udid))].join(', ')})`) +
                    remark,
            });
            if (usbProblem) return { platform: 'ios', checks, targets: [] };

            const { iwdp, checked } = findIwdpFn({ platform: hostPlatform });

            checks.push({
                ok: Boolean(iwdp),
                message: iwdp
                    ? `ios_webkit_debug_proxy: ${iwdp}`
                    : `ios_webkit_debug_proxy not found, looked in: ${checked.join('; ')}. Install it: ${iwdpInstallHint(hostPlatform)}`,
            });

            const targets = await listTargets(options);

            checks.push({
                ok: Boolean(targets && targets.length > 0),
                message:
                    targets === null
                        ? `ios_webkit_debug_proxy does not answer on :${controlPort} (start it with "ios_webkit_debug_proxy")`
                        : targets.length > 0
                          ? `inspectable WKWebView pages: ${targets.length}`
                          : 'no inspectable WKWebView pages (enable Web Inspector on iPhone and webView.isInspectable = true)',
            });

            checks.push(...networkChecks(lanAddressesFn(), targets ?? []));

            return { platform: 'ios', checks, targets: targets ?? [] };
        },
        listTargets,
        async waitForTarget(
            predicate: TargetPredicate,
            options: DriverTargetOptions = {},
        ): Promise<InspectableTarget> {
            const { log = iosLog.info, intervalMs = 2000, signal } = options;
            let lastHint = '';

            for (;;) {
                signal?.throwIfAborted();

                const target = (await listTargets(options))?.find(predicate);

                if (target) return target;

                const hint = await diagnose(options);

                if (hint !== lastHint) log(`… ${hint}`);
                lastHint = hint;
                await sleep(intervalMs);
            }
        },
        async getDeviceDescription({ serial }: DriverTargetOptions = {}): Promise<string> {
            const { entry } = await resolveIwdpDevice(serial);

            return entry?.deviceName
                ? `${entry.deviceName} (iOS WKWebView)`
                : 'iPhone (iOS WKWebView)';
        },
        async connectInspector(target: InspectableTarget): Promise<InspectorSession> {
            if (!target.debuggerUrl) {
                throw new Error(`iOS target "${target.url}" has no WebSocket debugger URL`);
            }

            const rawWip = await connectWipFn(target.debuggerUrl);
            const enabled = await withTimeout(
                (async () => {
                    await enableIfSupported(rawWip, 'Page.enable');
                    await enableIfSupported(rawWip, 'Network.enable');
                })(),
                connectTimeoutMs,
            );

            // A locked iPhone or a WebView behind another screen has its JavaScript suspended and never answers; an
            // open socket to it would stay forever (and enough of them jam ios_webkit_debug_proxy).
            if (enabled.timedOut) {
                rawWip.close();
                throw new Error(
                    `iOS page ${target.url} did not answer in ${connectTimeoutMs / 1000} s: the iPhone locked, a WebView behind another screen, or a busy page`,
                );
            }

            return createIosInspectorSession(rawWip);
        },
    };
};
