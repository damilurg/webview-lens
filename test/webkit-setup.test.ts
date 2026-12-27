// What is done to a page before an audit looks at it, and its Web Vitals: a form, a slow network, a
// lost one. It runs on a stand-in for Playwright; with WEBVIEW_LENS_REAL_WEBKIT=1 the same pages and the
// same expectations run on the real WebKit.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { findProfile } from '../src/core/device-profile.ts';
import { auditBudget, type AuditBudgetOptions } from '../src/node/budget-audit.ts';
import {
    type LabPage,
    type LabPageOptions,
    startWebKitLab,
    type WebKitLab,
} from '../src/node/drivers/playwright/lab.ts';
import { loadPlaywright, type Playwright } from '../src/node/drivers/playwright/load.ts';
import { isPrepared, type LabSetup, prepareLabPage } from '../src/node/lab-setup.ts';
import { parseBudgetSpec } from '../src/node/mark-budgets.ts';
import { COLLECTOR, collectorFor, parseBudgets } from '../src/node/vitals-lab.ts';
import { sleep } from '../src/shared/utils.ts';
import { createFakePlaywright, type FakePlaywrightOptions } from './helpers/fake-playwright.ts';
import { HEAVY_BYTES, startSetupPages } from './helpers/setup-pages.ts';

const PROFILE = findProfile('iphone-16-pro@1');
const STAND = 'https://stand.example.test';
const NOTHING: LabSetup = { fills: [], offline: false };

const itPrepares = (name: string, load: () => Playwright, skip: false | string): void => {
    describe(`A page before an audit: ${name}`, { skip, concurrency: 4 }, () => {
        let pages: Awaited<ReturnType<typeof startSetupPages>>;
        let lab: WebKitLab;

        before(async () => {
            pages = await startSetupPages();
            lab = await startWebKitLab({ playwright: load(), headless: true });
        });
        after(async () => {
            await lab.close();
            pages.close();
        });

        const open = (at: string, options: Partial<LabPageOptions> = {}): Promise<LabPage> =>
            lab.openPage({ url: `${pages.origin}${at}`, profile: PROFILE, ...options });
        /** At the origin of a stand, answered by the local server. */
        const atStand = (at: string): Partial<LabPageOptions> => ({
            url: STAND + at,
            origin: {
                remote: STAND,
                local: pages.origin,
                logger: { request: () => undefined, error: () => undefined },
            },
        });
        const prepared = async (
            at: string,
            setup: Partial<LabSetup>,
            options: Partial<LabPageOptions> = {},
        ) => {
            const page = await open(at, options);

            await prepareLabPage({ page, setup: { ...NOTHING, ...setup } });

            return page;
        };
        const textOf = (page: LabPage, css: string) =>
            page.evaluate(`document.querySelector('${css}').textContent`);
        /** The text once it is there. */
        const shown = async (page: LabPage, css: string) => {
            for (let i = 0; i < 100; i += 1) {
                const text = await textOf(page, css);

                if (text) return text;
                await sleep(50);
            }
            assert.fail(`${css} stays empty`);
        };

        it('fills in fields of each kind, presses the button and waits for the answer', async () => {
            const page = await prepared('/form', {
                fills: [
                    { selector: '[name="user[email]"]', value: 'a=b@example.test' },
                    { selector: '#city', value: 'oss' },
                    { selector: '#agree', value: 'on' },
                    { selector: '#card', value: 'on' },
                ],
                press: '#next',
            });

            // The answer takes 700 ms, longer than half a second of silence.
            assert.equal(
                await textOf(page, '#result'),
                '{"email":"a=b@example.test","city":"oss","agree":true,"card":true}',
            );
            assert.equal(await isPrepared(page), true);
        });

        it('nothing keeps the focus after it, and a box can be cleared again', async () => {
            const page = await prepared('/form', {
                fills: [
                    { selector: '#agree', value: 'on' },
                    { selector: '#agree', value: 'off' },
                    { selector: '#email', value: 'x' },
                ],
            });

            assert.equal(await page.evaluate(`document.querySelector('#agree').checked`), false);
            assert.equal(await page.evaluate('document.activeElement === document.body'), true);
        });

        it('says what it could not fill in, never with the value', async () => {
            const cases = [
                [{ selector: '#nobody', value: 'V4LUE' }, /--fill "#nobody": nothing on the page/],
                [{ selector: '((', value: 'V4LUE' }, /--fill "\(\(" is no CSS selector/],
                [{ selector: '#secret', value: 'V4LUE' }, /--fill "#secret": .*password/],
                [{ selector: '#code', value: 'V4LUE' }, /--fill "#code": .*code/],
                [{ selector: '#agree', value: 'V4LUE' }, /--fill "#agree": .*=on or =off/],
                [{ selector: '#card', value: 'off' }, /--fill "#card": .*on/],
                [{ selector: '#city', value: 'V4LUE' }, /--fill "#city": .*no such choice/],
                [{ selector: '#digits', value: 'V4LUE' }, /--fill "#digits": .*stayed empty/],
                [
                    { selector: '#closed', value: 'V4LUE' },
                    /--fill "#closed": .*cannot be used.*Timeout/,
                ],
                [{ selector: '#next', value: 'V4LUE' }, /--fill "#next": .*no field/],
            ] as const;

            for (const [fill, expected] of cases) {
                const page = await open('/form');

                await assert.rejects(
                    prepareLabPage({
                        page,
                        setup: { ...NOTHING, fills: [fill] },
                        times: { appearMs: 300 },
                    }),
                    (error: Error) => {
                        assert.match(error.message, expected);
                        assert.doesNotMatch(String(error.stack) + String(error.cause), /V4LUE/);

                        return true;
                    },
                );
                await page.close();
            }
        });

        it('a button may lead to another page; one that comes later is noticed', async () => {
            const page = await prepared('/leaves', { press: '#go' });

            assert.equal(await textOf(page, 'h1'), 'Your order');
            assert.equal(await isPrepared(page), true);

            const again = await prepared('/reloads?after=1500', { press: '#go' });

            assert.equal(await isPrepared(again), true);
            await sleep(2000);
            assert.equal(await isPrepared(again), false);
        });

        for (const [where, at] of [
            ['at its own address', () => ({})],
            ['at the origin of a stand', () => atStand('/form')],
            ['on a slow network', () => ({ throttle: 'fast-4g' as const })],
        ] as const) {
            it(`loses the network after the form is filled in, before the button: ${where}`, async () => {
                const before = pages.asked.filter(({ path }) => path === '/echo').length;
                const page = await prepared(
                    '/form',
                    {
                        fills: [{ selector: '#email', value: `lost ${where}` }],
                        offline: true,
                        press: '#next',
                    },
                    at(),
                );

                assert.equal(await shown(page, '#result'), 'No network, try again');
                assert.equal(await page.evaluate('navigator.onLine'), false);
                assert.ok(
                    !pages.asked.slice(before).some(({ body }) => body.includes(`lost ${where}`)),
                );
            });
        }

        const measure = (
            at: string,
            spec: string,
            options: Partial<LabPageOptions> = {},
            more: Partial<AuditBudgetOptions> = {},
        ) =>
            auditBudget({
                url: options.url ?? `${pages.origin}${at}`,
                open: () => open(at, { initScripts: [COLLECTOR], ...options }),
                budgets: parseBudgets(spec),
                runs: 1,
                settleMs: 300,
                ...more,
            });
        const fcpOf = ({ row }: Awaited<ReturnType<typeof measure>>) =>
            row.FCP ?? assert.fail('no FCP');

        it('a page in time passes, a slow one fails; the median of the runs counts', async () => {
            const fast = await measure('/text', 'fcp=10000,ttfb=10000', {}, { runs: 3 });
            const slow = await measure('/text?ms=600', 'fcp=500');

            assert.deepEqual(
                fast.checks.map(({ status }) => status),
                ['pass', 'pass'],
            );
            assert.equal(fast.ok, true);
            assert.equal(slow.ok, false);
            assert.ok(fcpOf(slow) >= 600);
        });

        it('LCP is that of the text that comes with the data, where this WebKit has it', async (t) => {
            const { checks, row, ok } = await measure('/late', 'lcp=500,fcp=20000');
            const [lcp] = checks;

            if (lcp?.status === 'n/a') return t.skip('this WebKit has no LCP');
            assert.equal(lcp?.status, 'fail');
            assert.ok((row.LCP ?? 0) >= 600);
            assert.equal(ok, false);
        });

        it('a mark of the page counts, also one after it has loaded; one that never comes is no pass', async () => {
            const { metrics, marks } = parseBudgetSpec(
                'fcp=20000,mark:hydrated=20000,mark:bridge-ready=100,mark:bridge-raedy=20000',
            );
            const { ok, checks, row } = await measure(
                '/marks',
                '',
                { initScripts: [collectorFor([...marks.keys()])] },
                { budgets: metrics, marks, runs: 2 },
            );

            assert.equal(ok, false);
            assert.deepEqual(
                checks.map(({ metric, status }) => [metric, status]),
                [
                    ['FCP', 'pass'],
                    ['mark:hydrated', 'pass'],
                    ['mark:bridge-ready', 'fail'],
                    ['mark:bridge-raedy', 'fail'],
                ],
            );
            assert.ok((checks[2]?.value ?? 0) >= 300, String(checks[2]?.value));
            assert.equal(checks[3]?.value, null);
            assert.match(checks[3]?.detail ?? '', /not measured/);
            assert.deepEqual(row.markTimes?.['bridge-raedy'], [null, null]);
        });

        it('a slow network counts: the latency, and the bytes of what is loaded', async (t) => {
            const audit = await measure('/heavy', 'fcp=60000', { throttle: '3g' });
            const { row } = audit;

            // 3g: 300 ms for the page, then 300 ms and 0.32 s for the data.
            assert.ok(fcpOf(audit) >= 300, String(row.FCP));
            assert.equal(row.TTFB, null);
            if (row.LCP === null) return t.skip('this WebKit has no LCP');
            assert.ok(row.LCP >= 600 + (HEAVY_BYTES / 93_750) * 1000, String(row.LCP));
        });

        it('a slow network at the origin of a stand is as slow', async (t) => {
            const audit = await measure('/heavy', 'fcp=60000', {
                ...atStand('/heavy'),
                throttle: '3g',
            });
            const { row } = audit;

            assert.ok(fcpOf(audit) >= 300, String(row.FCP));
            assert.equal(row.TTFB, null);
            if (row.LCP === null) return t.skip('this WebKit has no LCP');
            assert.ok(row.LCP >= 600 + (HEAVY_BYTES / 93_750) * 1000, String(row.LCP));
        });

        it('cookies, and what another origin does not let read, are as without it', async () => {
            const page = await open('/cookies', { throttle: 'fast-4g' });

            assert.equal(await shown(page, '#seen'), 'a=1; b=2');

            const cross = await open('/cross', { throttle: 'fast-4g' });

            assert.equal(await shown(cross, '#seen'), 'refused');
        });

        it('nothing measured is an error: another address, an error page, only what is n/a', async () => {
            await assert.rejects(
                measure('/old', 'fcp=1000', { throttle: 'fast-4g' }),
                /went on to another address.*nothing was measured/,
            );
            await assert.rejects(measure('/nowhere', 'fcp=1000'), /answered 404/);
            await assert.rejects(measure('/text', 'inp=200'), /Nothing was measured.*INP/);
        });

        it('a redirect of the page without a slow network is in the numbers', async () => {
            assert.equal((await measure('/old', 'fcp=10000')).ok, true);
        });

        it('a page that shows nothing does not pass', async () => {
            const { checks } = await measure('/blank', 'fcp=10000');

            assert.equal(checks[0]?.status, 'fail');
            assert.match(checks[0]?.detail ?? '', /the page gave no FCP/);
        });
    });
};

const withStandIn = (options: FakePlaywrightOptions = {}) => {
    const { project, calls, remove } = createFakePlaywright(options);

    return { calls, remove, load: () => loadPlaywright({ from: [project] }) };
};
const standIn = withStandIn();

itPrepares('the stand-in for Playwright', standIn.load, false);
after(standIn.remove);
itPrepares(
    'the real WebKit of Playwright',
    () => loadPlaywright(),
    process.env.WEBVIEW_LENS_REAL_WEBKIT === '1' ? false : 'set WEBVIEW_LENS_REAL_WEBKIT=1',
);

describe('A WebKit that can do less', () => {
    it('LCP and CLS that it does not measure are n/a, and alone they are no pass', async () => {
        const { load, remove } = withStandIn({ entryTypes: ['paint', 'navigation'] });
        const pages = await startSetupPages();
        const lab = await startWebKitLab({ playwright: load(), headless: true });
        const url = `${pages.origin}/text`;
        const open = () => lab.openPage({ url, profile: PROFILE, initScripts: [COLLECTOR] });
        const measure = (spec: string) =>
            auditBudget({ url, open, budgets: parseBudgets(spec), runs: 1, settleMs: 50 });

        try {
            const { checks, ok, row } = await measure('lcp=2500,fcp=10000,cls=0.1');

            assert.deepEqual(
                checks.map(({ status }) => status),
                ['n/a', 'pass', 'n/a'],
            );
            assert.equal(row.LCP, null);
            assert.equal(row.CLS, null);
            assert.equal(ok, true);
            await assert.rejects(measure('lcp=2500'), /Nothing was measured.*LCP/);
        } finally {
            await lab.close();
            pages.close();
            remove();
        }
    });

    it('a network that does not go away is an error, not a check without a network', async () => {
        const { load, remove } = withStandIn({ keepsNetwork: true });
        const pages = await startSetupPages();
        const lab = await startWebKitLab({ playwright: load(), headless: true });

        try {
            const page = await lab.openPage({ url: `${pages.origin}/text`, profile: PROFILE });

            await assert.rejects(
                prepareLabPage({ page, setup: { ...NOTHING, offline: true } }),
                /still says that it is online: nothing was checked/,
            );
        } finally {
            await lab.close();
            pages.close();
            remove();
        }
    });
});
