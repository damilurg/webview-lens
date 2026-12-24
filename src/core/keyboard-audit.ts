// What a keyboard covers on a page, told from numbers: where the field, the bars, the main button and
// the end of the page are while the keyboard is open. The numbers come from a simulated keyboard in a
// browser on this computer or from a real one on a phone, and a report always says from which.
//
// Internal: `audit keyboard` uses it, and nothing here knows what runs the page.

import type { Fidelity } from './device.ts';

/**
 * `overlay`: the keyboard lies over the page and only the visual viewport shrinks (WKWebView).
 * `resize`: the app makes the WebView smaller (Android adjustResize, Flutter).
 * `native`: the real one, on a phone.
 */
export const KEYBOARD_MODES = ['overlay', 'resize', 'native'] as const;

export type KeyboardMode = (typeof KEYBOARD_MODES)[number];

/** Which fields: those with a number pad, the others, or all. */
export const KEYBOARD_SCENARIOS = ['text', 'numeric'] as const;

export type KeyboardScenario = (typeof KEYBOARD_SCENARIOS)[number];

/** `warn`: it depends on what only a phone shows. `n/a`: there was nothing to check. */
export type CheckStatus = 'pass' | 'warn' | 'fail' | 'n/a';

export type CheckName = 'focus' | 'sticky' | 'button' | 'scroll' | 'orientation';

export interface Check {
    readonly name: CheckName;
    readonly status: CheckStatus;
    readonly detail: string;
}

/** Client coordinates, CSS px. */
export interface Box {
    /** `input#email` */
    readonly name: string;
    readonly top: number;
    readonly bottom: number;
    /** How much further up scrolling can bring it. */
    readonly room: number;
    /** It was there before the keyboard opened and is not shown now. */
    readonly gone?: boolean;
}

/** One look at the page while the keyboard is open. */
export interface KeyboardReading {
    /** The part of the page that the keyboard leaves. */
    readonly visibleTop: number;
    readonly visibleBottom: number;
    /** `null`: the field is not in focus any more. */
    readonly focus:
        | (Box & {
              /** The same part without the fixed and sticky bars over it. */
              readonly clearTop: number;
              readonly clearBottom: number;
          })
        | null;
    /** Fixed and sticky elements that were at the bottom while the keyboard was closed. */
    readonly bars: readonly Box[];
    readonly buttons: readonly Box[];
    /** What is still lowest when everything is scrolled up. `null`: nothing there scrolls away. */
    readonly end: (Box & { readonly control: boolean }) | null;
}

/** Rounding of the browser, not a covered edge. */
const TOLERANCE = 1;
/** Less than a line of text with the edges of its field. */
const SMALLEST_BAND = 40;

type Place = { at: 'visible' | 'reachable' | 'covered' | 'above'; hidden: number };

/** Where a box is in a band. A box taller than the band needs its first part there only. */
const placeOf = (
    { top, bottom, room }: Box,
    band: { readonly top: number; readonly bottom: number },
): Place => {
    const height = Math.min(bottom - top, Math.max(0, band.bottom - band.top));
    const hidden = Math.round(top + height - band.bottom);

    if (hidden > TOLERANCE)
        return { at: room + TOLERANCE >= hidden ? 'reachable' : 'covered', hidden };

    const above = Math.round(band.top - top);

    return above > TOLERANCE ? { at: 'above', hidden: above } : { at: 'visible', hidden: 0 };
};

const visibleBand = ({ visibleTop, visibleBottom }: KeyboardReading) => ({
    top: visibleTop,
    bottom: visibleBottom,
});

const LOST = 'the field lost the focus when the keyboard opened: the phone closes it again';

const checkFocus = (reading: KeyboardReading): Check => {
    const { focus } = reading;

    if (!focus) return { name: 'focus', status: 'fail', detail: LOST };

    const { at, hidden } = placeOf(focus, visibleBand(reading));

    if (at === 'visible') return { name: 'focus', status: 'pass', detail: 'the field is visible' };
    if (at === 'above') {
        return {
            name: 'focus',
            status: 'warn',
            detail: `the field is ${hidden} px above the visible part: the page scrolled past it`,
        };
    }
    if (at === 'reachable') {
        return {
            name: 'focus',
            status: 'warn',
            detail: `the field is ${hidden} px under the keyboard and the page did not move it, but it can be scrolled up`,
        };
    }

    // Room below helps only where something scrolls.
    if (!reading.end && focus.room === 0) {
        return {
            name: 'focus',
            status: 'fail',
            detail: `the field is ${hidden} px under the keyboard, and nothing around it scrolls`,
        };
    }

    return {
        name: 'focus',
        status: 'fail',
        detail: `the field is ${hidden} px under the keyboard, and ${hidden - Math.round(focus.room)} px stay under it however far it is scrolled: make room below it, for example padding-bottom: var(--wl-scroll-room)`,
    };
};

const checkSticky = (reading: KeyboardReading): Check => {
    const { focus, bars, visibleTop, visibleBottom } = reading;
    const name = 'sticky';

    if (!focus) return { name, status: 'n/a', detail: 'no field in focus' };
    if (placeOf(focus, visibleBand(reading)).at !== 'visible') {
        return { name, status: 'n/a', detail: 'the field itself is under the keyboard' };
    }

    const clear = { top: focus.clearTop, bottom: focus.clearBottom };
    const left = Math.max(0, Math.round(clear.bottom - clear.top));
    const { at, hidden } = placeOf(focus, clear);

    if (left === 0 || at === 'covered') {
        return {
            name,
            status: 'fail',
            detail: `the field is behind a fixed or sticky bar by ${Math.max(hidden, 1)} px (${left} px are left between the bars and the keyboard)`,
        };
    }
    if (at !== 'visible') {
        return {
            name,
            status: 'warn',
            detail: `the field is behind a fixed or sticky bar by ${hidden} px and the page did not move it, but it can be scrolled`,
        };
    }

    const under = bars.find(
        (bar) => !bar.gone && placeOf(bar, visibleBand(reading)).at === 'covered',
    );

    if (under) {
        return { name, status: 'warn', detail: `${under.name} is under the keyboard` };
    }
    if (bars.length === 0 && clear.top === visibleTop && clear.bottom === visibleBottom) {
        return { name, status: 'n/a', detail: 'no fixed or sticky bars' };
    }

    return { name, status: 'pass', detail: 'no bar covers the field or is covered' };
};

const checkButton = (button: Box, reading: KeyboardReading): Check => {
    const name = 'button';

    if (button.gone) {
        return {
            name,
            status: 'warn',
            detail: `${button.name} is not shown while the keyboard is open`,
        };
    }

    const { at, hidden } = placeOf(button, visibleBand(reading));

    if (at === 'visible') return { name, status: 'pass', detail: `${button.name} is visible` };
    // A person scrolls to a button, so this needs nothing from the phone.
    if (at !== 'covered') {
        return { name, status: 'pass', detail: `${button.name} is visible after scrolling` };
    }

    return {
        name,
        status: 'fail',
        detail: `${button.name} is ${hidden} px under the keyboard, and no scroll brings it up`,
    };
};

const SEVERITY: readonly CheckStatus[] = ['n/a', 'pass', 'warn', 'fail'];

const checkButtons = (reading: KeyboardReading): Check =>
    reading.buttons
        .map((button) => checkButton(button, reading))
        .reduce(
            (worst, check) =>
                SEVERITY.indexOf(check.status) > SEVERITY.indexOf(worst.status) ? check : worst,
            { name: 'button', status: 'n/a', detail: 'no button at the bottom, none in the form' },
        );

const checkScroll = (reading: KeyboardReading): Check => {
    const { end } = reading;
    const name = 'scroll';

    if (!end) return { name, status: 'n/a', detail: 'nothing on the page scrolls' };

    const { at, hidden } = placeOf(end, visibleBand(reading));

    if (at !== 'covered') {
        return { name, status: 'pass', detail: 'the end of the page can be scrolled into view' };
    }

    return {
        name,
        status: end.control ? 'fail' : 'warn',
        detail: `the page ends too early: ${hidden - Math.round(end.room)} px stay under the keyboard, ${end.name} among them`,
    };
};

const checkTurned = (turned: KeyboardReading | undefined): Check => {
    const name = 'orientation';

    if (!turned) return { name, status: 'n/a', detail: 'the phone was not turned' };
    if (!turned.focus) {
        return { name, status: 'fail', detail: 'the field lost the focus when the phone turned' };
    }

    const { focus } = turned;
    const clear = { top: focus.clearTop, bottom: focus.clearBottom };
    const left = Math.max(0, Math.round(clear.bottom - clear.top));
    const { at, hidden } = placeOf(focus, clear);

    // Here a part of the field is not enough: what is left may be less than the field.
    if (focus.bottom - focus.top > left + TOLERANCE && left < SMALLEST_BAND) {
        return {
            name,
            status: 'fail',
            detail: `turned to landscape, only ${left} px are left for the field`,
        };
    }
    if (at === 'visible') {
        return { name, status: 'pass', detail: 'the field is visible in landscape too' };
    }
    if (at === 'covered') {
        return {
            name,
            status: 'fail',
            detail: `turned to landscape, ${hidden} px of the field are covered, and no scroll brings them up`,
        };
    }

    return {
        name,
        status: 'warn',
        detail: `turned to landscape, ${hidden} px of the field are covered and the page did not move it, but it can be scrolled`,
    };
};

/** The checks of one field, always the same five in the same order. */
export const judgeField = ({
    open,
    turned,
}: {
    /** With the keyboard open. */
    open: KeyboardReading;
    /** The same after the phone was turned. */
    turned?: KeyboardReading;
}): readonly Check[] => [
    checkFocus(open),
    checkSticky(open),
    checkButtons(open),
    checkScroll(open),
    checkTurned(turned),
];

const SYNTHETIC = {
    keyboard: 'simulated',
    viewport: 'simulated',
    focus: 'simulated',
    orientation: 'simulated',
    engine: 'simulated',
    // iOS moves the page by itself to show the field. Nothing here does that.
    panning: 'unsupported',
    safeArea: 'unsupported',
    accessoryBar: 'unsupported',
    autofill: 'unsupported',
} as const satisfies Readonly<Record<string, Fidelity>>;

export type KeyboardSignal = keyof typeof SYNTHETIC;

export type KeyboardSignals = Readonly<Record<KeyboardSignal, Fidelity>>;

const NATIVE: KeyboardSignals = {
    keyboard: 'native',
    viewport: 'native',
    focus: 'native',
    orientation: 'unsupported',
    engine: 'native',
    panning: 'native',
    safeArea: 'native',
    accessoryBar: 'native',
    autofill: 'native',
};

/** Where each part of an audit comes from. */
export const keyboardSignals = (mode: KeyboardMode): KeyboardSignals =>
    mode === 'native' ? NATIVE : SYNTHETIC;

export interface KeyboardAudit {
    readonly mode: KeyboardMode;
    readonly signals: KeyboardSignals;
    /** Its height in CSS px. `landscape` is missing where the phone was not turned. */
    readonly keyboard: { readonly portrait: number; readonly landscape?: number };
    readonly fields: readonly { readonly field: string; readonly checks: readonly Check[] }[];
    /** Fields of the page that were not checked: there were too many. */
    readonly skipped: number;
}

export const summaryOfAudit = ({
    fields,
}: Pick<KeyboardAudit, 'fields'>): { ok: boolean; failed: number; warned: number } => {
    const count = (status: CheckStatus) =>
        fields.flatMap(({ checks }) => checks).filter((check) => check.status === status).length;
    const failed = count('fail');

    return { ok: fields.length > 0 && failed === 0, failed, warned: count('warn') };
};

const SIGNAL_NAMES: ReadonlyArray<readonly [KeyboardSignal, string]> = [
    ['keyboard', 'the height of the keyboard'],
    ['viewport', 'the viewport and its events'],
    ['focus', 'the tap on the field (a script sets the focus)'],
    ['orientation', 'the turn'],
    ['engine', 'the engine (WebKit of this computer)'],
    ['panning', "the phone's own panning to the field"],
    ['safeArea', 'safe area (env() is 0)'],
    ['accessoryBar', 'the bar above the keyboard'],
    ['autofill', 'autofill'],
];

const MARKS: Readonly<Record<CheckStatus, string>> = {
    pass: '✓',
    warn: '!',
    fail: '✗',
    'n/a': '–',
};

const HOW: Readonly<Record<KeyboardMode, string>> = {
    overlay: 'over the page, as in a WKWebView',
    resize: 'the page gets smaller, as with adjustResize on Android',
    native: 'on the phone',
};

const describeKeyboard = ({ mode, keyboard: { portrait, landscape } }: KeyboardAudit): string => {
    const kind = mode === 'native' ? 'Real keyboard' : 'Synthetic keyboard';
    const turned = landscape === undefined ? '' : `, ${landscape} px in landscape`;

    return `${kind}, ${HOW[mode]}: ${portrait} px${turned}`;
};

const describeResult = (audit: KeyboardAudit): string => {
    const { failed, warned } = summaryOfAudit(audit);
    const counts = `${failed} covered or lost (✗), ${warned} to look at (!)`;

    return audit.mode === 'native'
        ? `Result: ${counts}`
        : `Result: ${counts}. A pass here is not a pass on an iPhone: check it there with \`audit keyboard --mode native\``;
};

/** What is wrong comes first, one line each; what passed is one line. */
const describeChecks = (checks: readonly Check[]): string[] => {
    const of = (wanted: CheckStatus) => checks.filter(({ status }) => status === wanted);
    const passed = of('pass').map(({ name }) => name);

    return [
        ...[...of('fail'), ...of('warn')].map(
            ({ name, status, detail }) => `  ${MARKS[status]} ${name}: ${detail}`,
        ),
        ...(passed.length > 0 ? [`  ${MARKS.pass} ${passed.join(', ')}`] : []),
        ...of('n/a').map(({ name, detail }) => `  ${MARKS['n/a']} ${name}: n/a, ${detail}`),
    ];
};

/** The report in words, one line each. */
export const formatKeyboardAudit = (audit: KeyboardAudit): string[] => {
    const named = (wanted: Fidelity): string =>
        SIGNAL_NAMES.filter(([signal]) => audit.signals[signal] === wanted)
            .map(([, name]) => name)
            .join(', ');

    return [
        describeKeyboard(audit),
        ...(audit.mode === 'native'
            ? []
            : [`Simulated: ${named('simulated')}`, `Not imitated: ${named('unsupported')}`]),
        ...audit.fields.flatMap(({ field, checks }) => ['', field, ...describeChecks(checks)]),
        ...(audit.skipped > 0 ? ['', `${audit.skipped} more fields were not checked`] : []),
        '',
        describeResult(audit),
    ];
};
