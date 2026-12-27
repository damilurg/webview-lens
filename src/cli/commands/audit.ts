// `audit keyboard`: what a keyboard covers on a page. In WebKit on this computer the keyboard is
// simulated; on a phone it is the real one, for the field that the person taps. The report says which.
// `audit screen`: whether the page in that WebKit still looks like the picture that was kept.
// `audit --budget`: whether it shows itself there in time.

import type { CheckCase } from '../../core/check-report.ts';
import { type DeviceProfile, findProfile } from '../../core/device-profile.ts';
import {
    type Check,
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
import {
    auditKeyboard,
    auditNativeKeyboard,
    type KeyboardPicture,
} from '../../node/keyboard-audit.ts';
import { keyboardAuditScripts } from '../../node/keyboard-audit-page.ts';
import { createLogger } from '../../node/logger.ts';
import { redactSecrets } from '../../node/redact.ts';
import { errorMessage, isHttpUrl } from '../../shared/utils.ts';
import { describeLab, inLab, INTERRUPTED } from '../audit-lab.ts';
import { type AuditOutcome, fileName, pageName, reportAudit } from '../audit-report.ts';
import { auditSpeed } from '../audit-budget.ts';
import { auditPicture } from '../audit-screen.ts';
import { choice, type CliContext, type CliValues } from '../context.ts';
import { DEFAULT_DEVICE, openingOf } from '../lab-page.ts';
import { labStartOf } from '../lab-setup.ts';
import { providerOf } from '../providers.ts';
import { ensureIosProxy, logAdbPath, registerCleanup, releaseForwardsOnExit } from '../runtime.ts';

const USAGE =
    'webview-lens audit keyboard [url] [--mode overlay|resize|native], webview-lens audit screen [url] or webview-lens audit [url] --budget lcp=2500';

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

const buttonOf = ({ button }: CliValues) => (button === undefined ? {} : { button });

const keyboardOutcome = (
    audit: KeyboardAudit,
    properties: Readonly<Record<string, string>>,
    pictures: readonly KeyboardPicture[] = [],
): AuditOutcome => {
    const { mode, signals, keyboard, skipped } = audit;
    const fields = audit.fields.map(({ field, checks }, index) => {
        const name = redactSecrets(field);

        return {
            field: name,
            checks: checks.map((check) => ({ ...check, detail: redactSecrets(check.detail) })),
            // With its number: two fields of a page may have the same name.
            pictures: pictures
                .filter((picture) => picture.index === index)
                .map(({ orientation, png }) => ({
                    orientation,
                    name: `${index + 1}-${fileName(name)}-${orientation}.png`,
                    data: png,
                })),
        };
    });
    const caseOf = (
        { field, pictures: taken }: (typeof fields)[number],
        check: Check,
    ): CheckCase => {
        const orientation = check.name === 'orientation' ? 'landscape' : 'portrait';
        const files = taken.filter((picture) => picture.orientation === orientation);

        return { of: field, ...check, files: files.map(({ name }) => name) };
    };

    return {
        ok: summaryOfAudit(audit).ok,
        details: {
            lab: mode === 'native' ? null : properties,
            mode,
            signals,
            keyboard,
            fields: fields.map(({ field, checks }) => ({ field, checks })),
            skipped,
        },
        properties: { ...properties, mode },
        cases: fields.flatMap((field) => field.checks.map((check) => caseOf(field, check))),
        files: fields.flatMap((field) => field.pictures),
    };
};

const auditHere = async (
    ctx: CliContext,
    address: string | undefined,
    mode: Exclude<KeyboardMode, 'native'>,
): Promise<void> => {
    const { values, progress } = ctx;
    const opening = openingOf(address, ctx);
    const scenario = choice(
        'scenario',
        values.scenario,
        isScenario,
        `one of: ${KEYBOARD_SCENARIOS.join(', ')}`,
    );
    const profile = findProfile(values.device ?? DEFAULT_DEVICE);
    const height = heightOf(values['keyboard-height'], profile);
    const start = labStartOf(ctx);
    const name = [
        'keyboard',
        mode,
        scenario,
        pageName(opening.url, values.name),
        values.name === undefined && start.state,
        profile.name,
    ]
        .filter(Boolean)
        .join('-');

    return reportAudit({ ctx, subject: 'keyboard', name, url: opening.url }, () =>
        inLab(opening, {
            ctx,
            profile,
            start,
            initScripts: keyboardAuditScripts(profile),
            look: (page, _, signal) =>
                auditKeyboard({
                    page,
                    profile,
                    mode,
                    ...(scenario ? { scenario } : {}),
                    ...buttonOf(values),
                    ...(height === undefined ? {} : { height }),
                    pictures: values.artifacts !== undefined,
                    log: progress,
                    signal,
                }),
            tell: (audit, lab) => {
                formatKeyboardAudit(audit).forEach((line) => progress(line));

                return keyboardOutcome(audit, describeLab(profile, lab), audit.pictures);
            },
        }),
    );
};

/** What only a page in WebKit on this computer takes. */
const LAB_FLAGS = [
    'device',
    'scenario',
    'keyboard-height',
    'throttle',
    'fill',
    'press',
    'offline',
] as const;

const auditPhone = async (ctx: CliContext, address: string | undefined): Promise<void> => {
    const { values } = ctx;

    if (address !== undefined) {
        throw new Error(
            'A real keyboard is not supported at an address: WebKit on this computer has none. Open the page in the app on a phone and leave the address out',
        );
    }
    for (const flag of LAB_FLAGS) {
        if (values[flag] !== undefined) {
            throw new Error(
                `--${flag} is for a page in WebKit on this computer, not for --mode native`,
            );
        }
    }

    return reportAudit(
        { ctx, subject: 'keyboard', name: `keyboard-native-${fileName(values.name ?? 'phone')}` },
        () => checkPhone(ctx),
    );
};

const checkPhone = async (ctx: CliContext): Promise<AuditOutcome> => {
    const { cfg, values, targetOptions, progress } = ctx;
    const driver = await ctx.selectDriver();
    const port = ctx.portFor(driver.platform);
    const scope = createScope((error) => commandLog.warn(`release failed: ${errorMessage(error)}`));

    registerCleanup(() => void scope.close(), INTERRUPTED);
    if (driver.platform === 'android') {
        logAdbPath(progress);
        releaseForwardsOnExit(INTERRUPTED);
    }
    if (driver.platform === 'ios') await ensureIosProxy(progress);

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

        const audit = await auditNativeKeyboard({
            session,
            ...buttonOf(values),
            log: progress,
            signal: scope.signal,
        });

        formatKeyboardAudit(audit).forEach((line) => progress(line));

        return keyboardOutcome(audit, { platform: driver.platform });
    } finally {
        await scope.close();
    }
};

/** Flags that some of the checks do not take, and those that do. */
const ONLY_FOR = [
    ...(['mode', 'scenario', 'button', 'keyboard-height'] as const).map(
        (flag) => [flag, 'audit keyboard', ['keyboard']] as const,
    ),
    ...(['element', 'baseline', 'update-baseline', 'max-diff'] as const).map(
        (flag) => [flag, 'audit screen', ['screen']] as const,
    ),
    // The numbers are those of a page that opens: what happens to it later does not change them.
    ...(['fill', 'press', 'offline'] as const).map(
        (flag) => [flag, 'audit keyboard and audit screen', ['keyboard', 'screen']] as const,
    ),
    ['budget', 'audit [url] and vitals', ['budget']],
] as const;

export const audit = async (ctx: CliContext): Promise<void> => {
    const { args, values, cfg } = ctx;
    const [first, ...rest] = args;
    const subject = first === 'keyboard' || first === 'screen' ? first : 'budget';
    const addresses = subject === 'budget' ? args : rest;

    if (addresses.length > 1 || (subject === 'budget' && cfg.budget === undefined)) {
        throw new Error(`Expected ${USAGE}: one address`);
    }

    const foreign = ONLY_FOR.find(
        ([flag, , subjects]) =>
            values[flag] !== undefined && !subjects.some((one) => one === subject),
    );

    if (foreign) {
        const [flag, home] = foreign;
        const here = subject === 'budget' ? 'audit --budget' : `audit ${subject}`;

        throw new Error(`--${flag} is for ${home}, not for ${here}`);
    }
    if (values.artifacts === '') throw new Error('Expected a folder after --artifacts');
    if (subject === 'budget') return auditSpeed(ctx, cfg.budget ?? '', addresses[0]);
    if (subject === 'screen') return auditPicture(ctx, addresses[0]);

    const mode =
        choice('mode', values.mode, isMode, `one of: ${KEYBOARD_MODES.join(', ')}`) ?? 'overlay';

    return mode === 'native' ? auditPhone(ctx, addresses[0]) : auditHere(ctx, addresses[0], mode);
};
