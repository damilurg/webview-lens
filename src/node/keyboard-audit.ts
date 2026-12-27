// `audit keyboard`: opens a keyboard at each field of a page and collects what it covers. With a page
// of the WebKit lab the keyboard is simulated; with a page on a phone it is the one that the person
// opens by a tap. The verdicts are in src/core/keyboard-audit.ts, the same for both.

import type { DeviceProfile, Orientation } from '../core/device-profile.ts';
import {
    type Check,
    judgeField,
    type KeyboardAudit,
    type KeyboardMode,
    type KeyboardScenario,
    keyboardSignals,
} from '../core/keyboard-audit.ts';
import { shadeBelow } from '../core/picture.ts';
import { errorMessage, sleep, withTimeout } from '../shared/utils.ts';
import type { LabPage } from './drivers/playwright/lab.ts';
import type { InspectorSession } from './drivers/types.ts';
import {
    AUDIT_CALLS,
    AUDIT_SCRIPT,
    decodeDone,
    decodeFoundFields,
    decodePageReading,
    type PageReading,
} from './keyboard-audit-page.ts';
import { takeLabPicture } from './lab-picture.ts';
import { createLogger } from './logger.ts';
import { decodePng, encodePng } from './png.ts';

const auditLog = createLogger('keyboard-audit');

/**
 * CSS px, for every profile and both ways a keyboard comes.
 * Portrait: the tallest that `keyboard` measured on an iPhone 17 Pro, iOS 26.6.1, in an app, for a
 * text field (docs/recipes.md, 369 to 403).
 * Landscape: what another project read off the iOS simulator for an iPhone 17 Pro
 * (https://github.com/hookr-dev/YapStack/pull/267, 218 to 223), for a native field: a field of a web
 * page has one more bar above the keyboard. Not measured by this project.
 * A number pad is lower. No measured height was found, so it gets the same.
 */
export const KEYBOARD_HEIGHTS: Readonly<Record<Orientation, number>> = {
    portrait: 403,
    landscape: 223,
};

const MAX_FIELDS = 20;
/** The page was loaded again in the middle: a dev server does that when it has found a new dependency. */
const MAX_STARTS = 3;

/**
 * How long a page may take to answer a keyboard: `keepFocusedInputVisible` looks 350 ms after the
 * focus and then scrolls smoothly.
 */
const SETTLE = { atLeastMs: 700, everyMs: 100, atMostMs: 3000 } as const;

export interface AuditKeyboardOptions {
    /** Opened with `keyboardAuditScripts`. */
    page: Pick<LabPage, 'evaluate' | 'resize' | 'closed' | 'picture'>;
    /** The page is upright and has the profile's size. */
    profile: Pick<DeviceProfile, 'viewport'>;
    mode: Exclude<KeyboardMode, 'native'>;
    /** Default: every field that opens a keyboard. */
    scenario?: KeyboardScenario;
    /** CSS of the button that has to stay in reach. Default: the lowest one, and that of the form. */
    button?: string;
    /** Of the keyboard in portrait. */
    height?: number;
    /** How long to wait for the first field. */
    appearMs?: number;
    /** How long at least the page gets to answer the keyboard. */
    settleMs?: number;
    /** Takes a picture of each field with a failed check, while the keyboard is open. Default: false. */
    pictures?: boolean;
    log?: (line: string) => void;
    signal?: AbortSignal;
}

/** The page as a failed check found it, with the part under the keyboard greyed out. */
export interface KeyboardPicture {
    /** Of `fields` of the audit. */
    readonly index: number;
    readonly orientation: Orientation;
    readonly png: Buffer;
}

export interface LabKeyboardAudit extends KeyboardAudit {
    readonly pictures: readonly KeyboardPicture[];
}

class PageReplaced extends Error {}

const isFailed = ({ status }: Check): boolean => status === 'fail';

type Evaluate = (expression: string) => Promise<unknown>;

const readPage = async (evaluate: Evaluate): Promise<PageReading> => {
    const reading = decodePageReading(await evaluate(AUDIT_CALLS.read));

    if (!reading) throw new Error('The page gave no readable answer: nothing was checked');

    return reading;
};

const NO_FIELD: Readonly<Record<KeyboardScenario | 'any', string>> = {
    any: 'There is no field that opens a keyboard on the page',
    text: 'There is no field that opens a keyboard with letters on the page',
    numeric:
        'There is no field that opens a keyboard with numbers on the page (inputmode="numeric", "decimal" or "tel", type="tel")',
};

const checkSelector = (error: 'selector' | 'button' | undefined, button: string | null): void => {
    if (error === 'selector') throw new Error(`--button "${button}" is no CSS selector`);
    if (error === 'button') throw new Error(`--button "${button}": nothing on the page has it`);
};

/** The fields, once the page has loaded and shows the same ones twice. */
const findFields = async (
    evaluate: Evaluate,
    {
        button = null,
        scenario = null,
    }: { button?: string | null; scenario?: KeyboardScenario | null },
    { appearMs, signal }: { appearMs: number; signal?: AbortSignal | undefined },
): Promise<readonly string[]> => {
    const deadline = Date.now() + appearMs;
    let before: string | undefined;

    for (;;) {
        const found = decodeFoundFields(await evaluate(AUDIT_CALLS.begin(button, scenario)));
        const isLast = Date.now() >= deadline;
        const now = JSON.stringify(found?.fields);

        signal?.throwIfAborted();
        if (found?.error === 'selector') checkSelector(found.error, button);
        if (found && found.fields.length > 0 && (isLast || (found.loaded && now === before))) {
            if (found.error !== 'button' || isLast) {
                checkSelector(found.error, button);

                return found.fields;
            }
        }
        if (isLast) {
            throw new Error(`${NO_FIELD[scenario ?? 'any']}: nothing was checked`);
        }
        before = now;
        await sleep(SETTLE.everyMs);
    }
};

interface Settling {
    settleMs: number;
    signal?: AbortSignal | undefined;
}

/** A reading that has stopped changing. */
const settled = async (
    evaluate: Evaluate,
    { settleMs, signal }: Settling,
): Promise<PageReading> => {
    const start = Date.now();
    let before: string | undefined;

    await sleep(settleMs);
    for (;;) {
        signal?.throwIfAborted();

        const reading = await readPage(evaluate);
        const now = JSON.stringify(reading);

        if (now === before || Date.now() - start > SETTLE.atMostMs) return reading;
        before = now;
        await sleep(SETTLE.everyMs);
    }
};

const auditOnce = async ({
    page,
    profile: { viewport },
    mode,
    scenario,
    button,
    height = KEYBOARD_HEIGHTS.portrait,
    appearMs = 15_000,
    settleMs = SETTLE.atLeastMs,
    pictures: withPictures = false,
    log,
    signal,
}: AuditKeyboardOptions): Promise<LabKeyboardAudit> => {
    const keyboard = { portrait: height, landscape: KEYBOARD_HEIGHTS.landscape };
    /** The page as it is with a keyboard of `px`; 0: closed. */
    const show = async (orientation: Orientation, px: number) => {
        const { width, height: full } = viewport[orientation];

        await page.resize({ width, height: mode === 'resize' ? full - px : full });
        await page.evaluate(AUDIT_CALLS.turn(orientation === 'landscape'));
        await page.evaluate(AUDIT_CALLS.cover(mode === 'overlay' ? px : 0, width));
    };

    // Turned, when the page was loaded again in the middle.
    await show('portrait', 0);

    const found = await findFields(
        page.evaluate,
        { button: button ?? null, scenario: scenario ?? null },
        { appearMs, signal },
    );
    const fields: KeyboardAudit['fields'][number][] = [];
    /** With the keyboard at a field, in the document where it was opened. */
    const look = async (): Promise<PageReading> => {
        const reading = await settled(page.evaluate, { settleMs, signal });

        if (!reading.hasTarget) throw new PageReplaced('another document answers');

        return reading;
    };

    const pictures: KeyboardPicture[] = [];
    /** The report stands without its picture, so a page that gives none is no error. */
    const take = async (index: number, orientation: Orientation): Promise<void> => {
        try {
            const png = await takeLabPicture({ page });

            if (!png) throw new Error('the page changed meanwhile');

            // Nothing on the page shows the simulated keyboard. With `resize` the picture ends where it is.
            const visible = viewport[orientation].height - keyboard[orientation];

            pictures.push({
                index,
                orientation,
                png: encodePng(shadeBelow(decodePng(png), visible)),
            });
        } catch (error) {
            log?.(`No picture of field ${index + 1} in ${orientation}: ${errorMessage(error)}`);
        }
    };

    log?.(`Checking ${Math.min(found.length, MAX_FIELDS)} of ${found.length} fields…`);

    for (const [index, field] of found.slice(0, MAX_FIELDS).entries()) {
        // Looked for again: a page may have drawn them anew after the field before.
        const now = decodeFoundFields(
            await page.evaluate(AUDIT_CALLS.begin(button ?? null, scenario ?? null)),
        );
        const at = now?.fields[index] === field ? index : (now?.fields.indexOf(field) ?? -1);

        if (at < 0 || !decodeDone(await page.evaluate(AUDIT_CALLS.focus(at)))) {
            throw new PageReplaced(`${field} is not on the page any more`);
        }
        await show('portrait', keyboard.portrait);

        const open = await look();

        if (withPictures && judgeField({ open }).some(isFailed)) await take(index, 'portrait');
        await show('landscape', keyboard.landscape);

        const turned = await look();
        const checks = judgeField({ open, turned });

        if (
            withPictures &&
            checks.some((check) => check.name === 'orientation' && isFailed(check))
        ) {
            await take(index, 'landscape');
        }
        await show('portrait', 0);
        await page.evaluate(AUDIT_CALLS.leave);
        await settled(page.evaluate, { settleMs, signal });
        fields.push({ field, checks });
    }

    return {
        mode,
        signals: keyboardSignals(mode),
        keyboard,
        fields,
        skipped: Math.max(0, found.length - MAX_FIELDS),
        pictures,
    };
};

/**
 * Checks every field of a page of the WebKit lab with a simulated keyboard, upright and turned.
 * Rejects when there is nothing to check: that is never a pass.
 */
export const auditKeyboard = async (options: AuditKeyboardOptions): Promise<LabKeyboardAudit> => {
    const { page, signal } = options;
    let started = 0;
    let isGone = false;

    void page.closed.then(() => {
        isGone = true;
    });
    /** The scripts are in every document; one without `begin` is a new one. */
    const evaluate: Evaluate = async (expression) => {
        try {
            return await page.evaluate(expression);
        } catch (error) {
            signal?.throwIfAborted();
            if (isGone) throw new Error('The page closed: nothing was checked', { cause: error });
            throw new PageReplaced(`the page was loaded again: ${errorMessage(error)}`);
        }
    };

    for (;;) {
        started += 1;
        try {
            return await auditOnce({ ...options, page: { ...page, evaluate } });
        } catch (error) {
            if (!(error instanceof PageReplaced)) throw error;
            auditLog.debug(`start ${started}: ${error.message}`);
            if (started >= MAX_STARTS) {
                throw new Error(
                    'The page keeps loading or drawing itself anew while its fields are checked: nothing was checked',
                    { cause: error },
                );
            }
            await sleep(SETTLE.atLeastMs);
        }
    }
};

export interface AuditNativeOptions {
    session: Pick<InspectorSession, 'evaluate' | 'closed'>;
    button?: string;
    log: (line: string) => void;
    /** How long the person has for the tap. */
    waitMs?: number;
    /** A page that does not answer this long is taken for gone. */
    answerMs?: number;
    everyMs?: number;
    signal?: AbortSignal;
}

/**
 * The same checks for the field that the person taps on the phone, once its real keyboard has
 * settled. Reads only: the page is not scrolled, focused or turned.
 */
export const auditNativeKeyboard = async ({
    session,
    button,
    log,
    waitMs = 120_000,
    answerMs = 5000,
    everyMs = 300,
    signal,
}: AuditNativeOptions): Promise<KeyboardAudit> => {
    const deadline = Date.now() + waitMs;
    let isGone = false;

    void session.closed.then(() => {
        isGone = true;
    });

    const evaluate: Evaluate = async (expression) => {
        const answer = await withTimeout(session.evaluate(expression), answerMs);

        if (answer.timedOut) {
            throw new Error('The page does not answer: bring the app to the front and try again');
        }

        return answer.value;
    };
    const start = async () => {
        await evaluate(AUDIT_SCRIPT);

        const found = decodeFoundFields(await evaluate(AUDIT_CALLS.begin(button ?? null, null)));

        checkSelector(found?.error, button ?? null);
    };
    let hasBeenClosed = false;
    let hasAsked = false;
    let before: string | undefined;

    await start();
    log('Tap a field on the phone');
    for (;;) {
        signal?.throwIfAborted();
        if (isGone) throw new Error('The page closed: nothing was checked');
        if (Date.now() >= deadline) {
            throw new Error(
                `No keyboard opened in ${Math.round(waitMs / 1000)} s: nothing was checked`,
            );
        }

        const reading = decodePageReading(await evaluate(AUDIT_CALLS.read));
        const now = JSON.stringify(reading);

        // A new document has no script yet.
        if (!reading) await start();
        if (reading && !reading.open) {
            hasBeenClosed = true;
            // What is at the bottom, as long as nothing covers it.
            if (!reading.focus && now !== before) await evaluate(AUDIT_CALLS.mark);
        }
        if (reading?.open && !hasBeenClosed && !hasAsked) {
            hasAsked = true;
            log('The keyboard is open already: close it once, then tap the field again');
        }
        if (reading?.open && hasBeenClosed && reading.focus && now === before) {
            return {
                mode: 'native',
                signals: keyboardSignals('native'),
                keyboard: { portrait: reading.keyboardHeight },
                fields: [{ field: reading.focus.name, checks: judgeField({ open: reading }) }],
                skipped: 0,
            };
        }
        before = now;
        await sleep(everyMs);
    }
};
