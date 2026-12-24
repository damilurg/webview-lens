// A page in WebKit without a window, for as long as an audit looks at it.

import { type DeviceProfile, profileId } from '../core/device-profile.ts';
import { createScope } from '../core/scope.ts';
import type { LabPage, WebKitLab } from '../node/drivers/playwright/lab.ts';
import type { NetworkThrottlePreset } from '../node/drivers/types.ts';
import { isPrepared, prepareLabPage } from '../node/lab-setup.ts';
import { createLogger } from '../node/logger.ts';
import { errorMessage } from '../shared/utils.ts';
import type { AuditOutcome } from './audit-report.ts';
import type { CliContext } from './context.ts';
import { type Opening, waitForLocal } from './lab-page.ts';
import { describeStart, type LabStart, networkProperty } from './lab-setup.ts';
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
    throttle?: NetworkThrottlePreset;
    initScripts?: readonly string[];
}

/** WebKit without a window, and how to open the page in it. */
export interface OpenLab {
    lab: WebKitLab;
    /** Each time in a context of its own, as on a first visit. */
    open: () => Promise<LabPage>;
    signal: AbortSignal;
}

/** Starts WebKit without a window, hands it over and closes everything. */
export const withLab = async (
    opening: Opening,
    { ctx, profile, throttle = 'none', initScripts = [] }: LabWork,
    work: (opened: OpenLab) => Promise<AuditOutcome>,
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

        return await work({
            lab,
            open: () =>
                lab.openPage({
                    url,
                    profile,
                    throttle,
                    initScripts,
                    onNetworkError: ctx.progress,
                    signal: scope.signal,
                    ...(origin ? { origin } : {}),
                }),
            signal: scope.signal,
        });
    } finally {
        await scope.close();
    }
};

interface PageCheck<Found> extends Omit<LabWork, 'throttle'> {
    /** What is done to the page first. */
    start: LabStart;
    look: (page: LabPage, lab: WebKitLab, signal: AbortSignal) => Promise<Found>;
    /** Says and keeps what was found. Only called when it was found on the page that was prepared. */
    tell: (found: Found, lab: WebKitLab) => AuditOutcome;
}

/** Opens the page, brings it to the state that was asked for and checks it. */
export const inLab = <Found>(
    opening: Opening,
    { start, look, tell, ...more }: PageCheck<Found>,
): Promise<AuditOutcome> => {
    const { throttle, setup } = start;
    const { progress } = more.ctx;

    return withLab(opening, { ...more, throttle }, async ({ lab, open, signal }) => {
        if (throttle !== 'none') {
            progress(`Everything the page loads comes as over ${throttle} (simulated)`);
        }

        const page = await open();

        if (setup) await prepareLabPage({ page, setup, log: progress, signal });

        const found = await look(page, lab, signal);

        // Another document is without what was typed, and with the page as it opens.
        if (start.state !== '' && !(await isPrepared(page))) {
            throw new Error(
                'The page was loaded again after it was prepared, so another state of it was checked: that is no result',
            );
        }

        const outcome = tell(found, lab);

        return {
            ...outcome,
            details: { ...outcome.details, setup: describeStart(start) },
            properties: { ...outcome.properties, ...networkProperty(start) },
        };
    });
};
