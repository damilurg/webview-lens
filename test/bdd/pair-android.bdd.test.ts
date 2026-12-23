// `devices` and `pair android` as a person runs them: the real CLI in its own process, with a script
// in the place of adb. The script answers as adb does and writes down how it was called.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const CLI_PATH = path.resolve(import.meta.dirname, '../../src/cli.ts');
const CODE = '482915';
const PAIRING = '192.168.1.86:37099';
const GUID = 'adb-R5CR30ABCDE-x7Kq2z';

const ADB = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const paired = path.join(__dirname, 'paired');
const say = (text) => process.stdout.write(text + '\\n');

fs.appendFileSync(path.join(__dirname, 'calls.txt'), args.join(' ') + '\\n');
if (args[0] === 'mdns') {
    say('List of discovered mdns services');
    say('${GUID}\\t_adb-tls-pairing._tcp\\t${PAIRING}');
}
if (args[0] === 'devices') {
    say('List of devices attached');
    if (fs.existsSync(paired)) say('${GUID}._adb-tls-connect._tcp device product:p model:Pixel_7 transport_id:3');
    say('');
}
if (args[0] === 'pair') {
    process.stdout.write('Enter pairing code: ');
    const code = fs.readFileSync(0, 'utf8').trim();
    if (code === '${CODE}') {
        fs.writeFileSync(paired, '');
        say('Successfully paired to ' + args[1] + ' [guid=${GUID}]');
    }
    if (code !== '${CODE}') say('Failed: Wrong password or connection was dropped.');
}
`;

const withAdb = (
    test: (
        run: (
            args: string[],
            input?: string,
        ) => { status: number | null; stdout: string; stderr: string },
        read: (file: string) => string,
    ) => void,
) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-pair-'));
    const adb = path.join(dir, 'adb.cjs');

    fs.writeFileSync(adb, ADB, { mode: 0o755 });
    try {
        test(
            (args, input = '') =>
                spawnSync(process.execPath, [CLI_PATH, ...args], {
                    cwd: dir,
                    encoding: 'utf8',
                    input,
                    env: { ...process.env, ADB: adb },
                }),
            (file) => fs.readFileSync(path.join(dir, file), 'utf8'),
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
};

// Windows starts no script by its first line; the parts are covered by test/adb-pair.test.ts there.
describe('Feature: a phone without a cable', { skip: process.platform === 'win32' }, () => {
    it('Given the pairing dialog on the phone, When `pair android` gets the code, Then the phone is connected and the code is in no argument, output or log', () => {
        withAdb((run, read) => {
            const result = run(['pair', 'android', '--log-file', 'run.jsonl'], `${CODE}\n`);

            assert.equal(result.status, 0, result.stderr);
            assert.match(result.stdout, /✓ Connected over Wi-Fi: Pixel 7/);
            assert.match(read('calls.txt'), new RegExp(`^pair ${PAIRING}$`, 'm'));
            for (const text of [
                result.stdout,
                result.stderr,
                read('calls.txt'),
                read('run.jsonl'),
            ]) {
                assert.doesNotMatch(text, new RegExp(CODE));
            }

            const list = run(['devices']);

            assert.equal(list.status, 0, list.stderr);
            assert.match(list.stdout, /✓ adb-R5CR30ABCDE-x7Kq2z\S+ {2}Android, Wi-Fi, Pixel 7/);

            const json = JSON.parse(run(['devices', '--json', '--platform', 'android']).stdout);

            assert.equal(json.ok, true);
            assert.equal(json.devices[0].transport, 'wifi');
        });
    });

    it('Given a wrong code, When adb still ends with code 0, Then `pair android` ends with 1 and says what to do', () => {
        withAdb((run) => {
            const result = run(['pair', 'android', PAIRING], '000000\n');

            assert.equal(result.status, 1);
            assert.match(result.stderr, /code did not match/);
            assert.doesNotMatch(result.stdout + result.stderr, /000000/);
        });
    });

    it('Given the code as an argument, When `pair` runs, Then it is refused before adb, and repeated nowhere', () => {
        withAdb((run, read) => {
            for (const args of [
                ['pair', 'android', PAIRING, CODE],
                ['pair', 'android', CODE],
                ['pair', CODE],
            ]) {
                const result = run([...args, '--log-file', 'run.jsonl'], `${CODE}\n`);

                assert.equal(result.status, 1, args.join(' '));
                assert.doesNotMatch(
                    result.stdout + result.stderr + read('run.jsonl'),
                    new RegExp(CODE),
                    args.join(' '),
                );
            }
            assert.throws(() => read('calls.txt'), /ENOENT/);
        });
    });

    it('Given no code (Ctrl+D), When `pair android` waits for it, Then it ends with a line, not a stack', () => {
        withAdb((run) => {
            const result = run(['pair', 'android', PAIRING]);

            assert.equal(result.status, 1);
            assert.match(result.stderr, /^No pairing code/);
        });
    });

    it('Given another platform, When `pair ios` runs, Then it says that only Android pairs by code', () => {
        withAdb((run) => {
            const result = run(['pair', 'ios']);

            assert.equal(result.status, 1);
            assert.match(result.stderr, /pair android/);
        });
    });
});
