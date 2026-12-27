// `webview-lens dev`: the stand's origin served from your local dev server inside the app. The flags
// become a request, the use case does the work (src/application/develop.ts), and its events become
// lines. How each platform does it is in src/cli/app-overrides.ts.

import readline from 'node:readline';

import { develop, type DevelopEvent, type DevelopRequest } from '../../application/develop.ts';
import { type FrameworkPreset, resolvePreset } from '../../node/presets.ts';
import { waitForServer } from '../../node/server-process.ts';
import { errorMessage, stripTrailingSlashes } from '../../shared/utils.ts';
import { APP_OVERRIDES, type AppOverrides } from '../app-overrides.ts';
import type { CliContext } from '../context.ts';
import { terminal } from '../output.ts';
import { basePathOptions, registerCleanup, sessionReports } from '../runtime.ts';

const developRequest = (
    { cfg, values, remoteOrigin, logsEnabled }: CliContext,
    preset: FrameworkPreset,
): DevelopRequest => ({
    local: stripTrailingSlashes(cfg.local ?? process.env.LOCAL_URL ?? 'http://localhost:3000'),
    ...(cfg.cmd ? { command: cfg.cmd } : {}),
    ...(remoteOrigin ? { remote: remoteOrigin } : {}),
    rules: {
        ...basePathOptions(cfg),
        quietPrefixes: cfg.quiet ?? preset.quietPrefixes,
        forwardedHeaders: Boolean(cfg.forwarded),
        allowCredentials: values['allow-credentials'],
    },
    inPage: {
        wsPrefixes: cfg.ws ?? preset.wsPrefixes,
        hmrPorts: cfg.hmrPorts ?? [],
        ssePolicy: cfg.sse ?? 'fail',
    },
    logs: logsEnabled,
});

const report = (event: DevelopEvent): void => {
    switch (event.type) {
        case 'page':
            terminal.line(`WebView: ${event.title} (${event.remote})`);
            if (event.devtoolsUrl) {
                terminal.line(`DevTools of the phone: ${event.devtoolsUrl}, open it in Chrome`);
            }
            break;
        case 'serving':
            terminal.line(
                `Override on: ${event.remote} → ${event.local}. ${event.canReload ? 'Enter reloads the page, ' : ''}Ctrl+C exits.`,
            );
            break;
        case 'logs':
            terminal.line(`Live logs attached to ${event.url}`);
            break;
        case 'page-closed':
            terminal.line('The WebView page closed, waiting for a new one…');
            break;
        case 'page-replaced':
            terminal.line(`Another WebView is on screen now (${event.url}), switching to it…`);
            break;
        case 'attach-failed':
            terminal.error(errorMessage(event.error));
            break;
        case 'reload-failed':
            terminal.error(`Reload failed: ${errorMessage(event.error)}`);
            break;
    }
};

const onEnter = (listener: () => void): (() => void) => {
    const input = readline.createInterface({ input: process.stdin }).on('line', listener);

    return () => input.close();
};

/** `overrides`: replaced in tests by a table with a provider of their own. */
export const dev = async (
    ctx: CliContext,
    overrides: AppOverrides = APP_OVERRIDES,
): Promise<void> => {
    const driver = await ctx.selectDriver();
    const preset = resolvePreset(ctx.cfg.preset ?? 'auto');

    if (ctx.loadedConfig.path) terminal.line(`Config: ${ctx.loadedConfig.path}`);

    const { close, finished } = develop(developRequest(ctx, preset), {
        createOverride: overrides[driver.platform]({ ctx, driver, preset }),
        waitForServer: (url, options) => waitForServer(url, { ...options, log: terminal.line }),
        report,
        onReload: onEnter,
        ...sessionReports,
    });

    registerCleanup(() => {
        void close();
    });

    return finished;
};
