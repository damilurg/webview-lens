// iOS behind the ports: usbmuxd for the phone, ios_webkit_debug_proxy for the page, a proxy of our
// own for the override.

import { type Capabilities, UnsupportedError } from '../../../core/device.ts';
import { pause } from '../../../core/scope.ts';
import { waitingForPhone } from '../../adb-identity.ts';
import { listAllDevices } from '../../device-list.ts';
import { completeSession } from '../complete-session.ts';
import type { DeviceProvider, OverridePort } from '../ports.ts';
import type { DeviceDriver } from '../types.ts';
import { waitForVisibleTarget } from '../visible-target.ts';
import { createIosDriver, isSameUdid } from './index.ts';
import { listIwdpDevices } from './iwdp.ts';
import type { IosMitmProxy, IosMitmProxyOptions } from './mitm-proxy.ts';
import { describeIosDevices, listIosDevices } from './usbmux.ts';

const IDENTITY = { provider: 'usbmux', platform: 'ios' } as const;

const CAPABILITIES: Capabilities = {
    pairing: false,
    override: true,
    networkThrottle: false,
    cpuThrottle: false,
    memory: false,
    logs: true,
    screenshot: true,
};

export interface IosProvider extends DeviceProvider {
    readonly override: OverridePort<IosMitmProxyOptions, IosMitmProxy>;
}

export interface IosProviderDeps {
    /** Given by who composes the provider: it decides which devices the proxy lets in. */
    startProxy: (options: IosMitmProxyOptions) => Promise<IosMitmProxy>;
    driver?: DeviceDriver;
    listIosDevices?: typeof listIosDevices;
    listIwdpDevices?: typeof listIwdpDevices;
}

/** The port in an address of ios_webkit_debug_proxy: it has one for each iPhone. */
const portOf = (address: string): string | undefined => address.match(/:(\d+)(?:\/|$)/)?.[1];

export const createIosProvider = ({
    startProxy,
    driver = createIosDriver(),
    listIosDevices: listDevices = listIosDevices,
    listIwdpDevices: listProxied = listIwdpDevices,
}: IosProviderDeps): IosProvider => ({
    name: IDENTITY.provider,
    platform: IDENTITY.platform,
    capabilities: CAPABILITIES,
    discovery: {
        list: async (signal) => {
            const { devices } = await listAllDevices({
                platform: 'ios',
                listIosDevices: listDevices,
            });

            signal?.throwIfAborted();

            return devices.map(({ id, transport, ready }) => ({
                ...IDENTITY,
                id,
                address: id,
                runtime: 'physical',
                transport: transport === 'emulator' ? 'local' : transport,
                ready,
                capabilities: CAPABILITIES,
            }));
        },
    },
    pairing: {
        pair: () =>
            Promise.reject(
                new UnsupportedError(
                    'pairing',
                    IDENTITY,
                    'An iPhone does not pair by code: connect it with a cable',
                ),
            ),
    },
    inspector: {
        follow: ({
            matches,
            onScreen = true,
            serial: given,
            log = () => undefined,
            intervalMs = 2000,
            ...options
        }) => {
            let serial = given;

            return {
                get serial() {
                    return serial;
                },
                findDevice: async ({ signal }) => {
                    let lastHint = '';

                    for (;;) {
                        const id = serial;

                        // Nothing to wait for before the first page; --serial is the driver's to explain.
                        if (id === undefined || given !== undefined) return { id };

                        const status = await listDevices();
                        const udids = [...new Set(status.devices.map(({ udid }) => udid))];

                        signal.throwIfAborted();
                        // Without usbmuxd there is nobody to ask, and the driver says what is wrong.
                        if (!status.available || udids.some((udid) => isSameUdid(udid, id))) {
                            return { id };
                        }

                        const hint =
                            udids.length > 0
                                ? waitingForPhone(id, udids)
                                : (describeIosDevices(status) ?? '');

                        if (hint !== lastHint) log(`… ${hint}`);
                        lastHint = hint;
                        await pause(intervalMs, signal);
                    }
                },
                findPage: async (_device, { signal }) => {
                    const target = {
                        ...options,
                        ...(serial ? { serial } : {}),
                        log,
                        intervalMs,
                        signal,
                    };
                    const page = onScreen
                        ? await waitForVisibleTarget(driver, matches, target)
                        : await driver.waitForTarget(matches, target);

                    serial ??= (await listProxied())?.find(
                        ({ url }) => portOf(url) === portOf(page.debuggerUrl),
                    )?.deviceId;

                    return { page, device: serial };
                },
            };
        },
        inspect: async (target) => completeSession(await driver.connectInspector(target), IDENTITY),
    },
    override: { start: startProxy },
});
