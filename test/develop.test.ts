// The use case behind `dev`, with made-up providers in the place of a phone.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    type AppOverride,
    type AppPages,
    develop,
    type DevelopDeps,
    type DevelopEvent,
    type DevelopRequest,
    type PageEnd,
} from '../src/application/develop.ts';
import { withTimeout } from '../src/shared/utils.ts';

const REQUEST: DevelopRequest = {
    local: 'http://localhost:3000',
    command: 'npm run dev',
    remote: 'https://stand.example.test',
    rules: { quietPrefixes: [], forwardedHeaders: false },
    inPage: { wsPrefixes: ['/'], hmrPorts: [], ssePolicy: 'fail' },
    logs: false,
};

const soon = async <T>(promise: Promise<T>): Promise<T> => {
    const result = await withTimeout(promise, 2000);

    if (result.timedOut) throw new Error('still waiting');

    return result.value;
};

const turn = () => new Promise((resolve) => setImmediate(resolve));

const until = (signal: AbortSignal): Promise<never> =>
    new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

/** What happened, in order; `start` runs `develop` with a server that answers at once. */
const createRun = (app: AppOverride = {}, deps: Partial<DevelopDeps> = {}) => {
    const steps: string[] = [];
    const events: DevelopEvent[] = [];
    let reload: (() => void) | undefined;

    return {
        steps,
        events,
        pressEnter: () => reload?.(),
        canReload: () => reload !== undefined,
        start: (request = REQUEST) =>
            develop(request, {
                waitForServer: async (url, { command, onStart }) => {
                    steps.push(`server ${url} ${command}`);
                    onStart({ stop: () => steps.push('server stopped') });
                },
                createOverride: (_request, { own }) => {
                    steps.push('override');
                    own(() => steps.push('override closed'));

                    return app;
                },
                report: (event) => events.push(event),
                onReload: (listener) => {
                    reload = listener;

                    return () => {
                        reload = undefined;
                    };
                },
                retryMs: () => 1,
                ...deps,
            }),
    };
};

/** A phone whose pages come one after another; `leave` ends the one that is attached. */
const createPages = (attach?: AppPages<{ id: string }, string>['attach']) => {
    let leave: (end?: PageEnd) => void = () => undefined;
    let count = 0;
    const attached: string[] = [];
    const pages: AppPages<{ id: string }, string> = {
        findDevice: async () => ({ id: 'phone-1' }),
        findPage: async () => ({ page: `page-${(count += 1)}`, device: 'phone-1' }),
        attach:
            attach ??
            (async (page) => {
                attached.push(page);

                return {
                    ended: new Promise<PageEnd | void>((resolve) => {
                        leave = resolve;
                    }),
                };
            }),
    };
    const page = async (number: number) => {
        for (let i = 0; i < 500 && attached.length < number; i += 1) await turn();
        assert.equal(attached.length, number);
    };

    return { pages, page, attached, leave: (end?: PageEnd) => leave(end) };
};

describe('develop', () => {
    it('starts the override after the local server, and releases the newest first, once', async () => {
        const { start, steps, events } = createRun();
        const { close, finished } = start();

        await turn();
        assert.deepEqual(steps, ['server http://localhost:3000 npm run dev', 'override']);

        await soon(close());
        await soon(close());
        await soon(finished);
        assert.deepEqual(steps.slice(2), ['override closed', 'server stopped']);
        assert.deepEqual(events, []);
    });

    it('gives the provider the request as it is', async () => {
        let given: DevelopRequest | undefined;
        const { start } = createRun(
            {},
            {
                createOverride: (request) => {
                    given = request;

                    return {};
                },
            },
        );
        const { close } = start();

        await turn();
        assert.equal(given, REQUEST);
        await close();
    });

    it('an override that cannot start ends the run with its error and stops the server', async () => {
        const { start, steps } = createRun(
            {},
            { createOverride: () => Promise.reject(new Error('EADDRINUSE')) },
        );

        await assert.rejects(soon(start().finished), /EADDRINUSE/);
        assert.equal(steps.at(-1), 'server stopped');
    });

    it('closed while the server starts: it is stopped, and no override is started', async () => {
        const { start, steps } = createRun(
            {},
            {
                waitForServer: async (_url, { onStart, signal }) => {
                    onStart({ stop: () => steps.push('server stopped') });
                    await until(signal);
                },
            },
        );
        const { close, finished } = start();

        await soon(close());
        await soon(finished);
        assert.deepEqual(steps, ['server stopped']);
    });

    it('closed while the override starts: what it opens too late is released at once', async () => {
        const closed: string[] = [];
        let open = () => {};
        const { start } = createRun(
            {},
            {
                createOverride: async (_request, { own }) => {
                    await new Promise<void>((resolve) => {
                        open = resolve;
                    });
                    own(() => closed.push('late proxy'));

                    return { pages: createPages().pages };
                },
            },
        );
        const { close, finished } = start();

        await turn();
        await soon(close());
        open();
        await soon(finished);
        assert.deepEqual(closed, ['late proxy']);
    });

    it('goes from page to page, and says why a page was left', async () => {
        const { pages, page, leave, attached } = createPages();
        const { start, events } = createRun({ pages });
        const { close, finished } = start();

        await page(1);
        leave({ type: 'page-closed' });
        await page(2);
        leave({ type: 'page-replaced', url: 'https://stand.example.test/next' });
        await page(3);
        leave();
        await page(4);
        assert.deepEqual(attached, ['page-1', 'page-2', 'page-3', 'page-4']);
        assert.deepEqual(events, [
            { type: 'page-closed' },
            { type: 'page-replaced', url: 'https://stand.example.test/next' },
        ]);

        await soon(close());
        await soon(finished);
        // The page ends because of the close: that is not news.
        leave({ type: 'page-closed' });
        await turn();
        assert.equal(events.length, 2);
    });

    it('tries again when attaching fails, and ends with the error when finding a page does', async () => {
        const attachError = new Error('another debugger holds the page');
        let rounds = 0;
        const { pages } = createPages(() => Promise.reject(attachError));
        const { start, events, steps } = createRun({
            pages: {
                ...pages,
                findPage: async (_device, scope) => {
                    rounds += 1;
                    if (rounds === 3) throw new Error('adb is not installed');

                    return pages.findPage({ id: 'phone-1' }, scope);
                },
            },
        });

        await assert.rejects(soon(start().finished), /adb is not installed/);
        assert.deepEqual(events, [
            { type: 'attach-failed', error: attachError },
            { type: 'attach-failed', error: attachError },
        ]);
        assert.deepEqual(steps.slice(-2), ['override closed', 'server stopped']);
    });

    it('passes a reload on, says when it fails, and stops asking at the end', async () => {
        const reloadError = new Error('the page is gone');
        const { pages, page } = createPages();
        let reloads = 0;
        const run = createRun({
            pages,
            reload: async () => {
                reloads += 1;
                if (reloads === 2) throw reloadError;
            },
        });
        const { close } = run.start();

        await page(1);
        run.pressEnter();
        run.pressEnter();
        await turn();
        assert.equal(reloads, 2);
        assert.deepEqual(run.events, [{ type: 'reload-failed', error: reloadError }]);
        await soon(close());
        assert.equal(run.canReload(), false);
    });

    it('asks for no reload when the override has none: the terminal is left to its questions', async () => {
        const run = createRun();
        const { close } = run.start();

        await turn();
        assert.equal(run.canReload(), false);
        await close();
    });
});
