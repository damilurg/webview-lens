// `devtools` and `keyboard` keep to one phone, as `dev` does: the real CLI in its own process, a
// script in the place of adb and a WebView that speaks the DevTools protocol.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { describe, it } from 'node:test';

import { sleep } from '../../src/shared/utils.ts';
import { type AdbAnswer, createFakeAdb, createFakePhone } from '../helpers/fake-adb.ts';
import { createFakeWebView, freePort, listenOn, runCli } from '../helpers/fake-webview.ts';

const COMMANDS = [
    { args: ['devtools', '--logs'], attached: /Live logs attached to/ },
    // Prints this as it starts: whether the phone is known shows only in the calls to adb.
    { args: ['devtools'], attached: /DevTools of the phone/ },
    { args: ['keyboard'], attached: /Watching the keyboard in/ },
];

const ID_CALL = '-s FIRST0001 shell getprop ro.serialno';

/** Two phones, the first one plugged in, and the command; `answer` may change what adb says. */
const startCommand = async (
    args: string[],
    answer: (argv: string[], next: () => AdbAnswer) => AdbAnswer | Promise<AdbAnswer> = (
        _argv,
        next,
    ) => next(),
) => {
    const first = createFakePhone({ id: 'FIRST0001' });
    const second = createFakePhone({ id: 'SECOND002', ip: '192.168.1.87' });
    const port = await freePort();
    const linkPort = await freePort();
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

    const command = await runCli(
        { answer: (argv) => answer(argv, () => adb.answer(argv)) },
        [
            ...[...args, '--port', `${port}`],
            ...(args[0] === 'keyboard' ? [] : ['--link-port', `${linkPort}`]),
        ],
        { opening: () => opening },
    );

    return {
        adb,
        command,
        first,
        second,
        forwardedTo,
        link: `http://localhost:${linkPort}/`,
        stop: () => {
            command.stop();
            webView?.close();
        },
    };
};

// Windows starts no script by its first line; the parts are covered by the unit tests there.
describe('Feature: a command keeps to one phone', { skip: process.platform === 'win32' }, () => {
    for (const { args, attached } of COMMANDS) {
        it(`Given \`${args.join(' ')}\` with one phone, When another one is plugged in instead, Then the other one is left alone, and the first one is taken again`, async () => {
            const { adb, command, first, second, forwardedTo, stop } = await startCommand(args);

            try {
                await command.until(
                    'page',
                    () => adb.calls.includes(ID_CALL) && attached.test(command.output()),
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
                stop();
            }
        });
    }

    it('Given `devtools --logs`, When adb fails once as it is asked which phone the page is on, Then it is asked again, and another phone plugged in later is left alone', async () => {
        let failures = 0;
        const { adb, command, second, forwardedTo, stop } = await startCommand(
            ['devtools', '--logs'],
            (argv, next) => {
                if (argv[0] === 'forward' && forwardedTo.length > 0 && failures === 0) {
                    failures += 1;
                    throw new Error('error: protocol fault (no status)');
                }

                return next();
            },
        );

        try {
            await command.until('page', () => /Live logs attached to/.test(command.output()));
            assert.equal(failures, 1);
            adb.drop('FIRST0001');
            adb.plug(second);
            await command.until(
                'word about the other phone',
                () => /FIRST0001.*SECOND002/.test(command.output()) || forwardedTo.length > 1,
            );
            assert.deepEqual(forwardedTo, ['FIRST0001'], command.output());
        } finally {
            stop();
        }
    });

    for (const name of ['devtools', 'dev'])
        it(`Given \`${name}\`, When the address of DevTools is opened before it is known which phone has the page, Then DevTools opens only after that`, async () => {
            let tellId = () => {};
            let isAsked = false;
            const idKnown = new Promise<void>((resolve) => {
                tellId = resolve;
            });
            const local = http.createServer((_request, response) => response.end('page'));
            const args =
                name === 'dev' ? ['dev', `http://localhost:${await listenOn(local)}`] : [name];
            const { command, link, stop } = await startCommand(args, async (argv, next) => {
                if (argv.join(' ') === ID_CALL) {
                    isAsked = true;
                    await idKnown;
                }

                return next();
            });
            const open = async () => (await fetch(link, { redirect: 'manual' })).status;

            try {
                await command.until('question about the phone', () => isAsked);
                assert.equal(await open(), 200, 'the page that waits');
                tellId();
                await command.until('DevTools', async () => (await open()) === 302);
            } finally {
                local.close();
                stop();
            }
        });
});
