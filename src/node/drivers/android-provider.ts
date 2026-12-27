// Android behind the ports: adb for the phone, the DevTools protocol for the page.

import type { Capabilities, DeviceDescriptor } from '../../core/device.ts';
import { type CablePhone, createCableLink } from '../adb-cable.ts';
import { phoneId } from '../adb-identity.ts';
import { pairAndroid } from '../adb-pair.ts';
import { type Adb, processAdb } from '../adb-async.ts';
import { listPages } from '../cdp.ts';
import { listAllDevices, type ListedDevice } from '../device-list.ts';
import { waitForPageWithAdb } from '../device.ts';
import { type OverrideOptions, type OverrideSession, startOverride } from '../override.ts';
import { createAndroidDriver, pageToTarget } from './android.ts';
import { completeSession } from './complete-session.ts';
import { createHints, reportOfUnknownPhone, reportWithoutPhone } from './phone-report.ts';
import type { DeviceProvider, OverridePort } from './ports.ts';
import type { DeviceDriver, TargetPredicate } from './types.ts';
import { waitForVisibleTarget } from './visible-target.ts';

const IDENTITY = { provider: 'adb', platform: 'android' } as const;

const CAPABILITIES: Capabilities = {
    pairing: true,
    override: true,
    networkThrottle: true,
    cpuThrottle: true,
    memory: true,
    logs: true,
    screenshot: true,
};

/** adb can go on listing a phone that is gone, and a call to it hangs. */
const ID_TIMEOUT_MS = 5000;

export interface AndroidProvider extends DeviceProvider {
    readonly override: OverridePort<OverrideOptions, OverrideSession>;
}

export interface AndroidProviderDeps {
    driver?: DeviceDriver;
    adb?: Adb;
    listPages?: typeof listPages;
    pairAndroid?: typeof pairAndroid;
}

export const createAndroidProvider = ({
    driver = createAndroidDriver(),
    adb = processAdb,
    listPages: listPagesFn = listPages,
    pairAndroid: pairFn = pairAndroid,
}: AndroidProviderDeps = {}): AndroidProvider => {
    const impatient: Adb = {
        ...adb,
        run: (args, { signal } = {}) => {
            const limit = AbortSignal.timeout(ID_TIMEOUT_MS);

            return adb.run(args, { signal: signal ? AbortSignal.any([signal, limit]) : limit });
        },
    };
    const describe = async (
        { id: address, transport, ready, name }: Omit<ListedDevice, 'platform' | 'state'>,
        signal: AbortSignal,
    ): Promise<DeviceDescriptor> => {
        const id = ready ? await phoneId(address, impatient, signal) : undefined;

        return {
            ...IDENTITY,
            ...(id === undefined ? {} : { id }),
            address,
            runtime: transport === 'emulator' ? 'emulator' : 'physical',
            transport: transport === 'emulator' ? 'local' : transport,
            ready,
            ...(name === undefined ? {} : { name }),
            capabilities: CAPABILITIES,
        };
    };

    return {
        name: IDENTITY.provider,
        platform: IDENTITY.platform,
        capabilities: CAPABILITIES,
        discovery: {
            list: async (signal = new AbortController().signal) => {
                const { devices } = await listAllDevices({
                    platform: 'android',
                    runAdb: (args) => adb.run(args, { signal }),
                });

                signal.throwIfAborted();

                return Promise.all(devices.map((device) => describe(device, signal)));
            },
        },
        pairing: {
            pair: async (options) => {
                const { serial, transport, model } = await pairFn(options);

                return describe(
                    { id: serial, transport, ready: true, ...(model ? { name: model } : {}) },
                    new AbortController().signal,
                );
            },
        },
        inspector: {
            follow: ({
                matches,
                onScreen = true,
                port = '9223',
                serial: given,
                app,
                log = () => undefined,
                intervalMs,
            }) => {
                const pace = intervalMs === undefined ? {} : { intervalMs };
                const hints = createHints(log);
                const link = createCableLink({
                    ...(given ? { serial: given } : {}),
                    adb,
                    log: hints.log,
                    ...pace,
                });
                let serial: string | undefined;
                let phone: CablePhone | undefined;

                return {
                    get serial() {
                        return serial;
                    },
                    findDevice: async ({ signal }) => (phone = await link.connect(signal)),
                    findPage: async (_device, { signal }) => {
                        const waitForTarget = async (predicate: TargetPredicate) =>
                            pageToTarget(
                                await waitForPageWithAdb(
                                    port,
                                    (page) => predicate(pageToTarget(page)),
                                    {
                                        ...(phone?.serial ? { serial: phone.serial } : {}),
                                        ...(app ? { app } : {}),
                                        ...pace,
                                        adb: phone?.adb ?? adb,
                                        listPages: listPagesFn,
                                        signal,
                                        // What blocks the page no longer matters once the phone is gone.
                                        log: (line) => {
                                            if (!signal.aborted) log(line);
                                        },
                                    },
                                ),
                            );
                        const page = onScreen
                            ? await waitForVisibleTarget({ ...driver, waitForTarget }, matches, {
                                  port,
                              })
                            : await waitForTarget(matches);
                        const kept = await link.keep(port, signal);

                        ({ serial } = kept);

                        return { page, device: kept.id };
                    },
                    report: async () => {
                        const found = await hints.once(link.connect);

                        if (typeof found === 'string') {
                            return reportWithoutPhone(IDENTITY.platform, found);
                        }

                        const report = await driver.doctor({
                            port,
                            ...(found.serial ? { serial: found.serial } : {}),
                            ...(app ? { app } : {}),
                        });

                        if (report.targets.length === 0) return report;

                        // Unplugged since then, it has no forward, and nothing tells which one it was.
                        const kept = await hints.once((signal) => link.keep(port, signal));

                        if (typeof kept === 'string' || kept.serial === undefined) {
                            return reportOfUnknownPhone(report);
                        }
                        ({ serial } = kept);

                        return report;
                    },
                };
            },
            inspect: async (target) =>
                completeSession(await driver.connectInspector(target), IDENTITY),
        },
        override: { start: startOverride },
    };
};
