// A page in WebKit without a window, for as long as an audit looks at it.

import { type DeviceProfile, profileId } from '../core/device-profile.ts';
import { createScope } from '../core/scope.ts';
import type { LabPage, WebKitLab } from '../node/drivers/playwright/lab.ts';
import { createLogger } from '../node/logger.ts';
import { errorMessage } from '../shared/utils.ts';
import type { AuditOutcome } from './audit-report.ts';
import type { CliContext } from './context.ts';
import { type Opening, waitForLocal } from './lab-page.ts';
import { startLab } from './providers.ts';
import { registerCleanup } from './runtime.ts';

/** The exit code of an audit that was stopped: an interrupted check is not a pass for CI. */
export const INTERRUPTED = 130;

const labLog = createLogger('audit');

/** What runs the page, for a report. */
export const describeLab = (profile: DeviceProfile, { engine }: Pick<WebKitLab, 'engine'>) => ({
    device: profileId(profile),
    os: process.platform,
    webkit: engine.webkit,
    playwright: engine.playwright,
});

interface LabWork {
    ctx: Pick<CliContext, 'cfg' | 'progress'>;
    profile: DeviceProfile;
    initScripts?: readonly string[];
    check: (page: LabPage, lab: WebKitLab, signal: AbortSignal) => Promise<AuditOutcome>;
}

/** Opens the page in WebKit without a window, checks it and closes everything. */
export const inLab = async (
    opening: Opening,
    { ctx, profile, initScripts = [], check }: LabWork,
): Promise<AuditOutcome> => {
    const { url, origin } = opening;
    const scope = createScope((error) => labLog.warn(`release failed: ${errorMessage(error)}`));

    registerCleanup(() => void scope.close(), INTERRUPTED);

    const lab = await startLab({ routing: origin !== undefined, headless: true });

    scope.own(lab.close);
    ctx.progress(
        `WebKit ${lab.engine.webkit} from Playwright ${lab.engine.playwright}, not from an iPhone. The page gets the size and user agent of an ${profile.label}`,
    );

    try {
        await waitForLocal(opening, ctx, scope);
        ctx.progress(`Opening ${url}…`);

        const page = await lab.openPage({
            url,
            profile,
            initScripts,
            signal: scope.signal,
            ...(origin ? { origin } : {}),
        });

        return await check(page, lab, scope.signal);
    } finally {
        await scope.close();
    }
};
