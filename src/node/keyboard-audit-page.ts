// The page side of `audit keyboard`: scripts that run in the page and answer with JSON. One finds the
// fields, bars and buttons and measures them; the other stands in for a keyboard where there is none.
// The keyboard math is that of webview-lens/viewport, injected as source, as `keyboard` does.

import type { DeviceProfile } from '../core/device-profile.ts';
import type { Box, KeyboardReading } from '../core/keyboard-audit.ts';
import { bool, type Decoder, list, num, parseJson, rec, str } from '../shared/decode.ts';
import {
    computeViewport,
    EDITABLE,
    layoutViewportHeight,
    measureViewport,
    nextBaseline,
    unobstructedBottom,
    unobstructedTop,
    visibleBottomInClient,
} from '../viewport/compute.ts';

const AUDIT_GLOBAL = '__webviewLensAudit';
const SIMULATOR_GLOBAL = '__webviewLensKeyboardStandIn';

/** Editable, but opened by a picker or by nothing. */
const WITHOUT_KEYBOARD = [
    'date',
    'time',
    'datetime-local',
    'month',
    'week',
    'color',
    'file',
    'range',
    'reset',
    'image',
    'hidden',
];

/**
 * Finds and measures. `read()` changes nothing on the page; only `focus()` and `leave()` do, and they
 * are not used on a phone.
 */
export const AUDIT_SCRIPT = `
(() => {
    if (window.${AUDIT_GLOBAL}) return 'ok';
    const computeViewport = ${computeViewport.toString()};
    const nextBaseline = ${nextBaseline.toString()};
    const measureViewport = ${measureViewport.toString()};
    const unobstructedBottom = ${unobstructedBottom.toString()};
    const unobstructedTop = ${unobstructedTop.toString()};
    const visibleBottomInClient = ${visibleBottomInClient.toString()};
    const layoutViewportHeight = ${layoutViewportHeight.toString()};
    const EDITABLE = ${JSON.stringify(EDITABLE)};
    const WITHOUT_KEYBOARD = ${JSON.stringify(WITHOUT_KEYBOARD)};
    const BUTTONS = 'button, [role="button"], input[type="submit"], input[type="button"]';
    const NAVIGATION = 'nav, [role="navigation"], [role="tablist"]';
    const MAX_ELEMENTS = 10000;
    let fields = [], bars = [], buttons = [], selector = null, target = null, tracker = null;

    const layoutHeight = () => layoutViewportHeight({ innerHeight,
        clientHeight: document.documentElement.clientHeight, standardsMode: document.compatMode === 'CSS1Compat' });
    const positionOf = (el) => getComputedStyle(el).position;
    const isStuck = (el) => ['fixed', 'sticky'].includes(positionOf(el));
    const isShown = (el) => {
        if (!el.isConnected) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < innerWidth &&
            getComputedStyle(el).visibility !== 'hidden';
    };
    const describe = (el) => {
        const id = el.id ? '#' + el.id : '';
        const name = el.getAttribute('name') ? '[name=' + el.getAttribute('name') + ']' : '';
        const first = el.classList && el.classList[0] ? '.' + el.classList[0] : '';
        return el.tagName.toLowerCase() + (id + name || first);
    };
    // As written too: WebKit on Windows has no date pickers and calls such a field a text one, an iPhone has them.
    const hasPicker = (el) => WITHOUT_KEYBOARD.includes(el.type) ||
        WITHOUT_KEYBOARD.includes((el.getAttribute('type') || '').toLowerCase());
    const takesKeyboard = (el) => el.matches(EDITABLE) && el.tagName !== 'SELECT' && !el.disabled &&
        !el.readOnly && el.getAttribute('inputmode') !== 'none' && !hasPicker(el);
    const isNumeric = (el) => ['numeric', 'decimal', 'tel'].includes(el.getAttribute('inputmode')) ||
        (el.type === 'tel' && !el.getAttribute('inputmode'));

    const scrollerRoom = (el) => ['auto', 'scroll'].includes(getComputedStyle(el).overflowY)
        ? Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop) : 0;
    const pageRoom = () => {
        const root = document.scrollingElement;
        const ofHtml = getComputedStyle(document.documentElement).overflowY;
        // The page scrolls by the overflow of <html>, or by that of <body> where <html> has none.
        const isOfBody = ofHtml === 'visible';
        const isLocked = ['hidden', 'clip'].includes(isOfBody ? getComputedStyle(document.body).overflowY : ofHtml);
        return (isOfBody ? 0 : scrollerRoom(document.body)) +
            (!root || isLocked ? 0 : Math.max(0, root.scrollHeight - root.clientHeight - root.scrollTop));
    };
    /** How far the scrollers around an element can still bring it up. */
    const roomOf = (el) => {
        let room = 0;
        for (let node = el; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
            if (node !== el) room += scrollerRoom(node);
            if (isStuck(node)) return room;
        }
        return room + pageRoom();
    };
    const boxOf = (el) => {
        if (!isShown(el)) return { name: describe(el), top: 0, bottom: 0, room: 0, gone: true };
        const { top, bottom } = el.getBoundingClientRect();
        return { name: describe(el), top, bottom, room: roomOf(el) };
    };

    /** What is at the bottom now, while no keyboard is there. */
    const mark = () => {
        const height = layoutHeight();
        const isLow = (el) => {
            const { top, bottom } = el.getBoundingClientRect();
            return bottom > height / 2 && top < height;
        };
        const lowest = (found) => found.reduce((low, el) => !low ||
            el.getBoundingClientRect().bottom > low.getBoundingClientRect().bottom ? el : low, null);
        const stuck = [...document.body.querySelectorAll('*')].slice(0, MAX_ELEMENTS).filter((el) =>
            isStuck(el) && isShown(el) && isLow(el) && el.getBoundingClientRect().height <= height / 2);
        bars = stuck.filter((el) => !stuck.some((other) => other !== el && other.contains(el))).slice(0, 5);
        if (selector !== null) {
            buttons = [document.querySelector(selector)].filter(Boolean);
            return;
        }
        const low = lowest([...document.querySelectorAll(BUTTONS)].filter((el) =>
            !el.closest(NAVIGATION) && isShown(el) && isLow(el) && el.getBoundingClientRect().bottom <= height + 1 && roomOf(el) === 0));
        buttons = low ? [low] : [];
    };
    const submitOf = (field) => {
        const form = field.closest('form');
        const found = form && [...form.querySelectorAll('button, input[type="submit"]')].find((el) =>
            !['button', 'reset'].includes(el.getAttribute('type')) && isShown(el));
        return selector === null && found && !buttons.includes(found) ? [found] : [];
    };

    /** What stays lowest with everything scrolled up: the text or control that a short page end hides. */
    const endOfPage = () => {
        let lowest = null, left = MAX_ELEMENTS;
        const walk = (el, room, clip) => {
            left -= 1;
            if (left < 0) return;
            const style = getComputedStyle(el);
            if (style.display === 'none' || ['fixed', 'sticky'].includes(style.position)) return;
            const rect = el.getBoundingClientRect();
            const control = el.matches(BUTTONS) || el.matches(EDITABLE);
            const hasText = [...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim() !== '');
            const bottom = Math.min(rect.bottom, clip);
            if ((control || hasText) && isShown(el) && rect.top < clip &&
                (!lowest || bottom - room > lowest.bottom - lowest.room))
                lowest = { name: describe(el), top: Math.min(rect.top, bottom), bottom, room, control };
            if (control) return;
            const isPage = el === document.body;
            const cuts = !isPage && ['hidden', 'clip'].includes(style.overflowY);
            for (const child of el.children)
                walk(child, room + (isPage ? 0 : scrollerRoom(el)), cuts ? Math.min(clip, rect.bottom) : clip);
        };
        walk(document.body, pageRoom(), Infinity);
        return lowest;
    };

    const read = () => {
        const vv = window.visualViewport;
        const visualHeight = vv ? vv.height : innerHeight;
        const offsetTop = vv ? vv.offsetTop : 0;
        const active = document.activeElement;
        const isField = !!active && active !== document.body && takesKeyboard(active);
        const height = layoutHeight();
        tracker = tracker || { width: innerWidth, baseline: height };
        const measured = measureViewport(tracker, { innerWidth, innerHeight: height, visualHeight, offsetTop, editableFocused: isField });
        tracker = measured.tracker;
        const { keyboardOpen, keyboardHeight } = measured.state;
        const visibleBottom = visibleBottomInClient({ offsetTop, visualHeight,
            documentTop: document.documentElement.getBoundingClientRect().top, pageTop: vv ? vv.pageTop : window.scrollY });
        const visibleTop = visibleBottom - visualHeight;
        const elementAt = (x, y) => document.elementFromPoint(x, y);
        const field = isField && (target === null || target === active) ? active : null;
        return {
            hasTarget: target !== null, open: keyboardOpen, keyboardHeight, visibleTop, visibleBottom,
            focus: field && {
                ...boxOf(field),
                clearTop: unobstructedTop(field, { width: innerWidth, visibleTop }, elementAt, positionOf),
                clearBottom: unobstructedBottom(field, { width: innerWidth, visibleBottom }, elementAt, positionOf),
            },
            bars: bars.map(boxOf),
            buttons: [...buttons, ...(field ? submitOf(field) : [])].map(boxOf),
            end: endOfPage(),
        };
    };

    const answer = (work) => () => JSON.stringify(work());
    window.${AUDIT_GLOBAL} = {
        /** Looks for the fields again; \`css\` names the button. */
        begin: (css, scenario) => JSON.stringify((() => {
            selector = css;
            target = null;
            if (!document.body) return { state: document.readyState, fields: [] };
            if (css !== null) {
                try { document.querySelector(css); } catch { return { error: 'selector' }; }
            }
            fields = [...document.querySelectorAll(EDITABLE)].filter((el) => takesKeyboard(el) && isShown(el) &&
                (scenario === null || (scenario === 'numeric') === isNumeric(el)));
            mark();
            return { state: document.readyState, fields: fields.map(describe), ...(css !== null && buttons.length === 0 ? { error: 'button' } : {}) };
        })()),
        mark: answer(() => { mark(); return { ok: true }; }),
        focus: (index) => JSON.stringify((() => {
            target = fields[index] || null;
            if (!target || !target.isConnected) return { ok: false };
            // As low as a finger would find it: the worst place that is still on the screen.
            target.scrollIntoView({ block: 'nearest' });
            target.focus({ preventScroll: true });
            return { ok: true };
        })()),
        leave: answer(() => {
            if (target) target.blur();
            target = null;
            window.scrollTo(0, 0);
            return { ok: true };
        }),
        read: answer(read),
    };
    return 'ok';
})()`;

/**
 * Stands in for a keyboard and for a turn of the phone, before the page's own scripts look:
 * - over the page, the visual viewport loses the height and says so, while the layout stays;
 * - the size of the screen and its orientation stay the phone's. Playwright changes both with the size
 *   of the page, so a page made smaller by a keyboard would be told of a turn that nobody made.
 */
const simulatorScript = ({ screen: { width, height } }: Pick<DeviceProfile, 'screen'>): string => `
(() => {
    if (window !== window.top || window.${SIMULATOR_GLOBAL}) return;
    const vv = window.visualViewport;
    const turn = window.screen.orientation;
    let covered = 0, width = 0, turned = false, own = null;
    const define = (object, name, get) => {
        if (object && name in object) Object.defineProperty(object, name, { configurable: true, enumerable: true, get });
    };
    const inherited = (object, name) => {
        for (let proto = Object.getPrototypeOf(object); proto; proto = Object.getPrototypeOf(proto)) {
            const found = Object.getOwnPropertyDescriptor(proto, name);
            if (found && found.get) return () => found.get.call(object);
        }
        return () => innerHeight;
    };
    const send = (to, type) => {
        if (!to) return;
        own = new Event(type);
        to.dispatchEvent(own);
        own = null;
    };
    const quiet = (event) => { if (event !== own) event.stopImmediatePropagation(); };
    if (vv) {
        const real = inherited(vv, 'height');
        // A page wider than the screen is drawn smaller, and the keyboard covers more of its px.
        define(vv, 'height', () => real() - (covered && covered * vv.width / width));
    }
    define(window.screen, 'width', () => ${width});
    define(window.screen, 'height', () => ${height});
    // An iPhone has it, whatever this WebKit was built with.
    Object.defineProperty(window, 'orientation', { configurable: true, enumerable: true, get: () => turned ? 90 : 0 });
    define(turn, 'angle', () => turned ? 90 : 0);
    define(turn, 'type', () => turned ? 'landscape-primary' : 'portrait-primary');
    window.addEventListener('orientationchange', quiet, true);
    if (turn) turn.addEventListener('change', quiet, true);
    window.${SIMULATOR_GLOBAL} = {
        /** Kept: a wrapper that nothing refers to may be made anew, without what was defined on it. */
        kept: [vv, window.screen, turn],
        cover: (px, of) => { covered = px; width = of; if (vv) vv.dispatchEvent(new Event('resize')); return 'ok'; },
        turn: (to) => {
            if (turned === to) return 'ok';
            turned = to;
            send(turn, 'change');
            send(window, 'orientationchange');
            return 'ok';
        },
    };
})()`;

/** For every document of a page that is going to be audited here, before its own scripts. */
export const keyboardAuditScripts = (profile: Pick<DeviceProfile, 'screen'>): readonly string[] => [
    simulatorScript(profile),
    AUDIT_SCRIPT,
];

const call = (global: string, method: string, ...args: readonly unknown[]): string =>
    `window.${global}.${method}(${args.map((arg) => JSON.stringify(arg)).join(', ')})`;

/** Expressions for the inspector of whatever shows the page. */
export const AUDIT_CALLS = {
    begin: (button: string | null, scenario: string | null) =>
        call(AUDIT_GLOBAL, 'begin', button, scenario),
    mark: call(AUDIT_GLOBAL, 'mark'),
    focus: (index: number) => call(AUDIT_GLOBAL, 'focus', index),
    leave: call(AUDIT_GLOBAL, 'leave'),
    read: call(AUDIT_GLOBAL, 'read'),
    /** `px` of a screen that is `width` wide. */
    cover: (px: number, width: number) => call(SIMULATOR_GLOBAL, 'cover', px, width),
    turn: (landscape: boolean) => call(SIMULATOR_GLOBAL, 'turn', landscape),
} as const;

/** A page names its elements itself, and the name goes to a terminal. */
const cleanName: Decoder<string> = (input) => {
    const text = str(input);

    return text === undefined
        ? undefined
        : [...text]
              .filter((char) => char >= ' ' && (char < '\u007f' || char > '\u009f'))
              .slice(0, 80)
              .join('');
};

const decodeBox: Decoder<Box> = (input) => {
    const box = rec(input);
    const name = cleanName(box?.name);
    const top = num(box?.top);
    const bottom = num(box?.bottom);
    const room = num(box?.room);

    if (name === undefined || top === undefined || bottom === undefined || room === undefined) {
        return undefined;
    }

    return { name, top, bottom, room, ...(bool(box?.gone) ? { gone: true } : {}) };
};

const decodeFocus: Decoder<NonNullable<KeyboardReading['focus']>> = (input) => {
    const box = decodeBox(input);
    const clearTop = num(rec(input)?.clearTop);
    const clearBottom = num(rec(input)?.clearBottom);

    if (!box || clearTop === undefined || clearBottom === undefined) return undefined;

    return { ...box, clearTop, clearBottom };
};

export interface PageReading extends KeyboardReading {
    /** `focus()` was called in this document: a page that was loaded again knows nothing of it. */
    readonly hasTarget: boolean;
    /** The keyboard is open, as the sizes of the page tell. */
    readonly open: boolean;
    readonly keyboardHeight: number;
}

export const decodePageReading = (raw: unknown): PageReading | undefined => {
    const found = rec(parseJson(str(raw) ?? ''));
    const hasTarget = bool(found?.hasTarget);
    const open = bool(found?.open);
    const keyboardHeight = num(found?.keyboardHeight);
    const visibleTop = num(found?.visibleTop);
    const visibleBottom = num(found?.visibleBottom);
    const bars = list(decodeBox)(found?.bars);
    const buttons = list(decodeBox)(found?.buttons);
    const focus = found?.focus === null ? null : decodeFocus(found?.focus);
    const end = found?.end === null ? null : decodeBox(found?.end);

    if (
        hasTarget === undefined ||
        open === undefined ||
        keyboardHeight === undefined ||
        visibleTop === undefined ||
        visibleBottom === undefined ||
        bars === undefined ||
        buttons === undefined ||
        focus === undefined ||
        end === undefined
    ) {
        return undefined;
    }

    return {
        hasTarget,
        open,
        keyboardHeight,
        visibleTop,
        visibleBottom,
        focus,
        bars,
        buttons,
        end: end && { ...end, control: bool(rec(found?.end)?.control) ?? false },
    };
};

export interface FoundFields {
    /** The document has loaded. */
    readonly loaded: boolean;
    readonly fields: readonly string[];
    /** `selector`: no CSS; `button`: nothing on the page has it. */
    readonly error?: 'selector' | 'button';
}

export const decodeFoundFields = (raw: unknown): FoundFields | undefined => {
    const found = rec(parseJson(str(raw) ?? ''));

    if (!found) return undefined;

    const error = found.error === 'selector' || found.error === 'button' ? found.error : undefined;

    return {
        loaded: found.state === 'complete',
        fields: list(cleanName)(found.fields) ?? [],
        ...(error ? { error } : {}),
    };
};

/** Whether the page did what it was asked. */
export const decodeDone = (raw: unknown): boolean =>
    bool(rec(parseJson(str(raw) ?? ''))?.ok) ?? false;
