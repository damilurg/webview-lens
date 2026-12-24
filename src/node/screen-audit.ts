// `audit screen`: whether a page still looks as it did. It takes pictures of a page of the WebKit lab
// until one is like the kept picture, or until the page has stopped changing and is not like it.

import {
    comparePictures,
    drawDifference,
    type Picture,
    type PictureDifference,
} from '../core/picture.ts';
import { str } from '../shared/decode.ts';
import { sleep } from '../shared/utils.ts';
import type { LabPage } from './drivers/playwright/lab.ts';
import { takeLabPicture } from './lab-picture.ts';
import { decodePng, encodePng } from './png.ts';

const TIMES = {
    everyMs: 250,
    /** Until the page has loaded and shows the element. */
    appearMs: 30_000,
    /** For requests that the page makes after that. */
    quietMs: 5000,
    /** A page that looks different gets this long to look right after all. */
    settleMs: 2000,
    /** From the first picture on. */
    giveUpMs: 20_000,
} as const;

export interface AuditScreenOptions {
    page: Pick<LabPage, 'evaluate' | 'picture' | 'quiet' | 'status' | 'closed'>;
    /** CSS of the part to look at. Default: what is in the window. */
    element?: string;
    /** The kept picture. Without one the page is only pictured. */
    expected?: Picture;
    /** The part of the pixels that may differ, from 0 to 1. Default: none. */
    allowedShare?: number;
    times?: Partial<Record<keyof typeof TIMES, number>>;
    signal?: AbortSignal;
}

export interface ScreenAudit {
    /** `new`: there was nothing to compare with. */
    readonly status: 'same' | 'changed' | 'new';
    /** The page now, a PNG. */
    readonly picture: Buffer;
    readonly size: { readonly width: number; readonly height: number };
    readonly expectedSize?: { readonly width: number; readonly height: number };
    readonly difference?: PictureDifference;
    /** The page now with what differs in red, a PNG. Not there when the sizes differ. */
    readonly drawn?: Buffer;
}

const sizeOf = ({ width, height }: Picture) => ({ width, height });

/** `loaded`, `loading`, `none`: nothing has the selector, `selector`: it is no CSS. */
const stateScript = (element: string | undefined): string => `(() => {
    if (document.readyState !== 'complete') return 'loading';
    const css = ${JSON.stringify(element ?? null)};
    if (css === null) return 'loaded';
    try { return document.querySelector(css) ? 'loaded' : 'none'; } catch { return 'selector'; }
})()`;

/**
 * Compares the page with the picture that was kept. Rejects when nothing could be compared: the page
 * did not load, has no such element or never stops changing. That is never a pass.
 */
export const auditScreen = async ({
    page,
    element,
    expected,
    allowedShare = 0,
    times = {},
    signal,
}: AuditScreenOptions): Promise<ScreenAudit> => {
    const { everyMs, appearMs, quietMs, settleMs, giveUpMs } = { ...TIMES, ...times };
    let isGone = false;

    void page.closed.then(() => {
        isGone = true;
    });
    const checkIsThere = (): void => {
        signal?.throwIfAborted();
        if (isGone) throw new Error('The page closed: nothing was compared');
    };

    if (page.status !== undefined && page.status >= 400) {
        throw new Error(`The server answered ${page.status}: nothing was compared`);
    }

    const appearUntil = Date.now() + appearMs;

    for (;;) {
        // It rejects while the page is loaded again; the time runs on.
        const state = str(await page.evaluate(stateScript(element)).catch(() => 'loading'));

        checkIsThere();
        if (state === 'selector') throw new Error(`--element "${element}" is no CSS selector`);
        if (state === 'loaded') break;
        if (Date.now() >= appearUntil) {
            throw new Error(
                state === 'none'
                    ? `--element "${element}": nothing on the page has it, and nothing was compared`
                    : `The page did not load in ${appearMs / 1000} s: nothing was compared`,
            );
        }
        await sleep(everyMs);
    }
    await page.quiet(quietMs);

    const start = Date.now();
    let before: Buffer | undefined;

    for (;;) {
        let problem: unknown;

        checkIsThere();

        // A page that is loaded again in the middle rejects as well: the reason counts if it stays.
        const picture = await takeLabPicture({
            page,
            ...(element === undefined ? {} : { element }),
        }).catch((error: unknown) => {
            problem = error;

            return undefined;
        });
        const now = picture && decodePng(picture);
        const difference = expected && now && comparePictures(expected, now);
        const passed = Date.now() - start;

        if (picture && now) {
            const taken = { picture, size: sizeOf(now) };
            const isStill = before?.equals(picture) ?? false;

            if (!expected && isStill && passed >= settleMs / 2) return { status: 'new', ...taken };
            if (expected && difference) {
                const compared = { ...taken, expectedSize: sizeOf(expected), difference };

                if (difference.share <= allowedShare) return { status: 'same', ...compared };
                if (isStill && passed >= settleMs) {
                    const drawn = drawDifference(expected, now);

                    return {
                        status: 'changed',
                        ...compared,
                        ...(drawn ? { drawn: encodePng(drawn) } : {}),
                    };
                }
            }
        }
        if (passed >= giveUpMs) {
            checkIsThere();
            if (problem) throw problem;
            throw new Error(
                'The page never stops changing: nothing was compared. Take a part of it that stays the same with --element <css>',
            );
        }
        before = picture;
        await sleep(everyMs);
    }
};
