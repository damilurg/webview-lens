// Pictures of whole pages and what is told from them (test/helpers/lab-pages.ts). It runs on a stand-in
// for Playwright, which draws boxes of one color; with WEBVIEW_LENS_REAL_WEBKIT=1 the same pages and the
// same expectations run on the real WebKit.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { findProfile } from '../src/core/device-profile.ts';
import type { Picture } from '../src/core/picture.ts';
import {
    type LabPage,
    startWebKitLab,
    type WebKitLab,
} from '../src/node/drivers/playwright/lab.ts';
import { loadPlaywright, type Playwright } from '../src/node/drivers/playwright/load.ts';
import { auditKeyboard } from '../src/node/keyboard-audit.ts';
import { keyboardAuditScripts } from '../src/node/keyboard-audit-page.ts';
import { takeLabPicture } from '../src/node/lab-picture.ts';
import { decodePng } from '../src/node/png.ts';
import { auditScreen, type AuditScreenOptions } from '../src/node/screen-audit.ts';
import { createFakePlaywright } from './helpers/fake-playwright.ts';
import { startKeyboardPages } from './helpers/keyboard-pages.ts';
import { startLabPages } from './helpers/lab-pages.ts';

const PROFILE = findProfile('iphone-16-pro@1');
const { width, height } = PROFILE.viewport.portrait;

/** The red part of a pixel in the middle of a row: the pages are grey. */
const greyAt = ({ pixels, width: wide }: Picture, y: number): number =>
    pixels[(y * wide + Math.floor(wide / 2)) * 4] ?? -1;
const isAbout = (actual: number, expected: number) =>
    assert.ok(Math.abs(actual - expected) <= 2, `${actual} is not about ${expected}`);

const itPictures = (name: string, load: () => Playwright, skip: false | string): void => {
    describe(`Pictures of a page: ${name}`, { skip, concurrency: 4 }, () => {
        let pages: Awaited<ReturnType<typeof startLabPages>>;
        let lab: WebKitLab;

        before(async () => {
            pages = await startLabPages();
            lab = await startWebKitLab({ playwright: load(), headless: true });
        });
        after(async () => {
            await lab.close();
            pages.close();
        });

        const onPage = async <T>(at: string, use: (page: LabPage) => Promise<T>): Promise<T> => {
            const page = await lab.openPage({ url: `${pages.origin}${at}`, profile: PROFILE });

            try {
                return await use(page);
            } finally {
                await page.close();
            }
        };
        const audit = (at: string, options: Partial<Omit<AuditScreenOptions, 'page'>> = {}) =>
            onPage(at, (page) => auditScreen({ page, ...options }));
        const kept = async (at: string, element?: string) =>
            decodePng((await audit(at, element ? { element } : {})).picture);

        it('a pixel for each CSS px, of what is in the window or of one element', async () => {
            const whole = await kept('/cart');
            const total = await kept('/cart', '#total');

            assert.deepEqual([whole.width, whole.height], [width, height]);
            isAbout(greyAt(whole, 50), 0x33);
            isAbout(greyAt(whole, 125), 0x88);
            isAbout(greyAt(whole, height - 1), 0xee);
            assert.deepEqual([total.width, total.height], [width, 50]);
            isAbout(greyAt(total, 25), 0x88);
        });

        it('the same page is the same picture; a changed box is found, with its place', async () => {
            const expected = await kept('/cart');
            const same = await audit('/cart', { expected });
            const changed = await audit('/cart-broken', { expected });

            assert.equal(same.status, 'same');
            assert.equal(same.difference?.pixels, 0);
            assert.equal(changed.status, 'changed');
            assert.deepEqual(changed.difference?.area, { x: 0, y: 100, width, height: 50 });
            assert.ok(changed.drawn);

            const drawn = decodePng(changed.drawn);

            assert.deepEqual(
                [...drawn.pixels.slice(120 * width * 4, 120 * width * 4 + 4)],
                [255, 0, 0, 255],
            );
            isAbout(drawn.pixels[1] ?? 0, 202);
        });

        it('a part that did not change passes on a page that did; a share may be allowed', async () => {
            const part = await kept('/cart', '#header');
            const whole = await kept('/cart');

            assert.equal(
                (await audit('/cart-broken', { element: '#header', expected: part })).status,
                'same',
            );
            assert.equal(
                (await audit('/cart-broken', { expected: whole, allowedShare: 0.08 })).status,
                'same',
            );
            assert.equal(
                (await audit('/cart-broken', { expected: whole, allowedShare: 0.07 })).status,
                'changed',
            );
        });

        it('waits for a page that is still drawing itself', async () => {
            assert.equal((await audit('/late', { expected: await kept('/cart') })).status, 'same');
        });

        it('another size is a change without a drawing', async () => {
            const changed = await audit('/cart', {
                expected: await kept('/cart', '#header'),
                times: { settleMs: 300 },
            });

            assert.equal(changed.status, 'changed');
            assert.deepEqual(changed.expectedSize, { width, height: 100 });
            assert.equal(changed.drawn, undefined);
        });

        it('what was typed is not in it, and the page has its own look back afterwards', async () => {
            const [one, two] = await Promise.all([kept('/typed-one'), kept('/typed-two')]);

            assert.deepEqual(one.pixels, two.pixels);
            await onPage('/typed-one', async (page) => {
                assert.equal((await auditScreen({ page })).status, 'new');
                assert.equal(
                    await page.evaluate(
                        "document.querySelector('#card').style.getPropertyValue('-webkit-text-security')",
                    ),
                    '',
                );
            });
        });

        it('no picture when a field was filled while it was taken', async () => {
            await onPage('/cart', async (page) => {
                const picture = await takeLabPicture({
                    page: {
                        evaluate: page.evaluate,
                        picture: async (options) => {
                            await page.evaluate(
                                `document.querySelector('#total').innerHTML = '<input value="x">'; 1`,
                            );

                            return page.picture(options);
                        },
                    },
                });

                assert.equal(picture, undefined);
            });
        });

        it('nothing to compare is an error, never a pass', async () => {
            const quick = { appearMs: 300, quietMs: 300, giveUpMs: 1500 };

            await assert.rejects(
                audit('/restless', { times: quick }),
                /never stops changing: nothing was compared.*--element/,
            );
            await assert.rejects(audit('/cart', { element: '##' }), /--element "##" is no CSS/);
            await assert.rejects(
                audit('/cart', { element: '#nowhere', times: quick }),
                /--element "#nowhere": nothing on the page has it/,
            );
            await assert.rejects(audit('/not-there'), /server answered 500: nothing was compared/);
            await onPage('/cart', async (page) => {
                await page.close();
                await assert.rejects(auditScreen({ page }), /page closed: nothing was compared/);
            });
        });

        it('a failed keyboard check comes with pictures, greyed out where the keyboard is', async () => {
            const keyboard = await startKeyboardPages();
            const auditAt = async (at: string, mode: 'overlay' | 'resize', pictures: boolean) => {
                const page = await lab.openPage({
                    url: `${keyboard.origin}${at}`,
                    profile: PROFILE,
                    initScripts: keyboardAuditScripts(PROFILE),
                });

                try {
                    return await auditKeyboard({
                        page,
                        profile: PROFILE,
                        mode,
                        settleMs: 200,
                        pictures,
                    });
                } finally {
                    await page.close();
                }
            };

            try {
                const overlay = await auditAt('/plain', 'overlay', true);

                // The first field passes when the phone is turned, the second one fails there too.
                assert.deepEqual(
                    overlay.pictures.map(({ index, orientation }) => [index, orientation]),
                    [
                        [0, 'portrait'],
                        [1, 'portrait'],
                        [1, 'landscape'],
                    ],
                );

                const [upright, , turned] = overlay.pictures.map(({ png }) => decodePng(png));

                assert.ok(upright && turned);
                assert.deepEqual([upright.width, upright.height], [width, height]);
                assert.deepEqual([turned.width, turned.height], [756, 352]);
                // 681 px without the 403 of the keyboard; a white page above, its line, shade below.
                isAbout(greyAt(upright, 277), 255);
                assert.equal(greyAt(upright, 278), 0);
                isAbout(greyAt(upright, 300), 168);

                const [resized] = (await auditAt('/one-screen', 'resize', true)).pictures;

                assert.ok(resized);
                assert.equal(decodePng(resized.png).height, 278);
                assert.deepEqual((await auditAt('/plain', 'overlay', false)).pictures, []);
            } finally {
                keyboard.close();
            }
        });
    });
};

const shared = createFakePlaywright();

process.on('exit', shared.remove);
itPictures('a stand-in', () => loadPlaywright({ from: [shared.project] }), false);
itPictures(
    'the real one',
    () => loadPlaywright(),
    process.env.WEBVIEW_LENS_REAL_WEBKIT === '1' ? false : 'WEBVIEW_LENS_REAL_WEBKIT=1 is not set',
);
