import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { deviceLines } from '../src/cli/commands/devices.ts';
import { devicesJson } from '../src/cli/json.ts';
import { AdbNotFoundError } from '../src/node/adb.ts';
import { listAllDevices } from '../src/node/device-list.ts';

const adbList = (...lines: string[]) => ['List of devices attached', ...lines, '', ''].join('\n');
const USB =
    'R5CR30ABCDE            device usb:1-1 product:begonia model:Redmi_Note_8_Pro transport_id:1';
const noIphones = () => Promise.resolve({ available: true, devices: [] });
const noUsbmuxd = () => Promise.resolve({ available: false, devices: [], error: 'ENOENT' });

describe('listAllDevices', () => {
    it('Android and iPhone in one list: how each is connected and whether it can be used', async () => {
        const report = await listAllDevices({
            runAdb: () =>
                adbList(
                    USB,
                    '192.168.1.86:41235     offline transport_id:2',
                    'emulator-5554 device',
                ),
            listIosDevices: () =>
                Promise.resolve({
                    available: true,
                    devices: [
                        { deviceId: 1, udid: '00008150-A', connectionType: 'Network' },
                        { deviceId: 2, udid: '00008150-A', connectionType: 'USB' },
                        { deviceId: 3, udid: '00008150-B', connectionType: 'Network' },
                    ],
                }),
        });

        assert.deepEqual(report.problems, []);
        assert.deepEqual(
            report.devices.map(({ id, platform, transport, state, ready }) => [
                id,
                platform,
                transport,
                state,
                ready,
            ]),
            [
                ['R5CR30ABCDE', 'android', 'usb', 'device', true],
                ['192.168.1.86:41235', 'android', 'wifi', 'offline', false],
                ['emulator-5554', 'android', 'emulator', 'device', true],
                ['00008150-A', 'ios', 'usb', 'connected', true],
                ['00008150-B', 'ios', 'wifi', 'connected', true],
            ],
        );
        assert.equal(report.devices[0]?.name, 'Redmi Note 8 Pro');
    });

    it('what to do depends on how the phone is connected', async () => {
        const { devices } = await listAllDevices({
            runAdb: () =>
                adbList(
                    'A offline usb:1-1 transport_id:1',
                    'adb-B-x._adb-tls-connect._tcp offline transport_id:2',
                    'C unauthorized usb:1-2 transport_id:3',
                    'D no permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html] usb:1-3 transport_id:4',
                    'E recovery usb:1-4 transport_id:5',
                ),
            listIosDevices: noIphones,
        });
        const [usb, wifi, unauthorized, permissions, recovery] = devices.map(({ hint }) => hint);

        assert.match(usb ?? '', /cable/);
        assert.match(wifi ?? '', /Wireless debugging/);
        assert.doesNotMatch(wifi ?? '', /cable/);
        assert.match(unauthorized ?? '', /Allow USB debugging/);
        assert.match(permissions ?? '', /udev/);
        assert.match(recovery ?? '', /Android/);
        assert.equal(
            devices.some(({ ready }) => ready),
            false,
        );
    });

    it('no adb, no usbmuxd: both are named, nothing throws', async () => {
        const { devices, problems } = await listAllDevices({
            runAdb: () => {
                throw new AdbNotFoundError(['PATH']);
            },
            listIosDevices: noUsbmuxd,
        });

        assert.deepEqual(devices, []);
        assert.deepEqual(
            problems.map(({ platform }) => platform),
            ['android', 'ios'],
        );
        assert.match(problems[0]?.message ?? '', /adb not found.*PATH.*platform-tools/);
    });

    it('--platform asks only that side', async () => {
        const never = () => {
            throw new Error('must not be called');
        };

        assert.deepEqual(
            await listAllDevices({ platform: 'ios', runAdb: never, listIosDevices: noIphones }),
            { devices: [], problems: [] },
        );
        assert.equal(
            (
                await listAllDevices({
                    platform: 'android',
                    runAdb: () => adbList(USB),
                    listIosDevices: never,
                })
            ).devices.length,
            1,
        );
    });
});

describe('webview-lens devices', () => {
    const phone = {
        id: 'R5CR30ABCDE',
        platform: 'android',
        transport: 'usb',
        state: 'device',
        ready: true,
        name: 'Redmi Note 8 Pro',
    } as const;
    const wifi = {
        id: 'adb-R5CR30ABCDE-x7Kq2z (2)._adb-tls-connect._tcp',
        platform: 'android',
        transport: 'wifi',
        state: 'offline',
        ready: false,
        hint: 'turn it on',
    } as const;

    it('one line per device: usable or not, how connected, what to do', () => {
        const lines = deviceLines({ devices: [phone, wifi], problems: [] });

        assert.equal(lines[0], '✓ R5CR30ABCDE  Android, USB, Redmi Note 8 Pro');
        assert.equal(lines[1], `✗ ${wifi.id}  Android, Wi-Fi, offline: turn it on`);
        assert.equal(lines.length, 2);
    });

    it('several usable phones of one platform: how to choose', () => {
        const other = { ...wifi, state: 'device', ready: true };

        assert.match(
            deviceLines({ devices: [phone, other], problems: [] }).at(-1) ?? '',
            /--serial/,
        );
        assert.doesNotMatch(
            deviceLines({ devices: [phone, { ...phone, platform: 'ios' }], problems: [] }).join(
                '\n',
            ),
            /--serial/,
        );
    });

    it('nothing connected: cable and Wi-Fi are both named, and what is missing', () => {
        const text = deviceLines({
            devices: [],
            problems: [{ platform: 'android', message: 'adb not found' }],
        }).join('\n');

        assert.match(text, /No phone found/);
        assert.match(text, /pair android/);
        assert.match(text, /adb not found/);
    });

    it('a missing tool of the other platform is not a problem while a phone is there', () => {
        const problems = [{ platform: 'ios', message: 'usbmuxd is unavailable' }] as const;

        assert.doesNotMatch(deviceLines({ devices: [phone], problems }).join('\n'), /usbmuxd/);
    });

    it('--json: ok when a phone can be used', () => {
        const report = devicesJson({ devices: [phone, wifi], problems: [] });

        assert.equal(report.schemaVersion, 1);
        assert.equal(report.command, 'devices');
        assert.equal(report.ok, true);
        assert.deepEqual(report.devices, [phone, wifi]);
        assert.equal(devicesJson({ devices: [wifi], problems: [] }).ok, false);
    });
});
