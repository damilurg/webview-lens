// `webview-lens cert` as a person runs it, with a home folder of its own. No iPhone: Node stands in for it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { ensureRootCa } from '../../src/node/drivers/ios/certs.ts';
import { startIosMitmProxy } from '../../src/node/drivers/ios/mitm-proxy.ts';
import { freePort } from '../helpers/fake-webview.ts';

const CLI_PATH = path.resolve(import.meta.dirname, '../../src/cli.ts');
const STAND = 'https://stand.example.test';

const homes: string[] = [];

const createHome = () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-home-'));

    homes.push(home);

    return {
        cwd: home,
        certs: path.join(home, '.webview-lens', 'certs'),
        // Windows takes the home folder from USERPROFILE.
        env: { ...process.env, HOME: home, USERPROFILE: home },
    };
};

after(() => {
    for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
});

const run = ({ cwd, env }: ReturnType<typeof createHome>, ...args: string[]) =>
    spawnSync(process.execPath, [CLI_PATH, 'cert', ...args], { cwd, env, encoding: 'utf8' });

describe('Feature: the certificate of a stand for the iPhone', () => {
    it('Given a stand, When `cert` runs, Then it makes a certificate for it, says until when, and serves the profile without the key', async () => {
        const home = createHome();
        const port = await freePort();
        const child = spawn(
            process.execPath,
            [CLI_PATH, 'cert', '--remote', `${STAND}/cart`, '--proxy-port', `${port}`],
            { cwd: home.cwd, env: home.env, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let output = '';

        try {
            await new Promise<void>((resolve, reject) => {
                const onData = (data: Buffer) => {
                    output += data.toString();
                    if (output.includes('Ctrl+C exits')) resolve();
                };

                child.stdout.on('data', onData);
                child.stderr.on('data', onData);
                child.on('exit', () => reject(new Error(output)));
            });

            const nextYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();

            assert.ok(
                output.includes(
                    `New certificate for ${STAND}, valid until ${nextYear.slice(0, 10)}`,
                ),
                output,
            );

            const get = async (at: string) =>
                (await fetch(`http://127.0.0.1:${port}${at}`, { redirect: 'error' })).text();

            for (const at of ['/', '/webview-lens.mobileconfig', '/ca.cer']) {
                assert.doesNotMatch(await get(at), /PRIVATE/, at);
            }
            assert.match(await get('/webview-lens.mobileconfig'), /webview-lens stand\.example/);
            assert.match(await get('/'), /install <i>webview-lens stand\.example\.test<\/i>/);
        } finally {
            child.removeAllListeners('exit');
            child.kill();
        }
    });

    it('Given no stand, When `cert` runs, Then it asks for one and makes nothing', () => {
        const home = createHome();
        const { status, stderr } = run(home);

        assert.equal(status, 1);
        assert.match(stderr, /cert --remote <https:\/\/stand\.example\.com>/);
        assert.equal(fs.existsSync(home.certs), false);
    });

    it('Given certificates of two stands, When one is removed, and then all, Then they go with their keys, and the person hears what is left to do on the iPhone', () => {
        const home = createHome();

        for (const host of ['stand.example.test', 'other.example.test']) {
            ensureRootCa({ host, dir: home.certs });
        }

        const unclear = run(home, 'remove');

        assert.equal(unclear.status, 1);
        assert.match(unclear.stderr, /Which certificate\?.*--all/);
        assert.match(unclear.stderr, /webview-lens other\.example\.test/);
        assert.equal(fs.readdirSync(home.certs).length, 2);

        const one = run(home, 'remove', '--remote', STAND);

        assert.equal(one.status, 0, one.stderr);
        assert.match(one.stdout, /with the key: webview-lens stand\.example\.test$/m);
        assert.match(one.stdout, /VPN & Device Management.*Remove Profile/);
        assert.equal(fs.readdirSync(home.certs).length, 1);
        assert.match(run(home, 'remove', '--remote', STAND).stdout, /Nothing to remove/);

        assert.match(run(home, 'remove', '--all').stdout, /webview-lens other\.example\.test/);
        assert.deepEqual(fs.readdirSync(home.certs), []);
    });

    it('Given a word or a flag it does not know, When `cert` runs, Then it says so', () => {
        const home = createHome();

        assert.match(run(home, 'delete').stderr, /Unknown: cert delete/);
        assert.match(
            spawnSync(process.execPath, [CLI_PATH, 'dev', '--all'], {
                cwd: home.cwd,
                env: home.env,
                encoding: 'utf8',
            }).stderr,
            /--all works with: cert remove/,
        );
    });

    it('Given the certificate of an earlier version, When the proxy of `dev` starts, Then it is not used, and the person hears how to remove it', async () => {
        const { certs } = createHome();
        const lines: string[] = [];
        const start = () =>
            startIosMitmProxy({
                remote: STAND,
                local: 'http://127.0.0.1:1',
                port: 0,
                host: '127.0.0.1',
                certDir: certs,
                logger: { request: () => undefined, error: (line) => lines.push(line) },
            });

        fs.mkdirSync(certs, { recursive: true });
        fs.writeFileSync(path.join(certs, 'root-ca.pem'), 'an old certificate');
        fs.writeFileSync(path.join(certs, 'root-ca-key.pem'), 'an old key');

        const proxy = await start();

        await proxy.close();
        assert.notEqual(proxy.ca.certPem, 'an old certificate');
        assert.equal(lines.length, 2);
        assert.match(lines[0] ?? '', /^New certificate for https:\/\/stand\.example\.test/);
        assert.match(lines[1] ?? '', /earlier version.*cert remove --remote https:\/\/stand/);

        for (const file of ['root-ca.pem', 'root-ca-key.pem']) fs.rmSync(path.join(certs, file));
        lines.length = 0;

        const again = await start();

        await again.close();
        assert.equal(again.ca.certPem, proxy.ca.certPem, 'the iPhone needs no second profile');
        assert.deepEqual(lines, []);
    });
});
