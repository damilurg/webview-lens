// `mcp` keeps to one phone: the coding agent never reads, reloads or runs code on another one. The real
// CLI in its own process, a script in the place of adb and a WebView that speaks the DevTools protocol.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MCP_VERSION } from '../../src/node/mcp.ts';
import { isRecord, sleep } from '../../src/shared/utils.ts';
import { type AdbAnswer, createFakeAdb, createFakePhone } from '../helpers/fake-adb.ts';
import { createFakeWebView, freePort, listenOn, runCli, STAND } from '../helpers/fake-webview.ts';

const META = {
    'io.modelcontextprotocol/protocolVersion': MCP_VERSION,
    'io.modelcontextprotocol/clientCapabilities': {},
};
const FIRST = 'FIRST0001';
const SECOND = 'SECOND002';
/** Every tool that opens the page, `doctor` and `list_pages` aside. */
const PAGE_TOOLS = ['read_logs', 'read_dom', 'screenshot', 'reload', 'run_js'];

/** Two phones that are not plugged in yet, and `mcp`; `answer` may change what adb says. */
const startMcp = async (
    flags: readonly string[] = [],
    answer: (argv: string[], next: () => AdbAnswer) => AdbAnswer = (_argv, next) => next(),
) => {
    const phones = {
        [FIRST]: createFakePhone({ id: FIRST }),
        [SECOND]: createFakePhone({ id: SECOND, ip: '192.168.1.87' }),
    };
    const port = await freePort();
    /** Which phone the port led to, and what its page was told. */
    const forwardedTo: string[] = [];
    const told: { serial: string; method: string }[] = [];
    let webView: ReturnType<typeof createFakeWebView> | undefined;
    let opening: Promise<unknown> | undefined;
    const adb = createFakeAdb({
        phones: Object.values(phones),
        onForward: ({ serial }) => {
            let script = '';

            forwardedTo.push(serial);
            webView = createFakeWebView(
                port,
                [],
                () =>
                    script.includes('startedAt')
                        ? JSON.stringify({
                              url: `${STAND}/`,
                              visible: true,
                              startedAt: 1,
                              ready: true,
                          })
                        : JSON.stringify({ value: serial }),
                ({ method, params }) => {
                    told.push({ serial, method });
                    if (isRecord(params)) script = String(params.expression);
                },
            );
            opening = listenOn(webView.server, port);
        },
        onForwardGone: () => webView?.close(),
    });
    const command = await runCli(
        { answer: (argv) => answer(argv, () => adb.answer(argv)) },
        ['mcp', '--allow-js', '--port', `${port}`, ...flags],
        { opening: () => opening },
    );
    let asked = 0;

    return {
        adb,
        forwardedTo,
        told,
        port,
        plug: (serial: keyof typeof phones) => adb.plug(phones[serial]),
        unplug: async (serial: string) => {
            adb.drop(serial);
            // The server hears of the closed connection a moment later.
            await sleep(200);
        },
        /** What the tool gives the agent. */
        call: async (name: string): Promise<Record<string, unknown>> => {
            const id = (asked += 1);
            const params = { name, arguments: name === 'run_js' ? { code: '1' } : {}, _meta: META };
            const reply = () =>
                command
                    .output()
                    .split('\n')
                    .find((line) => line.startsWith('{') && line.includes(`"id":${id},`));

            command.child.stdin.write(
                `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params })}\n`,
            );
            await command.until(`answer of ${name}`, () => reply() !== undefined);

            const { result } = JSON.parse(reply() ?? '');

            return result.structuredContent ?? result;
        },
        stop: () => {
            command.stop();
            webView?.close();
        },
    };
};

// Windows starts no script by its first line; the parts are covered by the unit tests there.
describe(
    'Feature: a coding agent keeps to one phone',
    { skip: process.platform === 'win32' },
    () => {
        for (const firstLook of ['run_js', 'list_pages', 'doctor']) {
            it(`Given \`${firstLook}\` has shown the page of one phone, When another one is plugged in instead, Then no tool touches the other one, each says which phone it waits for, and the first one is taken again`, async () => {
                const { plug, unplug, call, forwardedTo, told, stop } = await startMcp();

                try {
                    plug(FIRST);
                    await call(firstLook);
                    assert.deepEqual(forwardedTo, [FIRST]);

                    await unplug(FIRST);
                    plug(SECOND);
                    for (const tool of PAGE_TOOLS) {
                        const { page, problem } = await call(tool);

                        assert.equal(page, null, tool);
                        assert.match(
                            String(problem),
                            /^Waiting for phone "FIRST0001".*SECOND002/,
                            tool,
                        );
                    }

                    const listed = await call('list_pages');
                    const { ok, checks, targets } = await call('doctor');

                    assert.deepEqual(listed.pages, []);
                    assert.match(String(listed.problem), /^Waiting for phone "FIRST0001"/);
                    assert.deepEqual([ok, targets], [false, []]);
                    assert.match(JSON.stringify(checks), /Waiting for phone \\"FIRST0001\\"/);
                    assert.deepEqual(forwardedTo, [FIRST], 'the port never led to the other phone');

                    // With both plugged in there is still no doubt which one is meant.
                    plug(FIRST);
                    assert.equal((await call('run_js')).value, FIRST);
                    assert.deepEqual([...new Set(told.map(({ serial }) => serial))], [FIRST]);
                } finally {
                    stop();
                }
            });
        }

        it('Given two phones from the start and no --serial, When the agent calls the tools, Then neither phone is touched and the answer asks for --serial', async () => {
            const { plug, call, forwardedTo, stop } = await startMcp();

            try {
                plug(FIRST);
                plug(SECOND);
                for (const tool of ['list_pages', ...PAGE_TOOLS]) {
                    assert.match(
                        String((await call(tool)).problem),
                        /Multiple phones connected \(FIRST0001, SECOND002\): pass --serial/,
                        tool,
                    );
                }
                assert.deepEqual(forwardedTo, []);
            } finally {
                stop();
            }
        });

        it('Given --serial of the second phone, When both are there and then only the other one, Then the tools take the one that was named, or none', async () => {
            const { plug, unplug, call, forwardedTo, stop } = await startMcp(['--serial', SECOND]);

            try {
                plug(FIRST);
                plug(SECOND);
                assert.equal((await call('run_js')).value, SECOND);
                await unplug(SECOND);
                assert.match(String((await call('run_js')).problem), /"SECOND002" not found/);
                assert.deepEqual(forwardedTo, [SECOND]);
            } finally {
                stop();
            }
        });

        it('Given another command holds the port for the other phone, When the app on the phone of the agent has no page, Then the page of the other phone is not shown', async () => {
            const { adb, plug, call, port, told, stop } = await startMcp(
                ['--serial', FIRST],
                (argv, next) =>
                    argv.join(' ') === `-s ${FIRST} shell cat /proc/net/unix` ? '' : next(),
            );

            try {
                plug(FIRST);
                plug(SECOND);
                adb.answer(['-s', SECOND, 'forward', `tcp:${port}`, 'localabstract:other']);

                const { pages } = await call('list_pages');
                const { value, problem } = await call('run_js');

                assert.deepEqual([pages, value], [[], undefined]);
                assert.match(String(problem), /WebViews: none|already leads to another phone/);
                assert.deepEqual(told, []);
            } finally {
                stop();
            }
        });
    },
);
