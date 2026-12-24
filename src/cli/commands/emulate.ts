// `emulate ios`: a page in the WebKit that Playwright brings, for looking at it without an iPhone.
// It is not one, and the command says so each time.

import { findProfile, formatLabReport, labReport } from '../../core/device-profile.ts';
import { createScope } from '../../core/scope.ts';
import { createLogger } from '../../node/logger.ts';
import { errorMessage, isHttpUrl } from '../../shared/utils.ts';
import type { CliContext } from '../context.ts';
import { terminal } from '../output.ts';
import { startLab } from '../providers.ts';
import { registerCleanup } from '../runtime.ts';

const USAGE = 'webview-lens emulate ios [url] [--device <name>]';

const emulateLog = createLogger('emulate');

const DEFAULT_DEVICE = 'iphone-16-pro';

const pageAddress = (given: string): string => {
    if (isHttpUrl(given) && URL.canParse(given)) return given;

    const withScheme = `http://${given}`;
    const hint =
        !given.includes('://') && URL.canParse(withScheme) ? `. Did you mean ${withScheme}?` : '';

    throw new Error(`Expected an address that starts with http:// or https://${hint}`);
};

export const emulate = async ({ args, cfg, values }: CliContext): Promise<void> => {
    const [platform, address, ...rest] = args;

    if (platform !== 'ios' || rest.length > 0) {
        throw new Error(`Expected ${USAGE}: only ios, one address`);
    }

    const url = pageAddress(
        address ?? cfg.local ?? (process.env.LOCAL_URL || 'http://localhost:3000'),
    );
    const profile = findProfile(values.device ?? DEFAULT_DEVICE);
    const scope = createScope((error) => emulateLog.warn(`release failed: ${errorMessage(error)}`));

    // Before the browser starts: the command may be stopped meanwhile.
    registerCleanup(() => void scope.close());

    const lab = await startLab();

    scope.own(lab.close);
    terminal.line(`WebKit from Playwright ${lab.engine.playwright}, not from an iPhone`);
    formatLabReport(labReport({ profile, runningEngine: lab.engine.webkit })).forEach((line) =>
        terminal.line(line),
    );
    terminal.line(`Opening ${url}…`);

    try {
        const page = await lab.openPage({ url, profile, signal: scope.signal });

        terminal.line(
            'Opened, without the cookies and storage of your browsers. Close the window or press Ctrl+C to end',
        );
        await page.closed;
    } finally {
        await scope.close();
    }
};
