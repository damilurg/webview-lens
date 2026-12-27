// The providers of phones, each in its own made-up world, against the one contract for all of them.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { providerOf } from '../src/cli/providers.ts';
import { UnsupportedError } from '../src/core/device.ts';
import { releaseForwards } from '../src/node/adb.ts';
import { syncAdb } from '../src/node/adb-async.ts';
import type { Cdp } from '../src/node/cdp.ts';
import { createAndroidDriver } from '../src/node/drivers/android.ts';
import { createAndroidProvider } from '../src/node/drivers/android-provider.ts';
import { completeSession } from '../src/node/drivers/complete-session.ts';
import type { DeviceProvider } from '../src/node/drivers/ports.ts';
import { createIosDriver } from '../src/node/drivers/ios/index.ts';
import type { IwdpPage } from '../src/node/drivers/ios/iwdp.ts';
import { startIosMitmProxy } from '../src/node/drivers/ios/mitm-proxy.ts';
import { createIosProvider } from '../src/node/drivers/ios/provider.ts';
import type { UsbmuxDevice } from '../src/node/drivers/ios/usbmux.ts';
import { createDefaultDrivers } from '../src/node/drivers/registry.ts';
import type { InspectorSession } from '../src/node/drivers/types.ts';
import { withTimeout } from '../src/shared/utils.ts';
import { addressOf, createFakeAdb, createFakePhone } from './helpers/fake-adb.ts';
import { createFakeCdp } from './helpers/fake-cdp.ts';
import { readAll, requestStand, STAND, testCa } from './helpers/ios-proxy.ts';
import { itKeepsTheContract, type ProviderWorld, type Which } from './helpers/provider-contract.ts';

const REMOTE = `https://${STAND}`;
const LOCAL = 'http://localhost:3000';
const PIXEL = 'aW1hZ2U=';

/** The local server: what it was asked for is its answer. */
const localPage: typeof fetch = async (input) =>
    new Response(`local ${new URL(String(input)).pathname}`);

/** A page that answers what the sessions ask, over a connection of the platform's protocol. */
const createPage = (): Cdp => {
    const { cdp } = createFakeCdp();

    return {
        ...cdp,
        send: (method, params) => {
            if (method === 'Page.captureScreenshot') return Promise.resolve({ data: PIXEL });
            if (method === 'Page.snapshotRect') {
                return Promise.resolve({ dataURL: `data:image/png;base64,${PIXEL}` });
            }

            return cdp.send(method, params);
        },
    };
};

const createAndroidWorld = (): ProviderWorld => {
    const phones = {
        first: createFakePhone({ id: 'FIRST0001' }),
        second: createFakePhone({ id: 'SECOND002', ip: '192.168.1.87' }),
    };
    const idAt = (serial: string) =>
        serial === addressOf(phones.first) ? phones.first.id : serial;
    const urlOf = (id: string) => `${REMOTE}/${id}`;
    const lookedAt: string[] = [];
    const adb = createFakeAdb({
        phones: [phones.first, phones.second],
        onForward: ({ serial }) => lookedAt.push(idAt(serial)),
    });
    let isInstalled = true;
    const run = (args: string[]) => {
        if (!isInstalled) throw new Error('spawn adb ENOENT');

        return adb.run(args);
    };
    /** What answers on the forwarded port. */
    const listPages = async (port: string | number) => {
        const forward = adb.forwards().find(({ local }) => local === `tcp:${port}`);

        if (!forward) return null;

        return [
            {
                id: 'page-1',
                type: 'page',
                title: 'Stand',
                url: urlOf(idAt(forward.serial)),
                webSocketDebuggerUrl: `ws://localhost:${port}/devtools/page/page-1`,
            },
        ];
    };

    return {
        provider: createAndroidProvider({
            driver: createAndroidDriver({
                findAdb: () => ({ adb: '/sdk/platform-tools/adb', checked: [] }),
                runAdb: run,
                listPages,
                connectCdp: async () => createPage(),
            }),
            adb: syncAdb(run),
            listPages,
            pairAndroid: async ({ askCode }) => {
                const serial = addressOf(phones.first);

                await askCode(serial);
                adb.connect(serial);

                return { serial, state: 'device', transport: 'wifi', model: 'Pixel 7' };
            },
        }),
        ids: { first: phones.first.id, second: phones.second.id },
        plug: (which) => adb.plug(phones[which]),
        unplug: (which) => adb.drop(phones[which].id),
        moveToWifi: () => {
            adb.drop(phones.first.id);
            adb.connect(addressOf(phones.first));
        },
        removeTool: () => {
            isInstalled = false;
        },
        urlOf: (which) => urlOf(phones[which].id),
        lookedAt: () => lookedAt,
        startOverride: async () => {
            const { cdp, emit, calls } = createFakeCdp();
            const { override } = createAndroidProvider();
            const running = await override.start({
                page: {
                    id: 'page-1',
                    type: 'page',
                    title: 'Stand',
                    url: `${REMOTE}/`,
                    webSocketDebuggerUrl: 'ws://localhost:9223/devtools/page/page-1',
                },
                remote: REMOTE,
                local: LOCAL,
                connect: async () => cdp,
                fetchImpl: localPage,
                logger: { request: () => undefined, error: () => undefined },
            });

            return {
                running,
                ask: async (path) => {
                    const { timedOut } = await withTimeout(cdp.closed, 10);

                    // A closed connection brings no more requests: the page is on its own again.
                    if (!timedOut) return undefined;
                    emit('Fetch.requestPaused', {
                        requestId: 'r1',
                        request: { url: `${REMOTE}${path}`, method: 'GET', headers: {} },
                    });
                    for (;;) {
                        const answer = calls.find(
                            ({ method }) => method === 'Fetch.fulfillRequest',
                        );

                        if (answer) {
                            const { body } = answer.params as { body: string };

                            return Buffer.from(body, 'base64').toString();
                        }
                        await new Promise((resolve) => setImmediate(resolve));
                    }
                },
            };
        },
    };
};

const createIosWorld = (): ProviderWorld => {
    const ids = { first: '00008150-00086C513621401C', second: '00008110-001A2B3C4D5E6F70' };
    const lookedAt: string[] = [];
    /** By the port that ios_webkit_debug_proxy gives each iPhone: the first one that is free. */
    const proxied = new Map<number, UsbmuxDevice>();
    let isRunning = true;
    const plug = (which: Which) => {
        const free = [9222, 9223].find((port) => !proxied.has(port)) ?? 0;

        proxied.set(free, { deviceId: free, udid: ids[which], connectionType: 'USB' });
    };
    const portOf = (which: Which) =>
        [...proxied].find(([, { udid }]) => udid === ids[which])?.[0] ?? 0;
    const urlOf = (udid: string) => `${REMOTE}/${udid}`;
    const listIosDevices = async () =>
        isRunning
            ? { available: true, devices: [...proxied.values()] }
            : { available: false, devices: [], error: 'ENOENT' };
    const listIwdpDevices = async () =>
        [...proxied].map(([port, { udid }]) => ({ deviceId: udid, url: `localhost:${port}` }));
    const listIwdpPages = async (port: number | string = 9222): Promise<IwdpPage[] | null> => {
        const device = proxied.get(Number(port));

        if (!device) return null;
        lookedAt.push(device.udid);

        return [
            {
                title: 'Stand',
                url: urlOf(device.udid),
                webSocketDebuggerUrl: `ws://localhost:${port}/devtools/page/1`,
            },
        ];
    };

    return {
        provider: createIosProvider({
            driver: createIosDriver({
                platform: 'darwin',
                findIwdp: () => ({ iwdp: '/opt/homebrew/bin/ios_webkit_debug_proxy', checked: [] }),
                listIosDevices,
                listIwdpDevices,
                listIwdpPages,
                connectWip: async () => createPage(),
            }),
            listIosDevices,
            listIwdpDevices,
            startProxy: startIosMitmProxy,
        }),
        ids,
        plug,
        unplug: (which) => proxied.delete(portOf(which)),
        moveToWifi: () => {
            const port = portOf('first');
            const device = proxied.get(port);

            assert.ok(device);
            proxied.set(port, { ...device, connectionType: 'Network' });
        },
        removeTool: () => {
            isRunning = false;
        },
        urlOf: (which) => urlOf(ids[which]),
        lookedAt: () => lookedAt,
        startOverride: async () => {
            const { override } = createIosProvider({ startProxy: startIosMitmProxy });
            const running = await override.start({
                remote: REMOTE,
                local: LOCAL,
                host: '127.0.0.1',
                port: 0,
                ca: testCa,
                fetchImpl: localPage,
                logger: { request: () => undefined, error: () => undefined },
            });

            return {
                running,
                ask: async (path) => {
                    try {
                        return (await readAll(await requestStand(running.port, path))).toString();
                    } catch {
                        return undefined;
                    }
                },
            };
        },
    };
};

afterEach(releaseForwards);

itKeepsTheContract('adb (Android)', createAndroidWorld);
itKeepsTheContract('usbmux (iOS)', createIosWorld);

describe('providers', () => {
    it('every driver of the registry has a provider that is under the contract', () => {
        const tested = [createAndroidWorld(), createIosWorld()].map(({ provider }) => provider);

        assert.deepEqual(
            createDefaultDrivers().map((driver) => {
                const { name, platform } = providerOf(driver);

                return [name, platform, platform === driver.platform];
            }),
            tested.map(({ name, platform }) => [name, platform, true]),
        );
    });

    it('a phone that has not allowed debugging is listed without an id, not ready', async () => {
        const phone = createFakePhone({ id: 'FIRST0001' });
        const adb = createFakeAdb({ phones: [phone] });
        const { discovery } = createAndroidProvider({ adb: syncAdb(adb.run) });

        adb.plug(phone);
        adb.setState('FIRST0001', 'unauthorized');

        const [device] = await discovery.list();

        assert.deepEqual([device?.address, device?.ready], ['FIRST0001', false]);
        assert.equal(device && 'id' in device, false);
        assert.deepEqual(adb.calls, ['devices -l'], 'the phone itself is not asked');
    });

    it('an emulator is known by its name and runs on this computer', async () => {
        const emulator = createFakePhone({ id: 'emulator-5554' });
        const adb = createFakeAdb({ phones: [emulator] });
        const { discovery } = createAndroidProvider({ adb: syncAdb(adb.run) });

        adb.plug(emulator);

        const [device] = await discovery.list();

        assert.deepEqual(
            [device?.id, device?.runtime, device?.transport],
            ['emulator-5554', 'emulator', 'local'],
        );
    });

    it('a session without the optional operations: each one rejects, none is missing or pretends', async () => {
        const bare: InspectorSession = {
            platform: 'ios',
            capabilities: { lcp: false, cls: false, inp: false, cdpFetchOverride: false },
            evaluate: async () => undefined,
            addInitScript: async () => undefined,
            navigate: async () => undefined,
            reload: async () => undefined,
            setCacheDisabled: async () => undefined,
            close: () => undefined,
            closed: Promise.resolve(),
        };
        const session = completeSession(bare, { provider: 'test', platform: 'ios' });

        for (const run of [
            () => session.setNetworkThrottle('3g'),
            () => session.setCpuThrottle(2),
            () => session.getMemoryUsageMb(),
            () => session.attachTelemetry(),
            () => session.captureScreen({ width: 1, height: 1 }),
        ]) {
            await assert.rejects(run(), UnsupportedError);
        }
    });
});

describe('iOS: --serial', () => {
    const withIphones = (udids: string[]) => {
        const asked: string[] = [];
        const driver = createIosDriver({
            platform: 'darwin',
            findIwdp: () => ({ iwdp: '/usr/local/bin/ios_webkit_debug_proxy', checked: [] }),
            listIosDevices: async () => ({
                available: true,
                devices: udids.map((udid, index) => ({
                    deviceId: index,
                    udid,
                    connectionType: 'USB',
                })),
            }),
            listIwdpDevices: async () =>
                udids.map((udid, index) => ({ deviceId: udid, url: `localhost:${9222 + index}` })),
            listIwdpPages: async (port = 9222) => {
                asked.push(String(port));

                return [
                    {
                        title: '',
                        url: `${REMOTE}/`,
                        webSocketDebuggerUrl: `ws://localhost:${port}/devtools/page/1`,
                    },
                ];
            },
        });

        return { driver, asked };
    };

    it('an iPhone that is not connected has no pages: another one is not taken in its place', async () => {
        const { driver, asked } = withIphones(['00008110-001A2B3C4D5E6F70']);

        assert.deepEqual(await driver.listTargets({ serial: '00008150-00086C513621401C' }), []);
        assert.deepEqual(asked, []);
        assert.match(
            await driver.diagnose({ serial: '00008150-00086C513621401C' }),
            /not found \(connected: 00008110-001A2B3C4D5E6F70\)/,
        );
    });

    it('--port that the proxy gave to another iPhone has no pages; its own port has, and one the proxy does not name', async () => {
        const [first, second] = ['00008110-001A2B3C4D5E6F70', '00008150-00086C513621401C'];
        const { driver, asked } = withIphones([first, second]);
        const listOn = (port: number) => driver.listTargets({ serial: second, port });

        assert.deepEqual(await listOn(9222), []);
        assert.deepEqual(asked, []);
        assert.equal((await listOn(9223))?.length, 1);
        assert.equal((await listOn(19222))?.length, 1);
        assert.deepEqual(asked, ['9223', '19222']);
    });

    it('the UDID is the same with and without its hyphen', async () => {
        const { driver, asked } = withIphones([
            '00008110-001A2B3C4D5E6F70',
            '00008150-00086C513621401C',
        ]);

        assert.equal((await driver.listTargets({ serial: '0000815000086C513621401C' }))?.length, 1);
        assert.deepEqual(asked, ['9223']);

        const { checks } = await driver.doctor({ serial: '0000815000086C513621401C' });

        assert.equal(checks[0]?.ok, true, checks[0]?.message);
    });
});

describe('a report whose phone is not known', () => {
    const page = {
        id: 'page-1',
        type: 'page',
        title: '',
        url: `${REMOTE}/`,
        webSocketDebuggerUrl: 'ws://localhost:9223/devtools/page/page-1',
    };

    /** The pages are left out, and nothing is remembered. */
    const assertUnknown = async ({ inspector }: DeviceProvider) => {
        const pages = inspector.follow({ matches: () => true });
        const { checks, targets } = await pages.report();

        assert.deepEqual(targets, []);
        assert.match(checks.at(-1)?.message ?? '', /not known which phone/);
        assert.equal(checks.at(-1)?.ok, false);
        assert.equal(pages.serial, undefined);
    };

    for (const [when, list] of [
        ['is unplugged as its pages are read', () => ''],
        [
            'is asked for and adb fails',
            () => {
                throw new Error('error: protocol fault');
            },
        ],
    ] as const) {
        it(`Android: the phone ${when}`, async () => {
            const adb = createFakeAdb({ phones: [] });

            adb.plug(createFakePhone());
            await assertUnknown(
                createAndroidProvider({
                    driver: createAndroidDriver({
                        findAdb: () => ({ adb: '/sdk/platform-tools/adb', checked: [] }),
                        runAdb: adb.run,
                        listPages: async () => [page],
                    }),
                    adb: syncAdb((args) => (args[0] === 'forward' ? list() : adb.run(args))),
                }),
            );
        });
    }

    it('iOS: the proxy does not say whose port it is', async () => {
        const listIosDevices = async () => ({
            available: true,
            devices: [{ deviceId: 1, udid: '00008110-001A2B3C4D5E6F70', connectionType: 'USB' }],
        });

        await assertUnknown(
            createIosProvider({
                driver: createIosDriver({
                    platform: 'darwin',
                    findIwdp: () => ({ iwdp: '/usr/local/bin/iwdp', checked: [] }),
                    listIosDevices,
                    listIwdpDevices: async () => null,
                    listIwdpPages: async () => [page],
                }),
                listIosDevices,
                listIwdpDevices: async () => null,
                startProxy: startIosMitmProxy,
            }),
        );
    });
});
