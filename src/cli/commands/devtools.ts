// `webview-lens devtools`: Chrome DevTools of the WebView page at a fixed http://localhost:3300.

import { openCdp } from '../../node/cdp.ts';
import { startDevtoolsLink } from '../../node/devtools-link.ts';
import { startIosDevtoolsLink } from '../../node/drivers/ios/devtools-bridge.ts';
import type { DeviceDriver } from '../../node/drivers/types.ts';
import { findVisibleTarget } from '../../node/drivers/visible-target.ts';
import { attachTelemetry } from '../../node/telemetry.ts';
import type { CliContext } from '../context.ts';
import {
    attachLogs,
    ensureIosProxy,
    logAdbPath,
    releaseForwardsOnExit,
    runTelemetryLoop,
} from '../runtime.ts';
import { pageLog, terminal } from '../output.ts';
import { androidProvider, iosProvider } from '../providers.ts';

/** Replaced in tests: the proxy, the address and the loop of the iPhone's page. */
const iosRuntime = { ensureIosProxy, startIosDevtoolsLink, runTelemetryLoop };

const devtoolsIos = async (ctx: CliContext, driver: DeviceDriver, runtime: typeof iosRuntime) => {
    const { cfg, remoteOrigin, targetOptions } = ctx;

    await runtime.ensureIosProxy();

    const matchesIosTarget = (t: { type: string; url: string }) => {
        if (t.type !== 'page') return false;
        if (cfg.match) return t.url.includes(cfg.match);

        return remoteOrigin ? true : t.url.startsWith('https://');
    };
    const { inspector } = iosProvider(driver);
    const pages = inspector.follow({
        ...targetOptions,
        matches: matchesIosTarget,
        // Probe for the visible page only when attaching for logs: a probe every few seconds would
        // take the page from DevTools (iOS lets one inspector in).
        onScreen: ctx.logsEnabled,
    });
    const link = runtime.startIosDevtoolsLink({
        port: ctx.linkPort,
        resolveTarget: () =>
            findVisibleTarget(driver, matchesIosTarget, {
                ...targetOptions,
                ...(pages.serial ? { serial: pages.serial } : {}),
            }),
        log: terminal.error,
    });

    terminal.line(`iOS DevTools (WIP↔CDP bridge): ${link.url}, open it in Chrome. Ctrl+C exits.`);

    return runtime.runTelemetryLoop({
        streamLogs: ctx.logsEnabled,
        pages,
        onTarget: () => terminal.line('iOS WKWebView: target found'),
        attach: (target, scope) => attachLogs(inspector, target, scope),
    });
};

const devtoolsAndroid = async (ctx: CliContext, driver: DeviceDriver) => {
    const { port, isTarget, targetOptions } = ctx;

    logAdbPath();
    releaseForwardsOnExit();

    // The port leads to a phone a moment before it is known which one: DevTools opened then could
    // go over to another phone.
    let isPhoneKnown = false;
    const link = startDevtoolsLink({
        port: ctx.linkPort,
        devtoolsPort: port,
        isTarget: (page) => isPhoneKnown && isTarget(page),
        log: terminal.error,
    });

    terminal.line(`DevTools of the phone: ${link.url}, open it in Chrome. Ctrl+C exits.`);

    // Keeps the forward fresh across app restarts; the link server reads /json/list on each open.
    return runTelemetryLoop({
        streamLogs: ctx.logsEnabled,
        pages: androidProvider({ driver }).inspector.follow({
            ...targetOptions,
            port,
            matches: isTarget,
            onScreen: false,
        }),
        onTarget: () => {
            isPhoneKnown = true;
        },
        attach: async (page, { signal, own }) => {
            const cdp = await openCdp(page.debuggerUrl, { signal });

            own(attachTelemetry(cdp, pageLog));
            await cdp.send('Runtime.enable');
            await cdp.send('Network.enable');

            return { closed: cdp.closed };
        },
    });
};

export const devtools = async (ctx: CliContext, runtime = iosRuntime): Promise<void> => {
    const driver = await ctx.selectDriver();

    if (driver.platform === 'ios') return devtoolsIos(ctx, driver, runtime);

    return devtoolsAndroid(ctx, driver);
};
