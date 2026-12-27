import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { findIwdp, iwdpInstallDirs, iwdpInstallHint } from '../src/node/drivers/ios/iwdp.ts';
import {
    buildListDevicesPlist,
    decodeUsbmuxPackets,
    describeIosDevices,
    encodeUsbmuxPacket,
    parseListDevicesPlist,
    usbmuxAddress,
} from '../src/node/drivers/ios/usbmux.ts';

describe('usbmuxd binary framing & plist parsing', () => {
    it('encodes and decodes packets across fragmented and concatenated chunks', () => {
        const xml1 = buildListDevicesPlist();
        const xml2 = '<plist><dict><key>MessageType</key><string>Result</string></dict></plist>';
        const combined = Buffer.concat([encodeUsbmuxPacket(xml1, 1), encodeUsbmuxPacket(xml2, 2)]);

        // Split right in the middle of the first packet.
        const firstHalf = combined.subarray(0, 24);
        const secondHalf = combined.subarray(24);

        const step1 = decodeUsbmuxPackets(firstHalf);

        assert.equal(step1.packets.length, 0);
        assert.equal(step1.remainder.length, 24);

        const step2 = decodeUsbmuxPackets(Buffer.concat([step1.remainder, secondHalf]));

        assert.equal(step2.packets.length, 2);
        assert.equal(step2.remainder.length, 0);
        assert.equal(step2.packets[0]?.tag, 1);
        assert.equal(step2.packets[0]?.payload, xml1);
        assert.equal(step2.packets[1]?.tag, 2);
        assert.equal(step2.packets[1]?.payload, xml2);
    });

    it('parses USB and Network devices from a ListDevices XML plist response', () => {
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
        <plist version="1.0">
        <dict>
            <key>DeviceList</key>
            <array>
                <dict>
                    <key>DeviceID</key><integer>7</integer>
                    <key>MessageType</key><string>Attached</string>
                    <key>Properties</key>
                    <dict>
                        <key>ConnectionType</key><string>USB</string>
                        <key>DeviceID</key><integer>7</integer>
                        <key>ProductID</key><integer>4776</integer>
                        <key>SerialNumber</key><string>00008110-ABCDEF123456</string>
                    </dict>
                </dict>
            </array>
        </dict>
        </plist>`;

        assert.deepEqual(parseListDevicesPlist(xml), [
            {
                deviceId: 7,
                udid: '00008110-ABCDEF123456',
                connectionType: 'USB',
                productId: 4776,
            },
        ]);
    });

    it('uses unix socket on macOS/Linux and TCP 127.0.0.1:27015 on Windows', () => {
        assert.deepEqual(usbmuxAddress('darwin'), { path: '/var/run/usbmuxd' });
        assert.deepEqual(usbmuxAddress('linux'), { path: '/var/run/usbmuxd' });
        assert.deepEqual(usbmuxAddress('win32'), { host: '127.0.0.1', port: 27015 });
    });

    it('describes missing service, empty device list, multiple devices and specific UDID', () => {
        assert.match(
            describeIosDevices({ available: false, devices: [] }, undefined, 'win32') ?? '',
            /Apple Devices|iTunes/,
        );
        assert.match(
            describeIosDevices({ available: true, devices: [] }, undefined, 'darwin') ?? '',
            /Trust This Computer/,
        );
        assert.equal(
            describeIosDevices({
                available: true,
                devices: [{ deviceId: 1, udid: 'u1', connectionType: 'USB' }],
            }),
            null,
        );
        assert.match(
            describeIosDevices({
                available: true,
                devices: [
                    { deviceId: 1, udid: 'u1', connectionType: 'USB' },
                    { deviceId: 2, udid: 'u2', connectionType: 'USB' },
                ],
            }) ?? '',
            /--serial/,
        );
        assert.equal(
            describeIosDevices(
                {
                    available: true,
                    devices: [
                        { deviceId: 1, udid: 'u1', connectionType: 'USB' },
                        { deviceId: 2, udid: 'u2', connectionType: 'USB' },
                    ],
                },
                'u2',
            ),
            null,
        );
    });
});

describe('findIwdp', () => {
    it('prefers IWDP env variable and falls back to PATH / Downloads', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-iwdp-'));
        const binDir = path.join(home, 'Downloads', 'iwdp-win');

        fs.mkdirSync(binDir, { recursive: true });
        const exe = path.join(binDir, 'ios_webkit_debug_proxy.exe');

        fs.writeFileSync(exe, '');

        assert.equal(findIwdp({ env: { PATH: '' }, home, platform: 'win32' }).iwdp, exe);
        assert.equal(findIwdp({ env: { IWDP: exe, PATH: '' }, home, platform: 'win32' }).iwdp, exe);
    });
});

describe('usbmux device list (found on iOS 26.6)', () => {
    it('counts an iPhone seen over USB and Wi-Fi once', () => {
        const udid = '00008150-00086C513621401C';

        assert.equal(
            describeIosDevices(
                {
                    available: true,
                    devices: [
                        { deviceId: 1, udid, connectionType: 'USB' },
                        { deviceId: 2, udid, connectionType: 'USB' },
                        { deviceId: 3, udid, connectionType: 'Network' },
                    ],
                },
                undefined,
                'darwin',
            ),
            null,
        );
    });
});

// usbmuxd on Linux (libimobiledevice/usbmuxd): udev starts it when an iPhone is plugged in and it
// exits with the last one; client.c always says ConnectionType "USB". Written from its source, not
// recorded: no iPhone has been connected to a Linux computer yet.
describe('iPhone on Linux', () => {
    const down = { available: false, devices: [], error: 'ENOENT' };

    it('no usbmuxd: says that it starts with the iPhone and how to install it', () => {
        const message = describeIosDevices(down, undefined, 'linux') ?? '';

        assert.match(message, /ENOENT/);
        assert.match(message, /starts when an iPhone is plugged in/);
        assert.match(message, /apt install usbmuxd/);
        assert.doesNotMatch(describeIosDevices(down, undefined, 'darwin') ?? '', /apt|plugged in/);
    });

    it('reads the device list in the form usbmuxd writes it, tabs and ConnectionSpeed included', () => {
        const entry = [
            '\t\t<dict>',
            '\t\t\t<key>MessageType</key>',
            '\t\t\t<string>Attached</string>',
            '\t\t\t<key>DeviceID</key>',
            '\t\t\t<integer>1</integer>',
            '\t\t\t<key>Properties</key>',
            '\t\t\t<dict>',
            '\t\t\t\t<key>ConnectionSpeed</key>',
            '\t\t\t\t<integer>480000000</integer>',
            '\t\t\t\t<key>ConnectionType</key>',
            '\t\t\t\t<string>USB</string>',
            '\t\t\t\t<key>DeviceID</key>',
            '\t\t\t\t<integer>1</integer>',
            '\t\t\t\t<key>LocationID</key>',
            '\t\t\t\t<integer>65540</integer>',
            '\t\t\t\t<key>ProductID</key>',
            '\t\t\t\t<integer>4776</integer>',
            '\t\t\t\t<key>SerialNumber</key>',
            '\t\t\t\t<string>00008150-000000000000001C</string>',
            '\t\t\t</dict>',
            '\t\t</dict>',
        ];
        const reply = (list: string[]) =>
            ['<plist version="1.0">', '<dict>', '\t<key>DeviceList</key>', ...list, '</dict>'].join(
                '\n',
            );

        assert.deepEqual(
            parseListDevicesPlist(reply(['\t<array>', ...entry, '\t</array>', '</plist>'])),
            [
                {
                    deviceId: 1,
                    udid: '00008150-000000000000001C',
                    connectionType: 'USB',
                    productId: 4776,
                },
            ],
        );
        assert.deepEqual(parseListDevicesPlist(reply(['\t<array/>', '</plist>'])), []);
    });

    it('looks for the proxy where Homebrew puts it on Linux', () => {
        assert.ok(iwdpInstallDirs('linux', '/home/me').includes('/home/linuxbrew/.linuxbrew/bin'));
        assert.ok(iwdpInstallDirs('darwin', '/Users/me').includes('/opt/homebrew/bin'));
    });

    it('says how to install the proxy on each system', () => {
        assert.match(iwdpInstallHint('linux'), /brew install.*from source/);
        assert.match(iwdpInstallHint('darwin'), /^brew install ios-webkit-debug-proxy$/);
        // The package is not in the bucket Scoop starts with.
        assert.match(
            iwdpInstallHint('win32'),
            /scoop bucket add extras.*scoop install ios-webkit-debug-proxy/,
        );
    });
});
