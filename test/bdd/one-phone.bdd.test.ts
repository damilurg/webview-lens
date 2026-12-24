// `devtools` and `keyboard` keep to one phone, as `dev` does: the real CLI in its own process, a
// script in the place of adb and a WebView that speaks the DevTools protocol.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import { sleep } from '../../src/shared/utils.ts';
import { createFakeAdb, createFakePhone } from '../helpers/fake-adb.ts';
import { createFakeWebView, freePort, listenOn, runCli } from '../helpers/fake-webview.ts';

const COMMANDS = [
    { args: ['devtools', '--logs'], attached: /Live logs attached to/ },
    { args: ['devtools'], attached: /DevTools of the phone/ },
    { args: ['keyboard'], attached: /Watching the keyboard in/ },
];

// Windows starts no script by its first line; the parts are covered by the unit tests there.
describe('Feature: a command keeps to one phone', { skip: process.platform === 'win32' }, () => {
    for (const { args, attached } of COMMANDS) {
        it(`Given \`${args.join(' ')}\` with one phone, When another one is plugged in instead, Then the other one is left alone, and the first one is taken again`, async () => {
            const first = createFakePhone({ id: 'FIRST0001' });
            const second = createFakePhone({ id: 'SECOND002', ip: '192.168.1.87' });
            const port = await freePort();
            const forwardedTo: string[] = [];
            let webView: ReturnType<typeof createFakeWebView> | undefined;
            let opening: Promise<unknown> | undefined;
            const adb = createFakeAdb({
                phones: [first, second],
                onForward: ({ serial }) => {
                    forwardedTo.push(serial);
                    webView = createFakeWebView(port, []);
                    opening = listenOn(webView.server, port);
                },
                onForwardGone: () => webView?.close(),
            });

            adb.plug(first);

            const linkPort = args[0] === 'devtools' ? ['--link-port', `${await freePort()}`] : [];
            const command = await runCli(adb, [...args, '--port', `${port}`, ...linkPort], {
                opening: () => opening,
            });

            try {
                await command.until(
                    'page',
                    () => forwardedTo.length === 1 && attached.test(command.output()),
                );
                await sleep(500);
                adb.drop('FIRST0001');
                adb.plug(second);
                await command.until(
                    'word about the other phone',
                    () => /FIRST0001.*SECOND002/.test(command.output()) || forwardedTo.length > 1,
                );
                await sleep(500);
                assert.deepEqual(forwardedTo, ['FIRST0001'], command.output());

                // With both plugged in there is still no doubt which one is meant.
                adb.plug(first);
                await command.until('the first phone again', () => forwardedTo.length === 2);
                assert.deepEqual(forwardedTo, ['FIRST0001', 'FIRST0001'], command.output());

                command.child.kill('SIGTERM');
                await once(command.child, 'exit');
                assert.equal(command.child.exitCode, 0, command.output());
                assert.deepEqual(adb.forwards(), [], 'the port is freed');
            } finally {
                command.stop();
                webView?.close();
            }
        });
    }
});
