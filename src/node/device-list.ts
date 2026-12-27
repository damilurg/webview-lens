// Every phone the computer sees, Android and iPhone in one list, with what to do about one that
// cannot be used yet.

import { errorMessage } from '../shared/utils.ts';
import {
    AdbNotFoundError,
    type AdbTransport,
    describeMissingAdb,
    type ListedAdbDevice,
    parseDeviceList,
    reconnectHint,
} from './adb.ts';
import { type AsyncAdbRunner, runAdbAsync } from './adb-async.ts';
import { describeIosDevices, listIosDevices } from './drivers/ios/usbmux.ts';
import type { Platform, PlatformSelection } from './drivers/types.ts';

export interface ListedDevice {
    /** What `--serial` takes. */
    id: string;
    platform: Platform;
    transport: AdbTransport;
    /** As adb names it; an iPhone is `connected`. */
    state: string;
    /** The other commands can talk to it. */
    ready: boolean;
    name?: string;
    /** What to do when it is not ready. */
    hint?: string;
}

export interface DeviceListReport {
    devices: readonly ListedDevice[];
    /** A platform that could not be asked: a missing tool or service. */
    problems: readonly { platform: Platform; message: string }[];
}

const androidHint = ({ state, serial }: ListedAdbDevice): string => {
    if (state === 'unauthorized') return 'confirm "Allow USB debugging" on its screen';
    if (state === 'no permissions') return 'add a udev rule for this phone, then reconnect it';
    if (state === 'authorizing' || state === 'connecting') return 'wait a few seconds';
    if (state !== 'offline') return 'start Android on it as usual';

    return reconnectHint(serial);
};

const listAndroid = async (run: AsyncAdbRunner): Promise<DeviceListReport> => {
    try {
        const devices = parseDeviceList(await run(['devices', '-l'])).map(
            (device): ListedDevice => {
                const { serial, state, transport, model } = device;
                const ready = state === 'device';

                return {
                    id: serial,
                    platform: 'android',
                    transport,
                    state,
                    ready,
                    ...(model ? { name: model } : {}),
                    ...(ready ? {} : { hint: androidHint(device) }),
                };
            },
        );

        return { devices, problems: [] };
    } catch (error) {
        const message =
            error instanceof AdbNotFoundError
                ? describeMissingAdb(error.checked)
                : `adb: ${errorMessage(error).split('\n')[0] ?? ''}`;

        return { devices: [], problems: [{ platform: 'android', message }] };
    }
};

const listIphones = async (list: typeof listIosDevices): Promise<DeviceListReport> => {
    const status = await list();

    if (!status.available) {
        const message = describeIosDevices(status) ?? 'usbmuxd is unavailable';

        return { devices: [], problems: [{ platform: 'ios', message }] };
    }

    // usbmuxd lists an iPhone on a cable and on Wi-Fi twice: the cable wins.
    const transports = new Map<string, AdbTransport>();

    for (const { udid, connectionType } of status.devices) {
        if (connectionType === 'USB') transports.set(udid, 'usb');
        if (!transports.has(udid)) transports.set(udid, 'wifi');
    }

    return {
        devices: [...transports].map(([id, transport]) => ({
            id,
            platform: 'ios',
            transport,
            state: 'connected',
            ready: true,
        })),
        problems: [],
    };
};

export interface ListAllDevicesOptions {
    platform?: PlatformSelection;
    runAdb?: AsyncAdbRunner;
    listIosDevices?: typeof listIosDevices;
}

/** Phones of the chosen platforms. A missing adb or usbmuxd is a problem in the report, not an error. */
export const listAllDevices = async ({
    platform = 'auto',
    runAdb: run = runAdbAsync,
    listIosDevices: listIos = listIosDevices,
}: ListAllDevicesOptions = {}): Promise<DeviceListReport> => {
    const none: DeviceListReport = { devices: [], problems: [] };
    const android = platform === 'ios' ? none : await listAndroid(run);
    const ios = platform === 'android' ? none : await listIphones(listIos);

    return {
        devices: [...android.devices, ...ios.devices],
        problems: [...android.problems, ...ios.problems],
    };
};
