// How `develop` works on each platform behind CreateAppOverride. The whole command with a fake adb is
// in test/bdd/dev-session.bdd.test.ts and its neighbours; here is what they do not reach.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DevelopEvent, DevelopRequest } from '../src/application/develop.ts';
import { createScope } from '../src/core/scope.ts';
import { syncAdb } from '../src/node/adb-async.ts';
import type { DevtoolsPage } from '../src/node/cdp.ts';
import { createAndroidAppOverride } from '../src/node/drivers/android-app-override.ts';
import { createIosAppOverride } from '../src/node/drivers/ios/app-override.ts';
import type { IosMitmProxyOptions } from '../src/node/drivers/ios/mitm-proxy.ts';
import type { InspectableTarget } from '../src/node/drivers/types.ts';
import type { OverrideOptions } from '../src/node/override.ts';

const STAND = 'https://stand.example.test';
const LOCAL = 'http://localhost:3000';
const quiet = () => undefined;
const logger = { request: quiet, error: quiet };

const REQUEST: DevelopRequest = {
    local: LOCAL,
    rules: { quietPrefixes: ['/static/'], forwardedHeaders: true, localBase: '/shop' },
    inPage: { wsPrefixes: ['/hmr'], hmrPorts: [5199], ssePolicy: 'continue' },
    logs: true,
};

const createStage = () => {
    const scope = createScope((error) => {
        throw error;
    });
    const events: DevelopEvent[] = [];
    const report = (event: DevelopEvent) => events.push(event);

    return { scope, events, stage: { own: scope.own, signal: scope.signal, report } };
};

describe('the app override of Android', () => {
    const page: DevtoolsPage = {
        id: 'page-1',
        type: 'page',
        title: 'Stand',
        url: `${STAND}/cart?token=1`,
        webSocketDebuggerUrl: 'ws://localhost:9223/devtools/page/page-1',
    };
    const createPhone = () => {
        const calls: string[] = [];
        const started: OverrideOptions[] = [];
        const released: string[] = [];
        let reloads = 0;
        let isLinkOpen = () => false;
        let showOther: (url: string) => void = quiet;
        const adb = syncAdb((args) => {
            calls.push(args.join(' '));

            return '';
        });
        const phone = { serial: 'FIRST0001', adb, lost: new AbortController().signal };
        const create = createAndroidAppOverride(
            {
                override: {
                    start: async (options) => {
                        started.push(options);

                        return {
                            reload: async () => {
                                reloads += 1;
                            },
                            close: quiet,
                            closed: new Promise<void>(() => undefined),
                        };
                    },
                },
                phones: {
                    connect: async () => phone,
                    keep: async () => ({ ...phone, id: 'phone-1' }),
                },
                port: '9223',
                linkPort: '3300',
                isTarget: ({ type }) => type === 'page',
                target: { log: quiet },
                logger,
                pageLog: {},
                warn: quiet,
            },
            {
                waitForPage: async () => page,
                waitForOtherPage: () =>
                    new Promise((resolve) => {
                        showOther = (url) => resolve({ ...page, id: 'page-2', url });
                    }),
                startLink: ({ isTarget = () => true }) => {
                    isLinkOpen = () => isTarget(page);

                    return {
                        url: 'http://localhost:3300',
                        close: () => released.push('link'),
                    };
                },
                connect: () => Promise.reject(new Error('not used here')),
                releaseForwards: () => released.push('forwards'),
            },
        );

        return {
            create,
            calls,
            started,
            released,
            reloads: () => reloads,
            isLinkOpen: () => isLinkOpen(),
            showOther: (url: string) => showOther(url),
        };
    };

    it('attaches to the page of the phone it stays with, reloads it, and says that another one is on screen', async () => {
        const phone = createPhone();
        const { scope, stage, events } = createStage();
        const { pages, reload } = await phone.create(REQUEST, stage);
        const round = scope.child();

        assert.ok(pages && reload);
        await reload();
        assert.equal(phone.reloads(), 0, 'there is no page yet');
        assert.equal(phone.isLinkOpen(), false);

        const found = await pages.findPage(await pages.findDevice(round), round);

        assert.equal(found.device, 'phone-1');
        assert.equal(phone.isLinkOpen(), true);

        const { ended } = await pages.attach(found.page, round);

        assert.deepEqual(events, [
            {
                type: 'page',
                title: 'Stand',
                remote: STAND,
                devtoolsUrl: 'http://localhost:3300',
            },
            { type: 'serving', remote: STAND, local: LOCAL, canReload: true },
        ]);

        const [options] = phone.started;

        assert.ok(options);
        assert.deepEqual(
            [options.page, options.remote, options.local, options.localBase, options.quietPrefixes],
            [page, STAND, LOCAL, '/shop', ['/static/']],
        );
        assert.deepEqual(
            [options.wsPrefixes, options.hmrPorts, options.ssePolicy, options.forwardedHeaders],
            [['/hmr'], [5199], 'continue', true],
        );
        await reload();
        assert.equal(phone.reloads(), 1);

        phone.showOther(`${STAND}/next`);
        assert.deepEqual(await ended, { type: 'page-replaced', url: `${STAND}/next` });
        await round.close();
        await reload();
        assert.equal(phone.reloads(), 1, 'the page that was left is not reloaded');

        await scope.close();
        assert.deepEqual(phone.released, ['link', 'forwards']);
        assert.deepEqual(phone.calls, [
            '-s FIRST0001 reverse tcp:5199 tcp:5199',
            '-s FIRST0001 reverse --remove tcp:5199',
        ]);
    });
});

describe('the app override of iOS', () => {
    const target: InspectableTarget = {
        id: '1',
        platform: 'ios',
        type: 'page',
        url: `${STAND}/`,
        title: 'Stand',
        debuggerUrl: 'ws://localhost:9222/devtools/page/1',
    };
    const createPhone = () => {
        const steps: string[] = [];
        const warnings: string[] = [];
        const started: IosMitmProxyOptions[] = [];
        const unused = () => Promise.reject(new Error('not used here'));
        const create = createIosAppOverride({
            provider: {
                inspector: {
                    follow: () => ({
                        serial: undefined,
                        findDevice: async () => ({}),
                        report: () => Promise.reject(new Error('dev does not ask for it')),
                        findPage: async () => ({ page: target, device: 'phone-1' }),
                    }),
                    inspect: unused,
                },
                override: {
                    start: async (options) => {
                        started.push(options);

                        return {
                            port: 8888,
                            targetHost: 'stand.example.test',
                            ca: { certPem: '', keyPem: '' },
                            connections: () => 0,
                            close: async () => void steps.push('proxy closed'),
                        };
                    },
                },
            },
            remote: STAND,
            port: 8888,
            target: { matches: () => true },
            logger,
            warn: (line) => warnings.push(line),
            onListening: ({ host, port, targetHost, local }) =>
                steps.push(`${targetHost} at ${host}:${port} is ${local}`),
            ensureInspector: async (own) => {
                steps.push('inspector');
                own(() => steps.push('inspector stopped'));
            },
            attachLogs: async (_inspector, { url }, { own }) => {
                steps.push(`logs of ${url}`);
                own(() => steps.push('logs closed'));

                return { closed: Promise.resolve() };
            },
            attachTimeoutMs: 15_000,
            lanAddresses: () => ['192.168.1.10'],
        });

        return { create, steps, warnings, started };
    };

    it('serves through one proxy, without a page or a cable', async () => {
        const { create, steps, started } = createPhone();
        const { scope, stage } = createStage();
        const { pages, reload } = await create({ ...REQUEST, logs: false }, stage);

        assert.deepEqual([pages, reload], [undefined, undefined]);
        assert.deepEqual(started, [
            { ...REQUEST.rules, remote: STAND, local: LOCAL, port: 8888, logger },
        ]);
        await scope.close();
        assert.deepEqual(steps, [
            `stand.example.test at 192.168.1.10:8888 is ${LOCAL}`,
            'proxy closed',
        ]);
    });

    it('with logs, attaches to the page as well and releases all of it', async () => {
        const { create, steps } = createPhone();
        const { scope, stage, events } = createStage();
        const { pages } = await create(REQUEST, stage);
        const round = scope.child();

        assert.ok(pages);
        assert.equal(pages.attachTimeoutMs, 15_000);

        const { page } = await pages.findPage(await pages.findDevice(round), round);
        const { ended } = await pages.attach(page, round);

        assert.deepEqual(events, [{ type: 'logs', url: `${STAND}/` }]);
        assert.equal(await ended, undefined);
        await scope.close();
        assert.deepEqual(steps.slice(1), [
            'inspector',
            `logs of ${STAND}/`,
            'logs closed',
            'inspector stopped',
            'proxy closed',
        ]);
    });

    it('says when no iPhone reaches the proxy, until it is closed', async (t) => {
        t.mock.timers.enable({ apis: ['setInterval', 'Date'] });

        const heard = createPhone();
        const closed = createPhone();
        const { stage } = createStage();
        const { scope, stage: closedStage } = createStage();

        await heard.create({ ...REQUEST, logs: false }, stage);
        await closed.create({ ...REQUEST, logs: false }, closedStage);
        await scope.close();
        t.mock.timers.tick(120_000);
        assert.notDeepEqual(heard.warnings, []);
        assert.deepEqual(closed.warnings, []);
    });

    it('stopped while the proxy starts: nothing is announced, and the proxy is closed', async () => {
        const { create, steps } = createPhone();
        const { scope, stage } = createStage();
        const creating = create(REQUEST, stage);

        void scope.close(new Error('stopped'));
        await assert.rejects(Promise.resolve(creating), /stopped/);
        assert.deepEqual(steps, ['proxy closed']);
    });
});
