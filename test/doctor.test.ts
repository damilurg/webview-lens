import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { doctor, isConnectionBlocked, otherPlatformLine } from '../src/cli/commands/setup.ts';
import { buildCliContext, parseCliArgs } from '../src/cli/context.ts';
import { terminal } from '../src/cli/output.ts';
import { createAndroidDriver } from '../src/node/drivers/android.ts';
import type { DeviceDriver, DoctorCheck, InspectableTarget } from '../src/node/drivers/types.ts';

const PASS: DoctorCheck = { ok: true, message: 'fine' };
const FAIL: DoctorCheck = { ok: false, message: 'not fine' };
const PAGE: InspectableTarget = {
    id: '1',
    platform: 'ios',
    type: 'page',
    url: 'https://stand.example.test/',
    title: '',
    debuggerUrl: 'ws://localhost:9222/devtools/page/1',
};
const NO_ADB = { adb: undefined, checked: ['PATH', '/home/me/Downloads (platform-tools)'] };
const WITH_ADB = { adb: '/usr/bin/adb', checked: [] };

describe('doctor: what counts as blocked, and so ends with code 1', () => {
    it('Android: any failed check, a locked screen with a page behind it too', () => {
        const blocked = (checks: DoctorCheck[], targets: InspectableTarget[] = []) =>
            isConnectionBlocked({ platform: 'android', checks, targets });

        assert.equal(blocked([PASS, PASS], [PAGE]), false);
        assert.equal(blocked([PASS, FAIL]), true);
        assert.equal(blocked([PASS, FAIL], [PAGE]), true);
        assert.equal(blocked([]), true, 'nothing checked is not a pass');
    });

    it('iPhone: a page that was found is a connection, what is left concerns `dev` over Wi-Fi', () => {
        const blocked = (checks: DoctorCheck[], targets: InspectableTarget[] = []) =>
            isConnectionBlocked({ platform: 'ios', checks, targets });

        assert.equal(blocked([PASS], [PAGE]), false);
        assert.equal(blocked([PASS, FAIL], [PAGE]), false);
        assert.equal(blocked([PASS, FAIL]), true);
        assert.equal(blocked([]), true);
    });
});

describe('doctor without --platform: a word about the phone it did not check', () => {
    it('an iPhone was found and adb is missing: said, with what to install, and that an iPhone needs none', () => {
        const line = otherPlatformLine('auto', 'ios', NO_ADB) ?? '';

        assert.match(line, /Android was not checked/);
        assert.match(line, /adb not found, looked in: PATH; .*Downloads/);
        assert.match(line, /Install Android platform-tools/);
        assert.match(line, /an iPhone does not need it/);
        assert.doesNotMatch(line, /✗/);
    });

    it('no phone and no adb: says how to check for an iPhone', () => {
        assert.match(
            otherPlatformLine('auto', 'android', NO_ADB) ?? '',
            /iPhone.*doctor --platform ios/,
        );
    });

    it('nothing when adb is there, or the platform was chosen', () => {
        assert.equal(otherPlatformLine('auto', 'ios', WITH_ADB), undefined);
        assert.equal(otherPlatformLine('auto', 'android', WITH_ADB), undefined);
        assert.equal(otherPlatformLine('ios', 'ios', NO_ADB), undefined);
        assert.equal(otherPlatformLine('android', 'android', NO_ADB), undefined);
    });
});

describe('doctor on a computer with an iPhone and no Android tools', () => {
    const iphone = (checks: DoctorCheck[], targets: InspectableTarget[]): DeviceDriver => ({
        ...createAndroidDriver(),
        platform: 'ios',
        doctor: async () => ({ platform: 'ios', checks, targets }),
    });
    /** The command with this driver: what it wrote, and the code the process would end with. */
    const run = async (argv: string[], driver: DeviceDriver) => {
        const before = process.exitCode;
        const stdout: string[] = [];
        const stderr: string[] = [];
        const mocks = [
            mock.method(terminal, 'line', (text = '') => void stdout.push(text)),
            mock.method(
                terminal,
                'json',
                (value: object) => void stdout.push(JSON.stringify(value)),
            ),
            mock.method(terminal, 'error', (text: string) => void stderr.push(text)),
        ];

        try {
            process.exitCode = undefined;

            const { values } = parseCliArgs(argv);
            const ctx = buildCliContext('doctor', [], values, {});

            await doctor({ ...ctx, selectDriver: async () => driver }, () => NO_ADB);

            return { stdout, stderr, code: process.exitCode ?? 0 };
        } finally {
            process.exitCode = before;
            for (const one of mocks) one.mock.restore();
        }
    };

    it('is not broken: code 0, adb is mentioned without ✗', async () => {
        const { stdout, code } = await run(['doctor'], iphone([PASS], [PAGE]));

        assert.equal(code, 0);
        assert.match(stdout.join('\n'), /adb not found/);
        assert.doesNotMatch(stdout.join('\n'), /✗/);
    });

    it('with --json the word about adb goes to stderr, and the document stays as it was', async () => {
        const { stdout, stderr, code } = await run(['doctor', '--json'], iphone([PASS], [PAGE]));

        assert.equal(code, 0);
        assert.equal(stdout.length, 1);
        assert.equal(JSON.parse(stdout[0] ?? '').ok, true);
        assert.doesNotMatch(stdout[0] ?? '', /adb/);
        assert.match(stderr.join('\n'), /adb not found/);
    });

    it('no page found: code 1, with --json too', async () => {
        assert.equal((await run(['doctor'], iphone([PASS, FAIL], []))).code, 1);
        assert.equal((await run(['doctor', '--json'], iphone([PASS, FAIL], []))).code, 1);
    });

    it('no Wi-Fi, but the page is there over USB: ✗ on that line, code 0', async () => {
        const { stdout, code } = await run(['doctor'], iphone([PASS, FAIL], [PAGE]));

        assert.match(stdout.join('\n'), /✗ not fine/);
        assert.equal(code, 0);
    });
});
