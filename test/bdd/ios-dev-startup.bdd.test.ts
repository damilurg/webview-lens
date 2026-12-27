// `dev --platform ios` that cannot start. The real CLI in its own process, no iPhone.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { isServerUp } from '../../src/node/server-process.ts';
import { sleep } from '../../src/shared/utils.ts';

const CLI_PATH = path.resolve(import.meta.dirname, '../../src/cli.ts');

const freePort = async (): Promise<number> => {
    const server = net.createServer().listen(0, '127.0.0.1');

    await once(server, 'listening');

    const { port } = server.address() as AddressInfo;

    server.close();
    await once(server, 'close');

    return port;
};

describe('Feature: `dev` for iPhone does not start halfway', () => {
    it('Given a proxy port that is taken, When `dev --cmd` starts, Then it says so, ends and stops the local server it started', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-ios-start-'));
        const taken = net.createServer().listen(0, '0.0.0.0');

        await once(taken, 'listening');

        const localPort = await freePort();
        const local = `http://127.0.0.1:${localPort}`;
        const script = path.join(dir, 'server.mjs');

        fs.writeFileSync(
            script,
            `import http from 'node:http';
http.createServer((_req, res) => res.end('local')).listen(${localPort}, '127.0.0.1');
// Never outlives the test, whatever it finds.
setTimeout(() => process.exit(), 20_000);`,
        );

        const child = spawn(
            process.execPath,
            [
                ...[CLI_PATH, 'dev', local, '--platform', 'ios'],
                ...['--remote', 'https://stand.example.test'],
                ...['--proxy-port', String((taken.address() as AddressInfo).port)],
                ...['--cmd', `"${process.execPath}" "${script}"`],
            ],
            { cwd: dir, env: { ...process.env, HOME: dir, USERPROFILE: dir } },
        );
        let output = '';

        child.stdout.on('data', (chunk) => (output += chunk));
        child.stderr.on('data', (chunk) => (output += chunk));

        try {
            const [code] = (await once(child, 'exit')) as [number];

            assert.equal(code, 1, output);
            assert.match(output, /Local server .* responds/);
            assert.match(output, /EADDRINUSE/);
            await sleep(300);
            assert.equal(await isServerUp(local), false, 'the local server goes on');
        } finally {
            child.kill('SIGKILL');
            taken.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('Given no terminal to ask in, When `dev` starts, Then it says that devices are refused and what to do, and still serves this computer', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-ios-ask-'));
        const local = http.createServer((_req, res) => res.end('local'));

        local.listen(0, '127.0.0.1');
        await once(local, 'listening');

        const proxyPort = await freePort();
        const child = spawn(
            process.execPath,
            [
                ...[CLI_PATH, 'dev', `http://127.0.0.1:${(local.address() as AddressInfo).port}`],
                ...['--platform', 'ios', '--remote', 'https://stand.example.test'],
                ...['--proxy-port', String(proxyPort)],
            ],
            { cwd: dir, env: { ...process.env, HOME: dir, USERPROFILE: dir } },
        );
        const ended = once(child, 'exit');
        let output = '';

        child.stdout.on('data', (chunk) => (output += chunk));
        child.stderr.on('data', (chunk) => (output += chunk));

        try {
            for (let i = 0; i < 100 && !/Ctrl\+C exits/.test(output); i += 1) await sleep(100);
            assert.match(output, /Devices on the network cannot use the proxy.*terminal window/);
            assert.equal(await isServerUp(`http://127.0.0.1:${proxyPort}/`), true);
        } finally {
            child.kill('SIGKILL');
            // Windows does not remove the folder of a process that still runs.
            await ended;
            local.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
