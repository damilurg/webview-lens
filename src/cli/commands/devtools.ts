// `webview-lens devtools`: Chrome DevTools of the WebView page at a fixed http://localhost:3300.

import { openCdp } from '../../node/cdp.ts';
import { waitForPage } from '../../node/device.ts';
import { startDevtoolsLink } from '../../node/devtools-link.ts';
import { startIosDevtoolsLink } from '../../node/drivers/ios/devtools-bridge.ts';
import type { DeviceDriver } from '../../node/drivers/types.ts';
import { findVisibleTarget, waitForVisibleTarget } from '../../node/drivers/visible-target.ts';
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

const devtoolsIos = async (ctx: CliContext, driver: DeviceDriver) => {
    const { cfg, remoteOrigin, targetOptions } = ctx;

    await ensureIosProxy();

    const matchesIosTarget = (t: { type: string; url: string }) => {
        if (t.type !== 'page') return false;
        if (cfg.match) return t.url.includes(cfg.match);

        return remoteOrigin ? true : t.url.startsWith('https://');
    };
    const link = startIosDevtoolsLink({
        port: ctx.linkPort,
        resolveTarget: () => findVisibleTarget(driver, matchesIosTarget, targetOptions),
        log: terminal.error,
    });

    terminal.line(`iOS DevTools (WIP↔CDP bridge): ${link.url}, open it in Chrome. Ctrl+C exits.`);

    return runTelemetryLoop({
        streamLogs: ctx.logsEnabled,
        // Probe for the visible page only when attaching for logs: a probe every few seconds would
        // take the page from DevTools (iOS lets one inspector in).
        waitTarget: (signal) =>
            ctx.logsEnabled
                ? waitForVisibleTarget(driver, matchesIosTarget, { ...targetOptions, signal })
                : driver.waitForTarget(matchesIosTarget, { ...targetOptions, signal }),
        onTarget: (target) => terminal.line(`iOS WKWebView: ${target.title} (${target.url})`),
        attach: (target, scope) => attachLogs(driver, target, scope),
    });
};

const devtoolsAndroid = async (ctx: CliContext) => {
    const { port, isTarget, targetOptions } = ctx;

    logAdbPath();
    releaseForwardsOnExit();

    const link = startDevtoolsLink({
        port: ctx.linkPort,
        devtoolsPort: port,
        isTarget,
        log: terminal.error,
    });

    terminal.line(`DevTools of the phone: ${link.url}, open it in Chrome. Ctrl+C exits.`);

    // Keeps the forward fresh across app restarts; the link server reads /json/list on each open.
    return runTelemetryLoop({
        streamLogs: ctx.logsEnabled,
        waitTarget: (signal) => waitForPage(port, isTarget, { ...targetOptions, signal }),
        attach: async (page, { signal, own }) => {
            const cdp = await openCdp(page.webSocketDebuggerUrl, { signal });

            own(attachTelemetry(cdp, pageLog));
            await cdp.send('Runtime.enable');
            await cdp.send('Network.enable');

            return { closed: cdp.closed };
        },
    });
};

export const devtools = async (ctx: CliContext): Promise<void> => {
    const driver = await ctx.selectDriver();

    if (driver.platform === 'ios') return devtoolsIos(ctx, driver);

    return devtoolsAndroid(ctx);
};
