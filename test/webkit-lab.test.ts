// WebKit from Playwright: finding the package, its version and its browser, and a page in a context
// of its own. The contract runs on a stand-in; with WEBVIEW_LENS_REAL_WEBKIT=1 also on the real
// WebKit, once `npm install --no-save --save-dev playwright && npx playwright install webkit` has run here.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { findProfile } from '../src/core/device-profile.ts';
import { startWebKitLab } from '../src/node/drivers/playwright/lab.ts';
import {
    isSupportedPlaywright,
    loadPlaywright,
    type Playwright,
} from '../src/node/drivers/playwright/load.ts';
import { withTimeout } from '../src/shared/utils.ts';
import {
    createEmptyProject,
    createFakePlaywright,
    type FakePlaywrightOptions,
} from './helpers/fake-playwright.ts';
import { freePort } from './helpers/fake-webview.ts';

const PROFILE = findProfile('iphone-16-pro@1');

type Fake = ReturnType<typeof createFakePlaywright>;

const withFake = async (
    options: FakePlaywrightOptions,
    test: (fake: Fake, load: () => Playwright) => Promise<void> | void,
): Promise<void> => {
    const fake = createFakePlaywright(options);

    try {
        await test(fake, () => loadPlaywright({ from: [fake.project] }));
    } finally {
        fake.remove();
    }
};

const namesOf = (fake: Fake): string[] => fake.calls().map(({ call }) => call);

/**
 * The version found, or the message, in a process without NODE_PATH: Node looks there too, and the
 * computer that runs the tests may have a Playwright of its own.
 */
const loadApart = (from: readonly string[]): string => {
    const load = pathToFileURL(
        path.resolve(import.meta.dirname, '../src/node/drivers/playwright/load.ts'),
    );
    const { stdout } = spawnSync(
        process.execPath,
        [
            '--input-type=module',
            '--eval',
            `import { loadPlaywright } from ${JSON.stringify(load.href)};
            try { console.log(loadPlaywright({ from: ${JSON.stringify(from)} }).version); }
            catch (error) { console.log(error.message); }`,
        ],
        { encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } },
    );

    return stdout.trim();
};

/** A server that signs every visitor in and keeps the cookies and what its page has told it. */
const startStand = async () => {
    const cookies: (string | undefined)[] = [];
    let tell = (_: string) => {};
    const told = new Promise<string>((resolve) => {
        tell = resolve;
    });
    const server = http.createServer((request, response) => {
        if (request.url?.startsWith('/touch?')) tell(request.url);
        if (request.url !== '/') return void response.writeHead(404).end();
        cookies.push(request.headers.cookie);
        response
            .writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'session=synthetic' })
            .end(
                "<title>Stand</title><script>fetch('/touch?' + navigator.maxTouchPoints)</script>",
            );
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const address = server.address();

    assert.ok(address !== null && typeof address === 'object');

    return {
        url: `http://127.0.0.1:${address.port}/`,
        cookies,
        /** The number of touch points, as the page's own script reads it. */
        told,
        close: () => {
            server.closeAllConnections();
            server.close();
        },
    };
};

const settles = async (promise: Promise<unknown>, what: string): Promise<void> => {
    const { timedOut } = await withTimeout(promise, 5000);

    assert.equal(timedOut, false, `${what} did not settle`);
};

describe('loadPlaywright', () => {
    it('takes Playwright of the project, from a folder below it too', () =>
        withFake({}, ({ project }) => {
            assert.equal(loadPlaywright({ from: [project] }).version, '1.66.1');
            assert.equal(
                loadPlaywright({ from: [path.join(project, 'src', 'pages')] }).version,
                '1.66.1',
            );
        }));

    it('looks in the next place when the first one has none', () =>
        withFake({}, ({ project }) => {
            const empty = createEmptyProject();

            try {
                assert.equal(loadApart([empty.project, project]), '1.66.1');
            } finally {
                empty.remove();
            }
        }));

    it('without Playwright: says what it is for and both commands that bring it', () => {
        const { project, remove } = createEmptyProject();

        try {
            assert.match(
                loadApart([project]),
                /not installed.*npm install --save-dev playwright.*npx playwright install webkit/,
            );
        } finally {
            remove();
        }
    });

    it('an unsupported version is named and not loaded', () =>
        withFake({ version: '1.49.1' }, (fake, load) => {
            assert.throws(load, /1\.49\.1.*1\.50.*npm install --save-dev playwright@/);
            assert.deepEqual(fake.calls(), []);
        }));

    it('a package that does not load, or is something else, is not reported as missing', async () => {
        await withFake({ code: "throw new Error('broken install');" }, (_, load) => {
            assert.throws(load, /could not be loaded.*broken install/);
        });
        await withFake({ code: "require('playwright-core');" }, (_, load) => {
            assert.throws(load, /could not be loaded.*playwright-core/s);
        });
        await withFake({ code: 'exports.chromium = {};' }, (_, load) => {
            assert.throws(load, /no WebKit/);
        });
    });

    it('supports 1.50 and newer 1.x', () => {
        for (const version of ['1.50.0', '1.66.1', '1.67.0-alpha-2026-12-23', '1.100.0']) {
            assert.equal(isSupportedPlaywright(version), true, version);
        }
        for (const version of ['1.49.1', '1.5.0', '0.60.0', '2.0.0', '', 'next']) {
            assert.equal(isSupportedPlaywright(version), false, version);
        }
    });
});

describe('startWebKitLab: what stops it', () => {
    it('without the browser: gives the command that downloads it and starts nothing', () =>
        withFake({ browser: 'missing' }, async (fake, load) => {
            await assert.rejects(
                startWebKitLab({ playwright: load() }),
                /Playwright 1\.66\.1 is not downloaded.*npx playwright install webkit/,
            );
            assert.deepEqual(namesOf(fake), ['load']);
        }));

    it('on a system that Playwright has no WebKit for: says so, with no command to try', () =>
        withFake({ browser: 'unsupported' }, async (_, load) => {
            await assert.rejects(startWebKitLab({ playwright: load() }), (error: Error) => {
                assert.match(error.message, /no WebKit for this system/);
                assert.doesNotMatch(error.message, /install/);

                return true;
            });
        }));

    it('without system libraries, without a display, and for another reason: one line with what to do', async () => {
        const cases: [string, RegExp][] = [
            [
                'browserType.launch: \n╔══════╗\n║ Host system is missing dependencies to run browsers. ║\n╚══════╝',
                /system libraries.*npx playwright install-deps webkit/,
            ],
            [
                "browserType.launch: Target page, context or browser has been closed\n║ Looks like you launched a headed browser without having a XServer running. ║\n║ Set either 'headless: true' ║",
                /no display/,
            ],
            [
                'browserType.launch: Failed to launch: something new\nCall log:\n  - <launching> /home/me/pw_run.sh',
                /did not start: Failed to launch: something new$/,
            ],
        ];

        for (const [launchError, expected] of cases) {
            await withFake({ launchError }, async (_, load) => {
                await assert.rejects(startWebKitLab({ playwright: load() }), (error: Error) => {
                    assert.match(error.message, expected);
                    assert.doesNotMatch(error.message, /\n/);

                    return true;
                });
            });
        }
    });

    it('a page that does not open closes its context; the lab can open another one', () =>
        withFake({}, async (fake, load) => {
            const stand = await startStand();
            const lab = await startWebKitLab({ playwright: load() });

            try {
                await assert.rejects(
                    lab.openPage({
                        url: `http://127.0.0.1:${await freePort()}/`,
                        profile: PROFILE,
                    }),
                    /did not open: Could not connect to the server\.$/,
                );
                assert.equal(namesOf(fake).at(-1), 'context.close');
                await lab.openPage({ url: stand.url, profile: PROFILE });
            } finally {
                await lab.close();
                stand.close();
            }
        }));

    it('a window closed before the page has opened is named as the reason', () =>
        withFake({ closeWindowAfterMs: 10 }, async (_, load) => {
            const silent = http.createServer(() => undefined).listen(0, '127.0.0.1');
            const lab = await startWebKitLab({ playwright: load() });

            await once(silent, 'listening');
            try {
                const address = silent.address();

                assert.ok(address !== null && typeof address === 'object');
                await assert.rejects(
                    lab.openPage({ url: `http://127.0.0.1:${address.port}/`, profile: PROFILE }),
                    /did not open: its window was closed$/,
                );
            } finally {
                await lab.close();
                silent.closeAllConnections();
                silent.close();
            }
        }));

    it('the page gets the size, pixels, touch and user agent of the profile, turned too', () =>
        withFake({}, async (fake, load) => {
            const stand = await startStand();
            const lab = await startWebKitLab({ playwright: load() });

            try {
                await lab.openPage({ url: stand.url, profile: PROFILE });
                await lab.openPage({ url: stand.url, profile: PROFILE, orientation: 'landscape' });

                const [portrait, landscape] = fake
                    .calls()
                    .filter(({ call }) => call === 'newContext')
                    .map(({ call: _, ...options }) => options);
                const expected = {
                    screen: { width: 402, height: 874 },
                    deviceScaleFactor: 3,
                    hasTouch: true,
                    isMobile: true,
                    userAgent: PROFILE.userAgent,
                };

                assert.deepEqual(portrait, { ...expected, viewport: { width: 402, height: 681 } });
                assert.deepEqual(landscape, { ...expected, viewport: { width: 756, height: 352 } });
            } finally {
                await lab.close();
                stand.close();
            }
        }));

    it('a profile without touch gets no touch points', () =>
        withFake({}, async (_, load) => {
            const stand = await startStand();
            const lab = await startWebKitLab({ playwright: load() });

            try {
                await lab.openPage({ url: stand.url, profile: { ...PROFILE, touch: false } });
                await settles(stand.told, 'the page');
                assert.equal(await stand.told, '/touch?0');
            } finally {
                await lab.close();
                stand.close();
            }
        }));

    it('the end of the browser ends the lab and its pages', () =>
        withFake({ crashAfterMs: 10 }, async (_, load) => {
            const stand = await startStand();
            const lab = await startWebKitLab({ playwright: load() });

            try {
                const page = await lab.openPage({ url: stand.url, profile: PROFILE });

                await settles(page.closed, 'the page');
                await settles(lab.closed, 'the lab');
            } finally {
                stand.close();
            }
        }));

    it('the window closed by hand ends the page, not the browser', () =>
        // Long enough for the page to open first, on a busy computer too.
        withFake({ closeWindowAfterMs: 500 }, async (fake, load) => {
            const stand = await startStand();
            const lab = await startWebKitLab({ playwright: load() });

            try {
                const page = await lab.openPage({ url: stand.url, profile: PROFILE });

                await settles(page.closed, 'the page');
                assert.equal(namesOf(fake).includes('browser.close'), false);
            } finally {
                await lab.close();
                stand.close();
            }
        }));
});

const itOpensPages = (name: string, load: () => Playwright, skip: false | string): void => {
    describe(`WebKit lab: ${name}`, { skip }, () => {
        it('tells the version of WebKit and of Playwright', async () => {
            const lab = await startWebKitLab({ playwright: load(), headless: true });

            try {
                assert.match(lab.engine.webkit, /^\d+\.\d+/);
                assert.equal(lab.engine.playwright, load().version);
            } finally {
                await lab.close();
            }
        });

        it('opens each page without the cookies of another one, also after a restart', async () => {
            const stand = await startStand();
            const visit = async (times: number) => {
                const lab = await startWebKitLab({ playwright: load(), headless: true });

                try {
                    for (let opened = 0; opened < times; opened += 1) {
                        await lab.openPage({ url: stand.url, profile: PROFILE });
                    }
                } finally {
                    await lab.close();
                }
            };

            try {
                await visit(2);
                await visit(1);
                assert.deepEqual(stand.cookies, [undefined, undefined, undefined]);
            } finally {
                stand.close();
            }
        });

        it('the page reads 5 touch points, not the 0 of WebKit on a computer', async () => {
            const stand = await startStand();
            const lab = await startWebKitLab({ playwright: load(), headless: true });

            try {
                await lab.openPage({ url: stand.url, profile: PROFILE });
                await settles(stand.told, 'the page');
                assert.equal(await stand.told, '/touch?5');
            } finally {
                await lab.close();
                stand.close();
            }
        });

        it('closing one page leaves the other; closing the lab closes all, once', async () => {
            const stand = await startStand();
            const lab = await startWebKitLab({ playwright: load(), headless: true });

            try {
                const first = await lab.openPage({ url: stand.url, profile: PROFILE });
                const second = await lab.openPage({ url: stand.url, profile: PROFILE });
                let secondClosed = false;

                void second.closed.then(() => {
                    secondClosed = true;
                });
                await first.close();
                await settles(first.closed, 'the first page');
                assert.equal(secondClosed, false);

                await Promise.all([lab.close(), lab.close()]);
                await settles(second.closed, 'the second page');
                await settles(lab.closed, 'the lab');
            } finally {
                await lab.close();
                stand.close();
            }
        });
    });
};

const shared = createFakePlaywright();

process.on('exit', shared.remove);
itOpensPages('a stand-in', () => loadPlaywright({ from: [shared.project] }), false);
itOpensPages(
    'the real one',
    () => loadPlaywright(),
    process.env.WEBVIEW_LENS_REAL_WEBKIT === '1' ? false : 'WEBVIEW_LENS_REAL_WEBKIT=1 is not set',
);
