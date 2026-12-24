// The keyboard audit on whole pages (test/helpers/keyboard-pages.ts). It runs on a stand-in for
// Playwright, whose layout knows boxes of a given height and nothing else; with
// WEBVIEW_LENS_REAL_WEBKIT=1 the same pages and the same expectations run on the real WebKit.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import type { CheckName, CheckStatus } from '../src/core/keyboard-audit.ts';
import { findProfile } from '../src/core/device-profile.ts';
import {
    type LabPage,
    startWebKitLab,
    type WebKitLab,
} from '../src/node/drivers/playwright/lab.ts';
import { loadPlaywright, type Playwright } from '../src/node/drivers/playwright/load.ts';
import { auditKeyboard, type AuditKeyboardOptions } from '../src/node/keyboard-audit.ts';
import { keyboardAuditScripts } from '../src/node/keyboard-audit-page.ts';
import { parseJson } from '../src/shared/decode.ts';
import { createFakePlaywright } from './helpers/fake-playwright.ts';
import { startKeyboardPages } from './helpers/keyboard-pages.ts';

const PROFILE = findProfile('iphone-16-pro@1');

type SyntheticMode = AuditKeyboardOptions['mode'];
type Options = Partial<Omit<AuditKeyboardOptions, 'page' | 'profile'>>;

const itAudits = (name: string, load: () => Playwright, skip: false | string): void => {
    // Each test mostly waits for its page to settle, in a context of its own.
    describe(`Keyboard audit: ${name}`, { skip, concurrency: 6 }, () => {
        let pages: Awaited<ReturnType<typeof startKeyboardPages>>;
        let lab: WebKitLab;

        before(async () => {
            pages = await startKeyboardPages();
            lab = await startWebKitLab({ playwright: load(), headless: true });
        });
        after(async () => {
            await lab.close();
            pages.close();
        });

        const onPage = async <T>(at: string, use: (page: LabPage) => Promise<T>): Promise<T> => {
            const page = await lab.openPage({
                url: `${pages.origin}${at}`,
                profile: PROFILE,
                initScripts: keyboardAuditScripts(PROFILE),
            });

            try {
                return await use(page);
            } finally {
                await page.close();
            }
        };
        const audit = (at: string, options: Options = {}) =>
            onPage(at, (page) =>
                auditKeyboard({
                    page,
                    profile: PROFILE,
                    mode: 'overlay',
                    settleMs: 200,
                    ...options,
                }),
            );
        /** The status of each check of each field: `{ 'input#email': { focus: 'pass', … } }`. */
        const statuses = async (at: string, options: Options = {}) => {
            const { fields } = await audit(at, options);

            return Object.fromEntries(
                fields.map(({ field, checks }) => [
                    field,
                    Object.fromEntries(checks.map((check) => [check.name, check.status])),
                ]),
            ) as Record<string, Record<CheckName, CheckStatus>>;
        };

        it('a page that knows nothing of a keyboard: the button and the last field stay under it', async () => {
            assert.deepEqual(await statuses('/plain'), {
                'input#email': {
                    focus: 'pass',
                    sticky: 'warn',
                    button: 'fail',
                    scroll: 'fail',
                    orientation: 'pass',
                },
                'input#comment': {
                    focus: 'fail',
                    sticky: 'n/a',
                    button: 'fail',
                    scroll: 'fail',
                    orientation: 'fail',
                },
            });
        });

        it('a page that follows the recipe of webview-lens/viewport passes', async () => {
            const passed = {
                focus: 'pass',
                sticky: 'pass',
                button: 'pass',
                scroll: 'pass',
                orientation: 'pass',
            };

            assert.deepEqual(await statuses('/recipe', { settleMs: 700 }), {
                'input#email': passed,
                'input#comment': passed,
            });
        });

        it('a bar with room for the home indicator leaves too little of a turned phone', async () => {
            const { 'input#comment': comment } = await statuses('/safe-area', {
                settleMs: 700,
            });

            assert.equal(comment?.focus, 'pass');
            assert.equal(comment?.sticky, 'pass');
            assert.equal(comment?.button, 'pass');
            assert.equal(comment?.orientation, 'fail');
        });

        it('a screen that does not scroll hides its lower half, whichever way the keyboard comes', async () => {
            for (const mode of ['overlay', 'resize'] satisfies SyntheticMode[]) {
                const { 'input#name': name, 'input#city': city } = await statuses('/one-screen', {
                    mode,
                });

                assert.equal(name?.focus, 'pass', mode);
                assert.equal(city?.focus, 'fail', mode);
                assert.equal(city?.button, 'fail', mode);
            }
        });

        it('resize: the bar at the bottom rides up with the page, the field needs a scroll', async () => {
            const { 'input#comment': comment } = await statuses('/plain', { mode: 'resize' });

            assert.equal(comment?.button, 'pass');
            assert.equal(comment?.focus, 'warn');
        });

        it('a field under the header of the page', async () => {
            const { 'input#search': search } = await statuses('/header');

            assert.equal(search?.focus, 'pass');
            assert.equal(search?.sticky, 'warn');
        });

        it('a bar that the page takes away, and a focus that it drops', async () => {
            const { 'input#email': hides } = await statuses('/hides');
            const { 'input#email': blurs } = await statuses('/blurs');

            assert.equal(hides?.button, 'warn');
            assert.equal(blurs?.focus, 'fail');
        });

        it('a page that draws its fields anew loses the focus, and the next field is still found', async () => {
            const redraws = await statuses('/redraws');

            assert.deepEqual(
                Object.entries(redraws).map(([field, { focus }]) => [field, focus]),
                [
                    ['input#one', 'fail'],
                    ['input#two', 'fail'],
                ],
            );
        });

        it('a page that loads again in the middle is checked from the start, not found wanting', async () => {
            const { 'input#one': one } = await statuses('/reloads', { settleMs: 700 });

            assert.equal(pages.loads.get('/reloads'), 2);
            assert.equal(one?.focus, 'pass');
            assert.equal(one?.orientation, 'pass');
        });

        it('takes the fields that open a keyboard, and only those of the scenario', async () => {
            assert.deepEqual(Object.keys(await statuses('/numbers')), [
                'input#name',
                'input#amount',
                'input#phone',
            ]);
            assert.deepEqual(Object.keys(await statuses('/numbers', { scenario: 'numeric' })), [
                'input#amount',
                'input#phone',
            ]);
            assert.deepEqual(Object.keys(await statuses('/numbers', { scenario: 'text' })), [
                'input#name',
            ]);
        });

        it('waits for a page that draws itself; one without a field is an error, not a pass', async () => {
            assert.deepEqual(Object.keys(await statuses('/late')), ['input#late']);
            await assert.rejects(
                audit('/no-fields', { appearMs: 300 }),
                /no field that opens a keyboard/,
            );
            await assert.rejects(
                audit('/numbers', { scenario: 'numeric', button: '#nowhere', appearMs: 300 }),
                /--button "#nowhere": nothing on the page/,
            );
            await assert.rejects(audit('/numbers', { button: '##' }), /--button "##" is no CSS/);
        });

        it('the button can be named, and the keyboard can be of another height', async () => {
            const { fields } = await audit('/plain', { button: '#email', height: 200 });
            const button = fields[0]?.checks.find((check) => check.name === 'button');

            assert.equal(button?.status, 'pass');
            assert.match(button?.detail ?? '', /input#email/);
            assert.equal((await audit('/numbers', { height: 200 })).keyboard.portrait, 200);
        });

        it('the page sees a keyboard, not another screen, and a turn only when the phone is turned', async () => {
            const seenBy = (mode: SyntheticMode) =>
                onPage('/watches', async (page) => {
                    await auditKeyboard({ page, profile: PROFILE, mode, settleMs: 200 });

                    const seen = parseJson(String(await page.evaluate('JSON.stringify(seen)')));

                    assert.ok(Array.isArray(seen));

                    return seen.map(String);
                });
            const overlay = await seenBy('overlay');
            const resize = await seenBy('resize');

            // type, inner width and height, visual height, screen width and height, orientation
            assert.ok(overlay.includes('visual 402 681 278 402 874 0'), overlay.join('\n'));
            assert.ok(overlay.includes('visual 756 352 129 402 874 90'), overlay.join('\n'));
            assert.ok(resize.includes('resize 402 278 278 402 874 0'), resize.join('\n'));
            for (const seen of [overlay, resize]) {
                const turns = seen.filter((line) => line.startsWith('turned'));

                assert.deepEqual(
                    turns.map((line) => line.split(' ').at(-1)),
                    ['90', '0'],
                    seen.join('\n'),
                );
                assert.ok(seen.every((line) => line.includes(' 402 874 ')));
            }
        });
    });
};

const shared = createFakePlaywright();

process.on('exit', shared.remove);
itAudits('a stand-in', () => loadPlaywright({ from: [shared.project] }), false);
itAudits(
    'the real one',
    () => loadPlaywright(),
    process.env.WEBVIEW_LENS_REAL_WEBKIT === '1' ? false : 'WEBVIEW_LENS_REAL_WEBKIT=1 is not set',
);
