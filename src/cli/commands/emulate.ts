// `emulate ios`: a page in the WebKit that Playwright brings, for looking at it without an iPhone.
// It is not one, and the command says so each time. With --remote the page is at the origin of a
// stand and the local server answers, as with `dev` on a phone.

import { findProfile, formatLabReport, labReport } from '../../core/device-profile.ts';
import { createScope } from '../../core/scope.ts';
import { createLogger } from '../../node/logger.ts';
import { errorMessage } from '../../shared/utils.ts';
import type { CliContext } from '../context.ts';
import { DEFAULT_DEVICE, openingOf, waitForLocal } from '../lab-page.ts';
import { terminal } from '../output.ts';
import { startLab } from '../providers.ts';
import { registerCleanup } from '../runtime.ts';

const USAGE = 'webview-lens emulate ios [url] [--device <name>] [--remote <origin>]';

const emulateLog = createLogger('emulate');

export const emulate = async (ctx: CliContext): Promise<void> => {
    const { args, values } = ctx;
    const [platform, address, ...rest] = args;

    if (platform !== 'ios' || rest.length > 0) {
        throw new Error(`Expected ${USAGE}: only ios, one address`);
    }

    const opening = openingOf(address, ctx);
    const { url, origin } = opening;
    const profile = findProfile(values.device ?? DEFAULT_DEVICE);
    const scope = createScope((error) => emulateLog.warn(`release failed: ${errorMessage(error)}`));

    // Before the browser starts: the command may be stopped meanwhile.
    registerCleanup(() => void scope.close());

    const lab = await startLab({ routing: origin !== undefined });

    scope.own(lab.close);
    terminal.line(`WebKit from Playwright ${lab.engine.playwright}, not from an iPhone`);
    formatLabReport(labReport({ profile, runningEngine: lab.engine.webkit })).forEach((line) =>
        terminal.line(line),
    );

    try {
        await waitForLocal(opening, ctx, scope);
        terminal.line(`Opening ${url}…`);

        const page = await lab.openPage({
            url,
            profile,
            signal: scope.signal,
            ...(origin ? { origin } : {}),
            onOrigin: (at) => {
                terminal.line(
                    at === new URL(url).origin
                        ? `The page is back at ${at}`
                        : `The page went to ${at}: this is not your local server`,
                );
            },
        });

        terminal.line(
            'Opened, without the cookies and storage of your browsers. Close the window or press Ctrl+C to end',
        );
        await page.closed;
    } finally {
        await scope.close();
    }
};
