// What every provider of phones has to do, whatever it is made of (see src/node/drivers/ports.ts).
// A new provider passes these tests before a command uses it: describe its world and call
// itKeepsTheContract.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type Capability, type DeviceDescriptor, UnsupportedError } from '../../src/core/device.ts';
import type { DeviceProvider, RunningOverride } from '../../src/node/drivers/ports.ts';
import type { InspectableTarget } from '../../src/node/drivers/types.ts';
import { sleep, withTimeout } from '../../src/shared/utils.ts';

export type Which = 'first' | 'second';

/** Two phones, each with a page of its own, and the computer they are plugged into. */
export interface ProviderWorld {
    provider: DeviceProvider;
    /** The stable ids of the phones. */
    ids: Readonly<Record<Which, string>>;
    plug(which: Which): void;
    unplug(which: Which): void;
    /** The first phone changes from the cable to Wi-Fi. */
    moveToWifi(): void;
    /** The provider's tool is not installed, or its service is down. */
    removeTool(): void;
    /** What the page of a phone has as its address. */
    urlOf(which: Which): string;
    /** The phones whose pages have been asked for. */
    lookedAt(): string[];
    /** The local page over the stand's: `ask` gives what the app gets for a path of the stand. */
    startOverride(): Promise<{
        running: RunningOverride;
        ask(path: string): Promise<string | undefined>;
    }>;
    close?(): void;
}

const NEVER = new AbortController().signal;

const soon = async <T>(promise: Promise<T>): Promise<T> => {
    const result = await withTimeout(promise, 3000);

    if (result.timedOut) throw new Error('still waiting');

    return result.value;
};

const isUnsupported =
    (capability: Capability, { name, platform }: DeviceProvider) =>
    (error: unknown) => {
        assert.ok(error instanceof UnsupportedError, `${capability}: ${String(error)}`);
        assert.equal(error.capability, capability);
        assert.equal(error.provider, name);
        assert.notEqual(error.message, '');
        assert.doesNotMatch(error.message, /undefined/, platform);

        return true;
    };

/** What a capability says and what the operation does have to agree, in both directions. */
const agrees = async (
    provider: DeviceProvider,
    capability: Capability,
    run: () => Promise<unknown>,
): Promise<void> => {
    if (provider.capabilities[capability]) {
        await soon(run());

        return;
    }
    await assert.rejects(soon(run()), isUnsupported(capability, provider));
};

export const itKeepsTheContract = (name: string, createWorld: () => ProviderWorld): void => {
    const inWorld = (test: (world: ProviderWorld) => Promise<void>) => async () => {
        const world = createWorld();

        try {
            await test(world);
        } finally {
            world.close?.();
        }
    };
    const followIn = ({ provider, urlOf }: ProviderWorld, lines: string[] = []) => {
        const urls = [urlOf('first'), urlOf('second')];
        const pages = provider.inspector.follow({
            matches: ({ url }: InspectableTarget) => urls.includes(url),
            log: (line) => lines.push(line),
            intervalMs: 1,
        });

        return {
            pages,
            look: async (signal = NEVER) => {
                const device = await pages.findDevice({ signal });

                return pages.findPage(device, { signal });
            },
        };
    };

    describe(`Provider contract: ${name}`, () => {
        describe('discovery', () => {
            it(
                'describes each phone: a stable id, how it is reached, what can be done with it',
                inWorld(async ({ provider, ids, plug }) => {
                    assert.deepEqual(await provider.discovery.list(), []);
                    plug('first');
                    plug('second');

                    const list = await provider.discovery.list();

                    assert.deepEqual(
                        list.map(({ id }) => id),
                        [ids.first, ids.second],
                    );
                    for (const device of list) {
                        assert.equal(device.provider, provider.name);
                        assert.equal(device.platform, provider.platform);
                        assert.equal(device.capabilities, provider.capabilities);
                        assert.equal(device.runtime, 'physical');
                        assert.equal(device.transport, 'usb');
                        assert.equal(device.ready, true);
                        assert.notEqual(device.address, '');
                    }
                }),
            );

            it(
                'the same phone has the same id over another connection',
                inWorld(async ({ provider, ids, plug, moveToWifi }) => {
                    plug('first');
                    moveToWifi();

                    const [device, ...others] = await provider.discovery.list();

                    assert.deepEqual(others, []);
                    assert.deepEqual([device?.id, device?.transport], [ids.first, 'wifi']);
                }),
            );

            it(
                'without its tool there are no phones, and no error',
                inWorld(async ({ provider, removeTool }) => {
                    removeTool();
                    assert.deepEqual(await provider.discovery.list(), []);
                }),
            );

            it(
                'rejects once it is cancelled',
                inWorld(async ({ provider, plug }) => {
                    plug('first');
                    await assert.rejects(
                        provider.discovery.list(AbortSignal.abort(new Error('stopped'))),
                        /stopped/,
                    );
                }),
            );
        });

        describe('inspector', () => {
            it(
                'stays with the phone of the first page, whatever else is plugged in',
                inWorld(async (world) => {
                    const { pages, look } = followIn(world);

                    assert.equal(pages.serial, undefined);
                    world.plug('first');

                    const { page, device } = await soon(look());

                    assert.deepEqual([page.url, device], [world.urlOf('first'), world.ids.first]);
                    assert.equal(page.platform, world.provider.platform);
                    assert.notEqual(pages.serial, undefined);

                    world.plug('second');
                    assert.equal((await soon(look())).page.url, world.urlOf('first'));
                    assert.deepEqual([...new Set(world.lookedAt())], [world.ids.first]);
                }),
            );

            it(
                'leaves another phone in its place alone, says so, and goes on once its own is back',
                inWorld(async (world) => {
                    const lines: string[] = [];
                    const { look } = followIn(world, lines);

                    world.plug('first');
                    await soon(look());
                    world.unplug('first');
                    world.plug('second');

                    const again = look();

                    await sleep(30);
                    assert.deepEqual([...new Set(world.lookedAt())], [world.ids.first]);
                    assert.equal(lines.length, 1, lines.join('\n'));
                    assert.match(lines[0] ?? '', /Waiting for phone .*start it again/);

                    world.plug('first');

                    const { page, device } = await soon(again);

                    assert.deepEqual([page.url, device], [world.urlOf('first'), world.ids.first]);
                }),
            );

            it(
                'knows its phone again over another connection',
                inWorld(async (world) => {
                    const { look } = followIn(world);

                    world.plug('first');
                    await soon(look());
                    world.plug('second');
                    world.moveToWifi();

                    const { page, device } = await soon(look());

                    assert.deepEqual([page.url, device], [world.urlOf('first'), world.ids.first]);
                }),
            );

            it(
                'a report stays with the phone of the first one that had pages, and never waits',
                inWorld(async (world) => {
                    const { pages, look } = followIn(world);
                    const report = async () => {
                        const { platform, checks, targets } = await soon(pages.report());

                        assert.equal(platform, world.provider.platform);

                        return {
                            urls: targets.map(({ url }) => url),
                            problem: checks.find(({ ok }) => !ok)?.message ?? '',
                        };
                    };

                    assert.deepEqual((await report()).urls, []);

                    // Two phones, and nothing says which one is meant.
                    world.plug('first');
                    world.plug('second');
                    assert.match((await report()).problem, /pass --serial/);
                    assert.deepEqual(world.lookedAt(), []);
                    assert.equal(pages.serial, undefined);

                    world.unplug('second');
                    assert.deepEqual((await report()).urls, [world.urlOf('first')]);
                    assert.notEqual(pages.serial, undefined);

                    world.unplug('first');
                    assert.deepEqual((await report()).urls, []);
                    world.plug('second');

                    const { urls, problem } = await report();

                    assert.deepEqual(urls, []);
                    assert.match(problem, /^Waiting for phone .*start it again/);

                    // Its own is back, and the other one is still there.
                    world.plug('first');
                    assert.deepEqual((await report()).urls, [world.urlOf('first')]);
                    assert.equal((await soon(look())).page.url, world.urlOf('first'));
                    assert.deepEqual([...new Set(world.lookedAt())], [world.ids.first]);
                }),
            );

            it(
                'a report knows its phone again over another connection',
                inWorld(async (world) => {
                    const { pages } = followIn(world);

                    world.plug('first');
                    await soon(pages.report());
                    world.moveToWifi();

                    const { targets } = await soon(pages.report());

                    assert.deepEqual(
                        targets.map(({ url }) => url),
                        [world.urlOf('first')],
                    );
                }),
            );

            it(
                'stops waiting when it is cancelled, before the first page and after it',
                inWorld(async (world) => {
                    const { look } = followIn(world);
                    const cancelled = async () => {
                        const stop = new AbortController();
                        const looking = look(stop.signal);

                        await sleep(10);
                        stop.abort(new Error('stopped'));
                        await assert.rejects(soon(looking), /stopped/);
                    };

                    await cancelled();
                    world.plug('first');
                    await soon(look());
                    world.unplug('first');
                    await cancelled();
                }),
            );

            it(
                'does what its capabilities say; the rest rejects with UnsupportedError',
                inWorld(async (world) => {
                    const { provider } = world;

                    world.plug('first');

                    const { page } = await soon(followIn(world).look());
                    const session = await provider.inspector.inspect(page);

                    assert.equal(session.platform, provider.platform);
                    await soon(session.evaluate('1 + 1'));
                    await agrees(provider, 'networkThrottle', () =>
                        session.setNetworkThrottle('slow-4g'),
                    );
                    await agrees(provider, 'cpuThrottle', () => session.setCpuThrottle(4));
                    await agrees(provider, 'memory', () => session.getMemoryUsageMb());
                    await agrees(provider, 'logs', () => session.attachTelemetry());
                    await agrees(provider, 'screenshot', () =>
                        session.captureScreen({ width: 10, height: 20 }),
                    );

                    session.close();
                    session.close();
                    await soon(session.closed);
                }),
            );
        });

        it(
            'pairing: gives the phone that discovery lists, or rejects with UnsupportedError',
            inWorld(async ({ provider, ids }) => {
                let paired: DeviceDescriptor | undefined;

                await agrees(provider, 'pairing', async () => {
                    paired = await provider.pairing.pair({
                        askCode: () => Promise.resolve('123456'),
                    });
                });
                if (!provider.capabilities.pairing) return;
                assert.equal(paired?.id, ids.first);
                assert.deepEqual(await provider.discovery.list(), [paired]);
            }),
        );

        it(
            'override: the app gets the local page for the stand until it is closed, once or twice',
            inWorld(async ({ provider, startOverride }) => {
                assert.equal(provider.capabilities.override, true, 'say how to test it without');

                const { running, ask } = await startOverride();

                assert.equal(await soon(ask('/cart')), 'local /cart');
                await running.close();
                await running.close();
                assert.equal(await soon(ask('/cart')), undefined);
            }),
        );
    });
};
