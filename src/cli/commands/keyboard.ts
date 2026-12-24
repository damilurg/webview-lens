// `webview-lens keyboard`: live keyboard and viewport numbers from the page in the app's WebView.

import { pause } from '../../core/scope.ts';
import type { InspectableTarget } from '../../node/drivers/types.ts';
import { waitForVisibleTarget } from '../../node/drivers/visible-target.ts';
import { type KeyboardWatchEnd, watchKeyboard } from '../../node/keyboard-probe.ts';
import { isHttpUrl } from '../../shared/utils.ts';
import type { CliContext } from '../context.ts';
import {
    ATTACH_TIMEOUT_MS,
    ensureIosProxy,
    logAdbPath,
    releaseForwardsOnExit,
    runSession,
} from '../runtime.ts';
import { terminal } from '../output.ts';

const END_MESSAGES: Readonly<Record<KeyboardWatchEnd, string>> = {
    closed: 'The page closed, waiting for it again…',
    unresponsive: 'The page stopped answering (a WebView left behind?), looking again…',
    hidden: 'This WebView went behind another screen, switching to the visible one…',
    aborted: 'Stopped.',
};

export const keyboard = async (ctx: CliContext): Promise<void> => {
    const driver = await ctx.selectDriver();
    const port = ctx.portFor(driver.platform);

    if (driver.platform === 'android') {
        logAdbPath();
        releaseForwardsOnExit();
    }
    if (driver.platform === 'ios') await ensureIosProxy();

    const targetOptions = { ...ctx.targetOptions, ...(port !== undefined ? { port } : {}) };
    const matches = (page: InspectableTarget) =>
        page.type === 'page' &&
        isHttpUrl(page.url) &&
        (!ctx.cfg.match || page.url.includes(ctx.cfg.match));

    // Follow the app across restarts and screens, like --logs.
    return runSession({
        findDevice: () => Promise.resolve({}),
        findPage: async (_device, { signal }) => ({
            page: await waitForVisibleTarget(driver, matches, { ...targetOptions, signal }),
        }),
        attach: async (target, { signal, own }) => {
            const session = await driver.connectInspector(target);

            own(session.close);
            terminal.line(
                `Watching the keyboard in ${target.url}. Tap a field on the phone; Ctrl+C exits.`,
            );

            const watch = async () => {
                const end = await watchKeyboard({
                    session,
                    overlay: Boolean(ctx.values.overlay),
                    frames: Boolean(ctx.values.frames),
                    log: terminal.line,
                    signal,
                });

                session.close();
                if (signal.aborted) return;
                terminal.line(END_MESSAGES[end]);
                await pause(1000, signal);
            };

            return { ended: watch() };
        },
        attachTimeoutMs: ATTACH_TIMEOUT_MS,
    });
};
