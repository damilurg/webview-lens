// `devices`: the phones this computer sees, over a cable or Wi-Fi, and what to pass to --serial.

import {
    type DeviceListReport,
    listAllDevices,
    type ListedDevice,
} from '../../node/device-list.ts';
import type { CliContext } from '../context.ts';
import { devicesJson } from '../json.ts';
import { terminal } from '../output.ts';

const PLATFORM = { android: 'Android', ios: 'iPhone' } as const;
const TRANSPORT = { usb: 'USB', wifi: 'Wi-Fi', emulator: 'emulator' } as const;

const deviceLine = ({ id, platform, transport, state, ready, name, hint }: ListedDevice): string =>
    [
        `${ready ? '✓' : '✗'} ${id}  ${[
            PLATFORM[platform],
            TRANSPORT[transport],
            ...(name ? [name] : []),
            ...(ready ? [] : [state]),
        ].join(', ')}`,
        ...(hint ? [hint] : []),
    ].join(': ');

/** The report as the terminal shows it. */
export const deviceLines = ({ devices, problems }: DeviceListReport): string[] => {
    if (devices.length === 0) {
        return [
            'No phone found. Connect it with a cable (Android: with USB debugging on)',
            'or, for Android 11+ on the same Wi-Fi, run: webview-lens pair android',
            ...problems.map(({ message }) => `✗ ${message}`),
        ];
    }

    const several = (['android', 'ios'] as const).some(
        (platform) =>
            devices.filter((device) => device.ready && device.platform === platform).length > 1,
    );

    return [
        ...devices.map(deviceLine),
        ...(several
            ? ['Several phones can be used: pass --serial "<id>" to the other commands']
            : []),
    ];
};

export const devices = async ({ values, cfg }: CliContext): Promise<void> => {
    // The flag only: a project config for one platform must not hide the other phones.
    const platform = values.platform === undefined ? 'auto' : (cfg.platform ?? 'auto');
    const report = await listAllDevices({ platform });

    if (values.json) return terminal.json(devicesJson(report));
    deviceLines(report).forEach((line) => terminal.line(line));
};
