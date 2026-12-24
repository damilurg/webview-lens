// `doctor` as a script sees it: the real CLI in its own process, its output and its exit code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createFakeAdb, createFakePhone } from '../helpers/fake-adb.ts';
import { createFakeWebView, freePort, listenOn, runCli } from '../helpers/fake-webview.ts';

const CLI_PATH = path.resolve(import.meta.dirname, '../../src/cli.ts');

describe('Feature: `doctor` tells a script whether something is wrong', () => {
    it('Given no adb, When doctor runs, Then it says so and how to get it, and ends with 1, with --json too', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-doctor-'));
        const { ADB, ANDROID_HOME, ANDROID_SDK_ROOT, Path, ...env } = process.env;
        const run = (...args: string[]) =>
            spawnSync(process.execPath, [CLI_PATH, 'doctor', '--platform', 'android', ...args], {
                cwd: dir,
                encoding: 'utf8',
                env: { ...env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, PATH: dir },
            });

        try {
            const text = run();

            assert.match(text.stdout, /^✗ adb not found, looked in: .*PATH/);
            assert.match(text.stdout, /Install Android platform-tools .* or set ADB=/);
            assert.equal(text.status, 1, text.stderr);

            const json = run('--json');
            const report = JSON.parse(json.stdout);

            assert.equal(report.ok, false);
            assert.match(report.checks[0].message, /Install Android platform-tools/);
            assert.equal(json.status, 1, json.stderr);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    // Windows starts no script by its first line; the parts are covered by the unit tests there.
    it(
        'Given a phone with the app open, When doctor runs, Then every line is ✓ and it ends with 0; without the phone, with 1',
        { skip: process.platform === 'win32' },
        async () => {
            const port = await freePort();
            const webView = createFakeWebView(port, []);
            const phone = createFakePhone();
            const adb = createFakeAdb({ phones: [phone] });
            const run = async () => {
                const command = await runCli(adb, ['doctor', '--port', `${port}`]);

                try {
                    await once(command.child, 'close');

                    return { code: command.child.exitCode, output: command.output() };
                } finally {
                    command.stop();
                }
            };

            await listenOn(webView.server, port);
            try {
                const without = await run();

                assert.match(without.output, /✗/);
                assert.equal(without.code, 1, without.output);

                adb.plug(phone);

                const ready = await run();

                assert.match(ready.output, /1 page\(s\)/);
                assert.doesNotMatch(ready.output, /✗/);
                assert.equal(ready.code, 0, ready.output);
                assert.deepEqual(adb.forwards(), [], 'the port is freed');
            } finally {
                webView.close();
            }
        },
    );
});
