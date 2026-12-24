// `audit keyboard`: what a keyboard covers on a page. In WebKit on this computer the keyboard is
// simulated; on a phone it is the real one, for the field that the person taps. The report says which.

import { type DeviceProfile, findProfile } from '../../core/device-profile.ts';
import {
    formatKeyboardAudit,
    type KeyboardAudit,
    KEYBOARD_MODES,
    KEYBOARD_SCENARIOS,
    type KeyboardMode,
    type KeyboardScenario,
    summaryOfAudit,
} from '../../core/keyboard-audit.ts';
import { createScope } from '../../core/scope.ts';
import type { InspectableTarget } from '../../node/drivers/types.ts';
import { auditKeyboard, auditNativeKeyboard } from '../../node/keyboard-audit.ts';
import { keyboardAuditScripts } from '../../node/keyboard-audit-page.ts';
import { createLogger } from '../../node/logger.ts';
import { errorMessage, isHttpUrl } from '../../shared/utils.ts';
import { choice, type CliContext, type CliValues } from '../context.ts';
import { DEFAULT_DEVICE, openingOf, waitForLocal } from '../lab-page.ts';
import { terminal } from '../output.ts';
import { providerOf, startLab } from '../providers.ts';
import { ensureIosProxy, logAdbPath, registerCleanup, releaseForwardsOnExit } from '../runtime.ts';

const USAGE = 'webview-lens audit keyboard [url] [--mode overlay|resize|native]';

/** An interrupted check is not a pass for CI. */
const INTERRUPTED = 130;

const commandLog = createLogger('audit');

const isMode = (value: string): value is KeyboardMode =>
    KEYBOARD_MODES.some((mode) => mode === value);

const isScenario = (value: string): value is KeyboardScenario =>
    KEYBOARD_SCENARIOS.some((scenario) => scenario === value);

/** It has to leave some of the page. */
const heightOf = (given: string | undefined, { viewport }: DeviceProfile): number | undefined => {
    if (given === undefined) return undefined;

    const height = Number(given);

    if (!Number.isInteger(height) || height <= 0 || height >= viewport.portrait.height) {
        throw new Error(
            `Invalid --keyboard-height "${given}". Expected CSS px between 1 and ${viewport.portrait.height - 1}`,
        );
    }

    return height;
};

const finish = (audit: KeyboardAudit): void => {
    formatKeyboardAudit(audit).forEach((line) => terminal.line(line));
    if (!summaryOfAudit(audit).ok) process.exitCode = 1;
};

const buttonOf = ({ button }: CliValues) => (button === undefined ? {} : { button });

const auditHere = async (
    ctx: CliContext,
    address: string | undefined,
    mode: Exclude<KeyboardMode, 'native'>,
): Promise<void> => {
    const { values } = ctx;
    const opening = openingOf(address, ctx);
    const { url, origin } = opening;
    const scenario = choice(
        'scenario',
        values.scenario,
        isScenario,
        `one of: ${KEYBOARD_SCENARIOS.join(', ')}`,
    );
    const profile = findProfile(values.device ?? DEFAULT_DEVICE);
    const height = heightOf(values['keyboard-height'], profile);
    const scope = createScope((error) => commandLog.warn(`release failed: ${errorMessage(error)}`));

    registerCleanup(() => void scope.close(), INTERRUPTED);

    const lab = await startLab({ routing: origin !== undefined, headless: true });

    scope.own(lab.close);
    terminal.line(
        `WebKit ${lab.engine.webkit} from Playwright ${lab.engine.playwright}, not from an iPhone. The page gets the size and user agent of an ${profile.label}`,
    );

    try {
        await waitForLocal(opening, ctx, scope);
        terminal.line(`Opening ${url}…`);

        const page = await lab.openPage({
            url,
            profile,
            initScripts: keyboardAuditScripts(profile),
            signal: scope.signal,
            ...(origin ? { origin } : {}),
        });

        finish(
            await auditKeyboard({
                page,
                profile,
                mode,
                ...(scenario ? { scenario } : {}),
                ...buttonOf(values),
                ...(height === undefined ? {} : { height }),
                log: terminal.line,
                signal: scope.signal,
            }),
        );
    } finally {
        await scope.close();
    }
};

/** What only a simulated keyboard takes. */
const LAB_FLAGS = ['device', 'scenario', 'keyboard-height'] as const;

const auditPhone = async (ctx: CliContext, address: string | undefined): Promise<void> => {
    const { cfg, values, targetOptions } = ctx;

    if (address !== undefined) {
        throw new Error(
            'A real keyboard is not supported at an address: WebKit on this computer has none. Open the page in the app on a phone and leave the address out',
        );
    }
    for (const flag of LAB_FLAGS) {
        if (values[flag] !== undefined) {
            throw new Error(`--${flag} is for a simulated keyboard, not for --mode native`);
        }
    }

    const driver = await ctx.selectDriver();
    const port = ctx.portFor(driver.platform);
    const scope = createScope((error) => commandLog.warn(`release failed: ${errorMessage(error)}`));

    registerCleanup(() => void scope.close(), INTERRUPTED);
    if (driver.platform === 'android') {
        logAdbPath();
        releaseForwardsOnExit(INTERRUPTED);
    }
    if (driver.platform === 'ios') await ensureIosProxy();

    const { inspector } = providerOf(driver);
    const pages = inspector.follow({
        ...targetOptions,
        ...(port !== undefined ? { port } : {}),
        matches: (page: InspectableTarget) =>
            page.type === 'page' &&
            isHttpUrl(page.url) &&
            (!cfg.match || page.url.includes(cfg.match)),
    });

    try {
        const { page } = await pages.findPage(await pages.findDevice(scope), scope);
        const session = await inspector.inspect(page);

        scope.own(session.close);
        finish(
            await auditNativeKeyboard({
                session,
                ...buttonOf(values),
                log: terminal.line,
                signal: scope.signal,
            }),
        );
    } finally {
        await scope.close();
    }
};

export const audit = async (ctx: CliContext): Promise<void> => {
    const [subject, address, ...rest] = ctx.args;
    const mode =
        choice('mode', ctx.values.mode, isMode, `one of: ${KEYBOARD_MODES.join(', ')}`) ??
        'overlay';

    if (subject !== 'keyboard' || rest.length > 0) {
        throw new Error(`Expected ${USAGE}: only keyboard, one address`);
    }

    return mode === 'native' ? auditPhone(ctx, address) : auditHere(ctx, address, mode);
};
