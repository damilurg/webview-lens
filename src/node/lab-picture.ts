// A picture of a page in the WebKit lab, for a report or a comparison. A picture cannot be redacted
// afterwards, so it goes through the same cover as `screenshot` of `webview-lens mcp`: what was typed
// is shown as dots and frames are left blank. Names, balances and codes on the page are in it.

import { str, parseJson } from '../shared/decode.ts';
import { withTimeout } from '../shared/utils.ts';
import type { LabPage } from './drivers/playwright/lab.ts';
import { coverScript, decodeCover, UNCOVER_SCRIPT } from './screenshot.ts';

const ANSWER_MS = 10_000;

export interface LabPictureOptions {
    page: Pick<LabPage, 'evaluate' | 'picture'>;
    /** CSS of the part to take. Default: what is in the window. */
    element?: string;
}

/**
 * `undefined`: the page changed meanwhile and the picture could show what was typed, so there is none.
 * The page has its own styles back afterwards, whatever became of the picture.
 */
export const takeLabPicture = async ({
    page,
    element,
}: LabPictureOptions): Promise<Buffer | undefined> => {
    const covered = await withTimeout(page.evaluate(coverScript()), ANSWER_MS);

    if (covered.timedOut || !decodeCover(parseJson(str(covered.value) ?? ''))?.visible) {
        return undefined;
    }

    const uncover = async (): Promise<boolean> =>
        page.evaluate(UNCOVER_SCRIPT).then(
            (held) => held === true,
            // A page that is gone has nothing to uncover; its picture is not used either.
            () => false,
        );
    const taking = page.picture(element === undefined ? {} : { element });
    const held = await taking.then(uncover, uncover);
    const picture = await taking;

    return held ? picture : undefined;
};
