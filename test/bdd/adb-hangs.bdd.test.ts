// A phone that is gone while adb still lists it: every call to it hangs, as recorded from adb 34.0.4
// (see test/helpers/fake-adb.ts). The real CLI in its own process, a script in the place of adb.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { sleep } from '../../src/shared/utils.ts';

const CLI_PATH = path.resolve(import.meta.dirname, '../../src/cli.ts');

const ADB = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);

if (args[0] === 'devices') process.stdout.write('List of devices attached\\nR5CR30ABCDE\\tdevice\\n');
if (args.includes('shell')) {
    fs.appendFileSync(path.join(__dirname, 'hanging.txt'), process.pid + '\\n');
    setInterval(() => {}, 1000);
}
`;

const freePort = async (): Promise<number> => {
    const server = net.createServer().listen(0, 'localhost');

    await once(server, 'listening');

    const { port } = server.address() as AddressInfo;

    server.close();
    await once(server, 'close');

    return port;
};

const isAlive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};

// Windows starts no script by its first line; the parts are covered by test/adb-async.test.ts there.
describe(
    'Feature: adb waits for a phone that is gone',
    { skip: process.platform === 'win32' },
    () => {
        it('Given an adb call that hangs, When the DevTools address is opened and the command is stopped, Then both work at once and no adb is left behind', async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-hang-'));
            const adb = path.join(dir, 'adb.cjs');
            const calls = path.join(dir, 'hanging.txt');
            const linkPort = await freePort();

            fs.writeFileSync(adb, ADB, { mode: 0o755 });

            const child = spawn(
                process.execPath,
                [
                    ...[CLI_PATH, 'devtools', '--platform', 'android'],
                    ...['--port', String(await freePort()), '--link-port', String(linkPort)],
                ],
                { cwd: dir, env: { ...process.env, ADB: adb } },
            );
            let output = '';

            child.stdout.on('data', (chunk) => (output += chunk));
            child.stderr.on('data', (chunk) => (output += chunk));

            try {
                const deadline = Date.now() + 10_000;

                while (!fs.existsSync(calls)) {
                    if (Date.now() > deadline) throw new Error(`No adb call. Output:\n${output}`);
                    await sleep(20);
                }

                const response = await fetch(`http://localhost:${linkPort}/`, {
                    signal: AbortSignal.timeout(5000),
                });

                assert.match(await response.text(), /No WebView page yet/);

                const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });

                // To this process alone, as a supervisor does it: Ctrl+C would reach adb by itself.
                child.kill('SIGTERM');
                await exited;
                assert.equal(child.exitCode, 0, output);

                const pids = fs.readFileSync(calls, 'utf8').trim().split('\n').map(Number);

                // Killed at once; the system may take a moment to clear it away.
                const cleared = Date.now() + 5000;

                while (pids.some(isAlive) && Date.now() < cleared) await sleep(20);
                assert.deepEqual(pids.filter(isAlive), []);
            } finally {
                child.kill('SIGKILL');
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    },
);
