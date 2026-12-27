// The session of `dev` on Android as a person runs it: the real CLI in its own process, a script in
// the place of adb and a WebView that speaks the DevTools protocol (see test/helpers/fake-webview.ts).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';

import { sleep } from '../../src/shared/utils.ts';
import { createFakeAdb, createFakePhone } from '../helpers/fake-adb.ts';
import { createFakeWebView, freePort, listenOn, runCli } from '../helpers/fake-webview.ts';

const isAlive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};

// Windows starts no script by its first line; the parts are covered by the unit tests there.
describe('Feature: `dev` keeps to its phone', { skip: process.platform === 'win32' }, () => {
    it('Given `dev` with one phone, When it is unplugged and another one is plugged in, Then the other one is left alone, and the first one shows the new code once it is back', async () => {
        const first = createFakePhone({ id: 'FIRST0001' });
        const second = createFakePhone({ id: 'SECOND002', ip: '192.168.1.87' });
        const port = await freePort();
        const served: Record<string, string[]> = { FIRST0001: [], SECOND002: [] };
        let webView: ReturnType<typeof createFakeWebView> | undefined;
        let opening: Promise<unknown> | undefined;
        let code = 'first code';
        const adb = createFakeAdb({
            phones: [first, second],
            onForward: ({ serial }) => {
                webView = createFakeWebView(port, served[serial] ?? []);
                opening = listenOn(webView.server, port);
            },
            onForwardGone: () => webView?.close(),
        });
        const local = http.createServer((_request, response) => {
            response.end(code);
        });

        adb.plug(first);

        const dev = await runCli(
            adb,
            [
                'dev',
                `http://localhost:${await listenOn(local)}`,
                ...['--port', String(port), '--link-port', String(await freePort())],
                ...['--hmr-port', '5199'],
            ],
            { opening: () => opening },
        );

        try {
            await dev.until('page', () => served.FIRST0001?.includes('first code') === true);

            code = 'new code';
            adb.drop('FIRST0001');
            adb.plug(second);
            await dev.until('word about the other phone', () =>
                /SECOND002|Another|WebView: .*[\s\S]*WebView: /.test(dev.output()),
            );
            await sleep(2500);
            assert.deepEqual(served.SECOND002, [], dev.output());
            assert.deepEqual(adb.forwards(), []);
            assert.match(dev.output(), /FIRST0001.*SECOND002/);

            // With both plugged in there is still no doubt which one is meant.
            adb.plug(first);
            await dev.until('new code', () => served.FIRST0001?.includes('new code') === true);
            assert.deepEqual(served.SECOND002, []);

            dev.child.kill('SIGINT');
            await once(dev.child, 'exit');
            assert.equal(dev.child.exitCode, 0, dev.output());
            assert.deepEqual(adb.forwards(), [], 'the port is freed');
            assert.ok(adb.calls.includes('-s FIRST0001 reverse --remove tcp:5199'));
        } finally {
            dev.stop();
            webView?.close();
            local.closeAllConnections();
            local.close();
        }
    });

    it('Given `dev --cmd` whose server is still starting, When `dev` is stopped by a signal, Then the server is stopped too', async () => {
        const adb = createFakeAdb({ phones: [] });
        const port = await freePort();
        const script = 'server.mjs';
        const dev = await runCli(adb, [
            'dev',
            `http://localhost:${port}`,
            ...['--cmd', `"${process.execPath}" ${script}`],
            ...['--link-port', String(await freePort())],
        ]);
        const pidFile = path.join(dev.dir, 'pid.txt');

        // Never answers, and never outlives the test, whatever it finds.
        fs.writeFileSync(
            path.join(dev.dir, script),
            `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => process.exit(), 20_000);`,
        );

        try {
            await dev.until(
                'server',
                () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '',
            );

            const pid = Number(fs.readFileSync(pidFile, 'utf8'));

            dev.child.kill('SIGTERM');
            await once(dev.child, 'exit');

            const cleared = Date.now() + 3000;

            while (isAlive(pid) && Date.now() < cleared) await sleep(20);
            assert.equal(isAlive(pid), false, 'the local server goes on');
        } finally {
            dev.stop();
        }
    });

    it('Given `devtools --logs`, When the app is started again, Then its logs are attached again, and a signal ends the command', async () => {
        const phone = createFakePhone();
        const port = await freePort();
        let webView: ReturnType<typeof createFakeWebView> | undefined;
        let opening: Promise<unknown> | undefined;
        const start = () => {
            webView = createFakeWebView(port, []);
            opening = listenOn(webView.server, port);
        };
        const adb = createFakeAdb({ phones: [phone], onForward: start });

        adb.plug(phone);

        const devtools = await runCli(
            adb,
            [
                ...['devtools', '--logs'],
                ...['--port', String(port), '--link-port', String(await freePort())],
            ],
            { opening: () => opening },
        );
        const attached = () => devtools.output().match(/Live logs attached to/g)?.length ?? 0;

        try {
            await devtools.until('page', () => attached() === 1);
            webView?.close();
            await once(webView?.server ?? devtools.child, 'close');
            start();
            await devtools.until('page of the new app', () => attached() === 2);

            devtools.child.kill('SIGTERM');
            await once(devtools.child, 'exit');
            assert.equal(devtools.child.exitCode, 0, devtools.output());
            assert.deepEqual(adb.forwards(), []);
        } finally {
            devtools.stop();
            webView?.close();
        }
    });
});
