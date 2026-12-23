// `screenshot` of `webview-lens mcp`: the picture of the page, by platform, and the cover put on the
// page for the moment it is drawn. A picture cannot be redacted afterwards, so what the user typed is
// turned into dots on the page itself, and embedded frames (payment forms, whose fields a script of
// this page cannot reach) are made invisible. Everything else on the page is in the picture.

import { bool, type Decoder, num, rec, str } from '../shared/decode.ts';
import type { Cdp } from './cdp.ts';

/** An image as MCP and data URLs carry it: `data` is base64. */
export interface PageImage {
    mimeType: string;
    data: string;
}

/** The visible part of the page, in CSS pixels. */
export interface ScreenArea {
    width: number;
    height: number;
}

/** What the built-in sessions can do beyond `InspectorSession`; not part of the public API. */
export interface ScreenCapture {
    captureScreen(area: ScreenArea): Promise<PageImage>;
}

export const canCaptureScreen = (session: object): session is ScreenCapture =>
    'captureScreen' in session && typeof session.captureScreen === 'function';

const NO_PICTURE = 'The WebView gave no picture of the page.';

/** Chromium: the page as it is on the screen, in device pixels. */
export const captureCdpScreen = async (cdp: Cdp): Promise<PageImage> => {
    const answer = rec(await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }));
    const data = str(answer?.data);

    if (!data) throw new Error(NO_PICTURE);

    return { mimeType: 'image/jpeg', data };
};

/** WebKit has no `Page.captureScreenshot`; it draws a rectangle of the page into a data URL. */
export const captureWipScreen = async (
    wip: Cdp,
    { width, height }: ScreenArea,
): Promise<PageImage> => {
    const answer = rec(
        await wip.send('Page.snapshotRect', {
            x: 0,
            y: 0,
            width,
            height,
            coordinateSystem: 'Viewport',
        }),
    );
    const [head = '', data] = str(answer?.dataURL)?.split(';base64,') ?? [];

    if (!data || !head.startsWith('data:image/')) throw new Error(NO_PICTURE);

    return { mimeType: head.slice('data:'.length), data };
};

export interface PageCover extends ScreenArea {
    url: string;
    /** `false` for a WebView behind another screen of the app: nothing was covered. */
    visible: boolean;
    /** Fields whose text is shown as dots. */
    fields: number;
    /** Embedded frames made invisible. */
    frames: number;
}

/** The page takes the cover off by itself after this, should the connection be lost. */
export const COVER_LIFETIME_MS = 20_000;

/** Input types that show a label, a position or nothing; every other one shows what was entered. */
const OPEN_INPUT_TYPES = [
    'button',
    'submit',
    'reset',
    'image',
    'checkbox',
    'radio',
    'range',
    'color',
    'hidden',
];

const COVER = `window[Symbol.for('webview-lens.cover')]`;

/**
 * The page side: a promise of JSON, settled once the covered page has been drawn. Styles are set
 * through the CSSOM, which a Content-Security-Policy does not restrict, and one by one, so that
 * whatever the page sets meanwhile stays.
 */
export const coverScript = (): string => `(async () => {
    if (${COVER}) ${COVER}.end();
    const visible = document.visibilityState !== 'hidden';
    const answer = (fields, frames) => JSON.stringify({
        url: location.href, visible, width: innerWidth, height: innerHeight, fields, frames,
    });
    if (!visible) return answer(0, 0);
    const OPEN = ${JSON.stringify(OPEN_INPUT_TYPES)};
    const DOTS = [['-webkit-text-security', 'disc']];
    const GONE = [['transition-property', 'none'], ['opacity', '0']];
    const coverOf = (el) => {
        const tag = el.localName;
        if (tag === 'iframe' || tag === 'frame') return GONE;
        if (tag === 'input') return el.value && !OPEN.includes(el.type) ? DOTS : null;
        if (tag === 'textarea') return el.value ? DOTS : null;
        const editable = el.getAttribute('contenteditable');
        return editable !== null && editable !== 'false' && el.textContent ? DOTS : null;
    };
    const find = (root) => Array.from(root.querySelectorAll('*')).flatMap((el) => {
        const cover = coverOf(el);
        return [...(cover ? [{ el, cover }] : []), ...(el.shadowRoot ? find(el.shadowRoot) : [])];
    });
    const undo = [];
    const covered = find(document);
    for (const { el, cover } of covered) {
        for (const [name, value] of cover) {
            const before = [el.style.getPropertyValue(name), el.style.getPropertyPriority(name)];
            undo.push(() => el.style.setProperty(name, before[0], before[1]));
            el.style.setProperty(name, value, 'important');
        }
    }
    const end = () => {
        const isClean = find(document).every(({ el, cover }) =>
            cover.every(([name, value]) => el.style.getPropertyValue(name) === value));
        clearTimeout(timer);
        for (const step of undo.reverse()) step();
        delete ${COVER};
        return isClean;
    };
    const timer = setTimeout(end, ${COVER_LIFETIME_MS});
    ${COVER} = { end };
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const frames = covered.filter(({ cover }) => cover === GONE).length;
    return answer(covered.length - frames, frames);
})()`;

/**
 * Takes the cover off. `true` when it held until now: everything to cover was covered, in the same
 * document. Otherwise a picture taken meanwhile may show what was typed.
 */
export const UNCOVER_SCRIPT = `(() => ${COVER} ? ${COVER}.end() : false)()`;

/** What `coverScript` answers, parsed; `undefined` for anything else. */
export const decodeCover: Decoder<PageCover> = (input) => {
    const answer = rec(input);
    const url = str(answer?.url);
    const visible = bool(answer?.visible);
    const width = num(answer?.width);
    const height = num(answer?.height);
    const fields = num(answer?.fields);
    const frames = num(answer?.frames);

    if (url === undefined || visible === undefined) return undefined;
    if (width === undefined || height === undefined) return undefined;
    if (fields === undefined || frames === undefined) return undefined;

    return { url, visible, width, height, fields, frames };
};
