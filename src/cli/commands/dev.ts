// `webview-lens dev`: the stand's origin served from your local dev server inside the app.
// Android: CDP Fetch interception of the WebView page. iOS: the selective HTTPS MITM proxy.

import readline from 'node:readline';

import { type AdbRunner, removeReversePort } from '../../node/adb.ts';
import { adbFor } from '../../node/adb-async.ts';
import { type CableLink, type CablePhone, createCableLink } from '../../node/adb-cable.ts';
import { createWifiLink, type WifiPhone } from '../../node/adb-wifi.ts';
import { openCdp } from '../../node/cdp.ts';
import { waitForOtherPageOnScreen, waitForPageWithAdb } from '../../node/device.ts';
import { startDevtoolsLink } from '../../node/devtools-link.ts';
import {
    detectLanAddresses,
    type NetworkWatchState,
    networkHints,
} from '../../node/drivers/ios/network.ts';
import type { DeviceDriver } from '../../node/drivers/types.ts';
import type { OverrideSession } from '../../node/override.ts';
import { resolvePreset } from '../../node/presets.ts';
import { renderQrTerminal } from '../../node/qr.ts';
import { waitForServer, type WaitForServerOptions } from '../../node/server-process.ts';
import { errorMessage, stripTrailingSlashes } from '../../shared/utils.ts';
import type { CliContext } from '../context.ts';
import { androidProvider, iosProvider } from '../providers.ts';
import {
    attachLogs,
    basePathOptions,
    ensureIosProxy,
    forever,
    logAdbPath,
    releaseForwardsOnExit,
    registerCleanup,
    runSession,
    runTelemetryLoop,
} from '../runtime.ts';
import { pageLog, requestLog, terminal } from '../output.ts';

interface DevSettings {
    local: string;
    wsPrefixes: readonly string[];
    quietPrefixes: readonly string[];
    hmrPorts: readonly number[];
    presetName: string;
}

const devSettings = ({ cfg }: CliContext): DevSettings => {
    const preset = resolvePreset(cfg.preset ?? 'auto');

    return {
        local: stripTrailingSlashes(cfg.local ?? process.env.LOCAL_URL ?? 'http://localhost:3000'),
        wsPrefixes: cfg.ws ?? preset.wsPrefixes,
        quietPrefixes: cfg.quiet ?? preset.quietPrefixes,
        hmrPorts: cfg.hmrPorts ?? [],
        presetName: preset.name,
    };
};

/** The local server is started (when needed) with its output in the terminal, and stops with `dev`. */
const serverOptions = (command: string | undefined): WaitForServerOptions => ({
    ...(command ? { command } : {}),
    log: terminal.line,
    onStart: ({ stop }) => registerCleanup(stop),
});

/** Says in the terminal when the phone cannot be reaching the proxy (see network.ts). */
const watchNetwork = (announced: string, proxy: { port: number; connections(): number }) => {
    const startedAt = Date.now();
    let state: NetworkWatchState = {
        announced,
        port: proxy.port,
        connections: 0,
        elapsedMs: 0,
        hintedNoClient: false,
    };
    const timer = setInterval(() => {
        const next = networkHints(
            { ...state, connections: proxy.connections(), elapsedMs: Date.now() - startedAt },
            detectLanAddresses(),
        );

        for (const line of next.lines) terminal.error(line);
        state = next.state;
    }, 5000);

    timer.unref();
    registerCleanup(() => clearInterval(timer));
};

const devIos = async (ctx: CliContext, driver: DeviceDriver, settings: DevSettings) => {
    const { cfg, remoteOrigin } = ctx;

    if (!remoteOrigin) {
        throw new Error(
            'iOS `dev` override needs --remote <https://stand.example.com> so the selective MITM proxy knows which host to intercept.',
        );
    }

    // Before the proxy: its port may be taken, and the server must not outlive the command then.
    await waitForServer(settings.local, serverOptions(cfg.cmd));

    const { inspector, override } = iosProvider(driver);
    const proxy = await override.start({
        remote: remoteOrigin,
        local: settings.local,
        ...basePathOptions(cfg),
        port: ctx.proxyPort,
        quietPrefixes: settings.quietPrefixes,
        forwardedHeaders: Boolean(cfg.forwarded),
        logger: requestLog,
    });

    registerCleanup(() => {
        void proxy.close();
    });

    const lanIp = detectLanAddresses()[0] ?? 'localhost';

    terminal.line(`iOS selective MITM proxy listening on ${lanIp}:${proxy.port}`);
    terminal.line(
        `Intercepting ONLY ${proxy.targetHost} → ${settings.local} (other domains pass through)`,
    );
    terminal.line(`Install CA on iPhone (once): http://${lanIp}:${proxy.port}/`);
    terminal.line(renderQrTerminal(`http://${lanIp}:${proxy.port}/webview-lens.mobileconfig`));
    terminal.line(
        `Set iPhone Wi-Fi HTTP Proxy → Manual: Server ${lanIp}, Port ${proxy.port}. Ctrl+C exits.`,
    );
    terminal.line(
        'The iPhone and this computer must be on the same Wi-Fi (USB carries only the inspector).',
    );
    watchNetwork(lanIp, proxy);

    if (!ctx.logsEnabled) return forever();

    await ensureIosProxy();

    return runTelemetryLoop({
        streamLogs: true,
        pages: inspector.follow({
            ...ctx.targetOptions,
            matches: (t) =>
                t.type === 'page' &&
                (cfg.match ? t.url.includes(cfg.match) : t.url.startsWith(remoteOrigin)),
        }),
        attach: (target, scope) => attachLogs(inspector, target, scope),
    });
};

/**
 * Forwards each separate HMR port to the phone (`adb reverse`) for every page it attaches to, since
 * the phone forgets them when it disconnects, and removes them on exit.
 */
const createHmrReverser = (hmrPorts: readonly number[]) => {
    let reversed: { hmrPort: number; atExit: AdbRunner }[] = [];

    return {
        async reverseAll({ serial, adb }: Pick<Phone, 'serial' | 'adb'>) {
            const { run, atExit } = adbFor(serial, adb);

            reversed = [];
            for (const hmrPort of hmrPorts) {
                const rule = { hmrPort, atExit };

                // Kept before adb answers: Ctrl+C may come first.
                reversed.push(rule);
                try {
                    await run(['reverse', `tcp:${hmrPort}`, `tcp:${hmrPort}`]);
                } catch {
                    // The CDP bridge shim still relays WebSockets on this port.
                    reversed = reversed.filter((one) => one !== rule);
                }
            }
        },
        removeAll() {
            for (const { hmrPort, atExit } of reversed) {
                try {
                    removeReversePort(hmrPort, atExit);
                } catch {
                    // Best-effort cleanup on exit: the phone may be gone already.
                }
            }
        },
    };
};

/** The phone `dev` works with: the one adb lists, or one kept over Wi-Fi. */
type Phone = CablePhone & Partial<Pick<WifiPhone, 'watch'>>;

interface PhoneLink {
    connect(signal: AbortSignal): Promise<Phone>;
    /** The phone behind the port, once its page is found: the one to stay with. */
    keep?: CableLink['keep'];
}

const phoneLink = ({ transport, serial, targetOptions: { log } }: CliContext): PhoneLink => {
    const options = { ...(serial ? { serial } : {}), log };

    return transport === 'wifi'
        ? createWifiLink({ ...options, warn: terminal.error })
        : createCableLink(options);
};

const devAndroid = async (ctx: CliContext, driver: DeviceDriver, settings: DevSettings) => {
    const { cfg, port, isTarget, remoteOrigin } = ctx;

    await waitForServer(settings.local, serverOptions(cfg.cmd));

    const hmr = createHmrReverser(settings.hmrPorts);
    const phones = phoneLink(ctx);

    if (settings.hmrPorts.length > 0) registerCleanup(hmr.removeAll);
    logAdbPath();
    releaseForwardsOnExit();
    terminal.line(`Preset: ${settings.presetName} (ws: ${settings.wsPrefixes.join(', ')})`);

    // Until then DevTools could open one phone and go over to another (see devtools.ts).
    let isPhoneKnown = false;
    const link = startDevtoolsLink({
        port: ctx.linkPort,
        devtoolsPort: port,
        isTarget: (page) => isPhoneKnown && isTarget(page),
        log: terminal.error,
    });
    let override: OverrideSession | undefined;

    readline.createInterface({ input: process.stdin }).on('line', () => {
        override?.reload().catch((error: unknown) => {
            terminal.error(`Reload failed: ${errorMessage(error)}`);
        });
    });

    return runSession({
        findDevice: ({ signal }) => phones.connect(signal),
        findPage: async (phone, { signal }) => {
            const page = await waitForPageWithAdb(port, isTarget, {
                ...ctx.targetOptions,
                ...(phone.serial ? { serial: phone.serial } : {}),
                adb: phone.adb,
                signal,
                // What blocks the page no longer matters once the phone is gone.
                log: (line) => {
                    if (!signal.aborted) ctx.targetOptions.log(line);
                },
            });
            const kept: Phone = (await phones.keep?.(port, signal)) ?? phone;

            isPhoneKnown = true;

            return { page: { page, phone: kept }, device: kept.id };
        },
        attach: async ({ page, phone }, { signal, own }) => {
            const remote = remoteOrigin ?? new URL(page.url).origin;

            if (phone.watch) own(phone.watch(port));
            await hmr.reverseAll(phone);
            signal.throwIfAborted();
            terminal.line(`WebView: ${page.title} (${remote})`);
            terminal.line(`DevTools of the phone: ${link.url}, open it in Chrome`);

            const started = await androidProvider({ driver }).override.start({
                page,
                remote,
                local: settings.local,
                ...basePathOptions(cfg),
                wsPrefixes: settings.wsPrefixes,
                quietPrefixes: settings.quietPrefixes,
                ...(settings.hmrPorts.length ? { hmrPorts: settings.hmrPorts } : {}),
                ssePolicy: cfg.sse ?? 'fail',
                forwardedHeaders: Boolean(cfg.forwarded),
                telemetry: ctx.logsEnabled ? pageLog : false,
                logger: requestLog,
                // A phone that is gone answers nothing: only closing the connection ends the attach.
                connect: (url) => openCdp(url, { signal }),
            });

            override = started;
            own(() => {
                override = undefined;
            });
            terminal.line(
                `Override on: ${remote} → ${settings.local}. Enter reloads the page, Ctrl+C exits.`,
            );

            const leave = (line: string) => {
                // Otherwise the Wi-Fi link has said what happened.
                if (!signal.aborted) terminal.line(line);
            };

            return {
                ended: Promise.race([
                    started.closed.then(() =>
                        leave('The WebView page closed, waiting for a new one…'),
                    ),
                    // Follow the app: a WebView recreated on rotation or a new screen takes over,
                    // and the one we hold stays alive but hidden.
                    waitForOtherPageOnScreen(port, page.id, isTarget, { signal }).then(({ url }) =>
                        leave(`Another WebView is on screen now (${url}), switching to it…`),
                    ),
                ]),
            };
        },
    });
};

export const dev = async (ctx: CliContext): Promise<void> => {
    const driver = await ctx.selectDriver();
    const settings = devSettings(ctx);

    if (ctx.loadedConfig.path) terminal.line(`Config: ${ctx.loadedConfig.path}`);
    if (driver.platform === 'ios') return devIos(ctx, driver, settings);

    return devAndroid(ctx, driver, settings);
};
