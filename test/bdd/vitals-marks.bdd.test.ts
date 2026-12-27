// `webview-lens vitals --budget mark:…` as a CI job runs it: the real CLI in its own process, a script in
// the place of adb and a WebView that speaks the DevTools protocol. The numbers are the test's own.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import { list, parseJson, rec } from '../../src/shared/decode.ts';
import { createFakeAdb, createFakePhone } from '../helpers/fake-adb.ts';
import { createFakeWebView, freePort, listenOn, runCli } from '../helpers/fake-webview.ts';

const vitals = async (spec: string, markTimes: (number | null)[], more: string[] = []) => {
    const phone = createFakePhone({ id: 'FIRST0001' });
    const port = await freePort();
    let webView: ReturnType<typeof createFakeWebView> | undefined;
    let opening: Promise<unknown> | undefined;
    const adb = createFakeAdb({
        phones: [phone],
        onForward: () => {
            webView = createFakeWebView(port, [], () =>
                JSON.stringify({ lcp: 900, fcp: 400, cls: 0, inp: null, ttfb: 90, markTimes }),
            );
            opening = listenOn(webView.server, port);
        },
        onForwardGone: () => webView?.close(),
    });

    adb.plug(phone);

    const cli = await runCli(
        adb,
        ['vitals', '--runs', '1', '--budget', spec, '--port', String(port), ...more],
        { opening: () => opening },
    );

    try {
        if (cli.child.exitCode === null) await once(cli.child, 'exit');

        return { code: cli.child.exitCode, output: cli.output() };
    } finally {
        cli.stop();
        webView?.close();
    }
};

// Windows starts no script by its first line; the parts are covered by the unit tests there.
describe(
    'Feature: a CI job on a phone has a budget for a mark of the app',
    { skip: process.platform === 'win32', concurrency: 4 },
    () => {
        it('Given a mark within its budget, Then the code is 0 and the output has its number', async () => {
            const { code, output } = await vitals('lcp=2500,mark:bridge-ready=500', [480]);

            assert.equal(code, 0, output);
            assert.match(output, /✓ \/ mark:bridge-ready: 480 ms, within 500 ms/);
            assert.match(output, /All performance budgets passed/);
        });

        it('Given a mark over its budget, Then the code is 1', async () => {
            const { code, output } = await vitals('lcp=2500,mark:bridge-ready=500', [620]);

            assert.equal(code, 1, output);
            assert.match(output, /✗ \/ mark:bridge-ready: 620 ms, over the budget of 500 ms/);
            assert.doesNotMatch(output, /All performance budgets passed/);
        });

        it('Given a mark that the page never set, Then it is not measured and no pass', async () => {
            const { code, output } = await vitals('mark:bridge-ready=500', [null], ['--json']);
            const report = rec(parseJson(output.slice(output.indexOf('{\n'))));

            assert.equal(code, 1, output);
            assert.equal(report?.ok, false);
            assert.deepEqual(report?.violations, []);
            assert.deepEqual(
                list(rec)(report?.markChecks)?.map(({ path, metric, status, value }) => [
                    path,
                    metric,
                    status,
                    value,
                ]),
                [['/', 'mark:bridge-ready', 'fail', null]],
            );
        });

        it('Given a budget for a Web Vital only, Then the JSON is as before', async () => {
            const { code, output } = await vitals('lcp=2500', [], ['--json']);
            const report = rec(parseJson(output.slice(output.indexOf('{\n'))));

            assert.equal(code, 0, output);
            assert.deepEqual(Object.keys(report ?? {}), [
                ...['schemaVersion', 'command', 'ok', 'origin', 'device', 'options', 'rows'],
                'violations',
            ]);
            assert.equal('markTimes' in (list(rec)(report?.rows)?.[0] ?? {}), false);
        });
    },
);
