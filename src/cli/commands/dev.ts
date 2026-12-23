// `webview-lens dev`: the stand's origin served from your local dev server inside the app.
// Android: CDP Fetch interception of the WebView page. iOS: the selective HTTPS MITM proxy.

import readline from 'node:readline';

import { type AdbRunner, removeReversePort } from '../../node/adb.ts';
import { adbFor, processAdb } from '../../node/adb-async.ts';
import { createWifiLink, type WifiPhone } from '../../node/adb-wifi.ts';
import { waitForOtherPageOnScreen, waitForPageWithAdb } from '../../node/device.ts';
import { startDevtoolsLink } from '../../node/devtools-link.ts';
import { waitForVisibleTarget } from '../../node/drivers/visible-target.ts';
import { startIosMitmProxy } from '../../node/drivers/ios/mitm-proxy.ts';
import {
    detectLanAddresses,
    type NetworkWatchState,
    networkHints,
} from '../../node/drivers/ios/network.ts';
import type { DeviceDriver } from '../../node/drivers/types.ts';
import { type OverrideSession, startOverride } from '../../node/override.ts';
import { resolvePreset } from '../../node/presets.ts';
import { renderQrTerminal } from '../../node/qr.ts';
import { ensureServer } from '../../node/server-process.ts';
import { errorMessage, sleep, stripTrailingSlashes } from '../../shared/utils.ts';
import type { CliContext } from '../context.ts';
import {
    basePathOptions,
    ensureIosProxy,
    forever,
    logAdbPath,
    releaseForwardsOnExit,
    registerCleanup,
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

/** The local server is started (when needed) with its output in the terminal. */
const serverOptions = (command: string | undefined) =>
    command ? { command, log: terminal.line } : { log: terminal.line };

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

    const server = await ensureServer(settings.local, serverOptions(cfg.cmd));

    // Before the proxy: its port may be taken, and the server must not outlive the command then.
    if (server) registerCleanup(server.stop);

    const proxy = await startIosMitmProxy({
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
        waitTarget: () =>
            waitForVisibleTarget(
                driver,
                (t) =>
                    t.type === 'page' &&
                    (cfg.match ? t.url.includes(cfg.match) : t.url.startsWith(remoteOrigin)),
                ctx.targetOptions,
            ),
        attach: async (target) => {
            const session = await driver.connectInspector(target);
            const detach = (await session.attachTelemetry?.(pageLog)) ?? (() => undefined);

            return { closed: session.closed, detach };
        },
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
type Phone = Omit<WifiPhone, 'serial'> & { serial?: string };

const connectPhone = ({ transport, serial, targetOptions }: CliContext): (() => Promise<Phone>) => {
    if (transport === 'wifi') {
        return createWifiLink({
            ...(serial ? { serial } : {}),
            log: targetOptions.log,
            warn: terminal.error,
        }).connect;
    }

    return () =>
        Promise.resolve({
            ...(serial ? { serial } : {}),
            adb: processAdb,
            lost: new AbortController().signal,
            watch: () => () => undefined,
        });
};

/** Settles once `signal` is aborted. */
const aborted = (signal: AbortSignal): Promise<'lost'> =>
    new Promise((resolve) => {
        if (signal.aborted) resolve('lost');
        signal.addEventListener('abort', () => resolve('lost'), { once: true });
    });

const devAndroid = async (ctx: CliContext, settings: DevSettings) => {
    const { cfg, port, isTarget, remoteOrigin } = ctx;
    const server = await ensureServer(settings.local, serverOptions(cfg.cmd));
    const hmr = createHmrReverser(settings.hmrPorts);
    const connect = connectPhone(ctx);

    if (server || settings.hmrPorts.length > 0) {
        registerCleanup(() => {
            hmr.removeAll();
            server?.stop();
        });
    }

    logAdbPath();
    releaseForwardsOnExit();
    terminal.line(`Preset: ${settings.presetName} (ws: ${settings.wsPrefixes.join(', ')})`);

    const link = startDevtoolsLink({
        port: ctx.linkPort,
        devtoolsPort: port,
        isTarget,
        log: terminal.error,
    });
    let session: OverrideSession | undefined;

    readline.createInterface({ input: process.stdin }).on('line', () => {
        session?.reload().catch((error: unknown) => {
            terminal.error(`Reload failed: ${errorMessage(error)}`);
        });
    });

    /** The page on the phone, or undefined when the phone was lost meanwhile. */
    const findPage = async ({ serial, adb, lost }: Phone) => {
        try {
            return await waitForPageWithAdb(port, isTarget, {
                ...ctx.targetOptions,
                ...(serial ? { serial } : {}),
                adb,
                signal: lost,
                // What blocks the page no longer matters then.
                log: (line) => {
                    if (!lost.aborted) ctx.targetOptions.log(line);
                },
            });
        } catch (error) {
            if (lost.aborted) return undefined;
            throw error;
        }
    };

    for (;;) {
        const phone = await connect();
        const page = await findPage(phone);

        if (!page) continue;

        const remote = remoteOrigin ?? new URL(page.url).origin;
        const lost = aborted(phone.lost);
        const stopWatch = phone.watch(port);

        await hmr.reverseAll(phone);
        terminal.line(`WebView: ${page.title} (${remote})`);
        terminal.line(`DevTools of the phone: ${link.url}, open it in Chrome`);
        try {
            const starting = startOverride({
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
            });
            // A phone that is gone answers nothing, so the attach alone would never end.
            const started = await Promise.race([starting, lost]);

            if (started === 'lost') {
                // Closing the connection to the phone fails the attach: nothing is left of it.
                starting.then(
                    (late) => late.close(),
                    () => undefined,
                );
                continue;
            }
            session = started;
            terminal.line(
                `Override on: ${remote} → ${settings.local}. Enter reloads the page, Ctrl+C exits.`,
            );
            // Follow the app: a WebView recreated on rotation or a new screen takes over, and the
            // one we hold stays alive but hidden.
            const watch = new AbortController();
            const otherOnScreen = waitForOtherPageOnScreen(port, page.id, isTarget, {
                signal: watch.signal,
            });

            // Aborted once the race is decided: that rejection is expected, not an error.
            otherOnScreen.catch(() => undefined);

            const outcome = await Promise.race([
                session.closed.then(() => 'closed' as const),
                otherOnScreen,
                lost,
            ]).finally(() => watch.abort());

            session.close();
            session = undefined;
            // The Wi-Fi link has said what happened.
            if (outcome === 'lost') continue;
            terminal.line(
                outcome === 'closed'
                    ? 'The WebView page closed, waiting for a new one…'
                    : `Another WebView is on screen now (${outcome.url}), switching to it…`,
            );
        } catch (error) {
            session = undefined;
            if (phone.lost.aborted) continue;
            terminal.error(errorMessage(error));
            await sleep(2000);
        } finally {
            stopWatch();
        }
    }
};

export const dev = async (ctx: CliContext): Promise<void> => {
    const driver = await ctx.selectDriver();
    const settings = devSettings(ctx);

    if (ctx.loadedConfig.path) terminal.line(`Config: ${ctx.loadedConfig.path}`);
    if (driver.platform === 'ios') return devIos(ctx, driver, settings);

    return devAndroid(ctx, settings);
};
