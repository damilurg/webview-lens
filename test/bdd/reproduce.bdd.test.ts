// `webview-lens reproduce` as a person or an agent runs it after `rum compare`: the real CLI in its own process,
// reports of a real aggregator with synthetic visits, a script in the place of adb and a WebView that speaks
// the DevTools protocol. The numbers of the page are the test's own: nothing here ran on a phone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { HELP } from '../../src/cli/help.ts';
import { createRumAggregator } from '../../src/rum/server.ts';
import { list, parseJson, rec } from '../../src/shared/decode.ts';
import { type MetricName, rate } from '../../src/shared/thresholds.ts';
import { createFakeAdb, createFakePhone } from '../helpers/fake-adb.ts';
import { createFakeWebView, freePort, listenOn, runCli } from '../helpers/fake-webview.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const RELEASES = ['--baseline', '1.4.0', '--candidate', '1.5.0'];

type Runtime = 'android-webview' | 'ios-wkwebview' | 'browser';

interface Visits {
    path: string;
    /** The slowest of each release: values are spread evenly from half of it. */
    slowest: [baseline: number, candidate: number];
    name?: MetricName;
    runtime?: Runtime;
    events?: number;
}

const reportOf = (visits: readonly Visits[], options = {}) => {
    const rum = createRumAggregator({ histogram: true, maxReleases: 5, ...options });

    for (const {
        path: page,
        slowest,
        name = 'LCP',
        runtime = 'android-webview',
        events = 1000,
    } of visits) {
        for (const [at, release] of ['1.4.0', '1.5.0'].entries()) {
            for (let index = 0; index < events; index += 1) {
                const value = ((slowest[at] ?? 0) * (events + index)) / (2 * events);

                rum.recordVital({
                    name,
                    value,
                    rating: rate(name, value),
                    path: page,
                    schema: 'webview-lens/1',
                    eventId: '0'.repeat(32),
                    environment: 'production',
                    runtime,
                    release,
                });
            }
        }
    }

    return rum.report();
};

let dir = '';

before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-reproduce-'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const save = (name: string, content: unknown): string => {
    const file = path.join(dir, name);

    fs.writeFileSync(file, JSON.stringify(content));

    return file;
};

/** Without a phone: what has to be settled before one is looked for. */
const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, 'reproduce', ...args], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 20_000,
    });

    return { status, stdout, stderr };
};

const EVENT_PAGE: Visits[] = [
    { path: '/', slowest: [2000, 2000] },
    { path: '/event/:id', slowest: [2000, 5000] },
    { path: '/event/:id', slowest: [600, 600], name: 'TTFB' },
    { path: '/event/:id', slowest: [150, 150], name: 'INP', events: 100 },
];

/** With a phone whose page measures `vitals`. */
const onPhone = async (vitals: object, args: string[]) => {
    const phone = createFakePhone({ id: 'FIRST0001' });
    const port = await freePort();
    const commands: { method: string; params: unknown }[] = [];
    let webView: ReturnType<typeof createFakeWebView> | undefined;
    let opening: Promise<unknown> | undefined;
    const adb = createFakeAdb({
        phones: [phone],
        onForward: () => {
            webView = createFakeWebView(
                port,
                [],
                () =>
                    JSON.stringify({
                        lcp: null,
                        fcp: null,
                        cls: null,
                        inp: null,
                        ttfb: null,
                        ...vitals,
                    }),
                (command) => commands.push(command),
            );
            opening = listenOn(webView.server, port);
        },
        onForwardGone: () => webView?.close(),
    });

    adb.plug(phone);

    const cli = await runCli(
        adb,
        ['reproduce', ...args, ...RELEASES, '--runs', '1', '--port', String(port)],
        { opening: () => opening },
    );

    try {
        if (cli.child.exitCode === null) await once(cli.child, 'exit');

        return { code: cli.child.exitCode, output: cli.output(), commands };
    } finally {
        cli.stop();
        webView?.close();
    }
};

const paramsOf = (commands: readonly { method: string; params: unknown }[], wanted: string) =>
    commands.filter(({ method }) => method === wanted).map(({ params }) => rec(params));

// Windows starts no script by its first line; the parts are covered by the unit tests there.
describe(
    'Feature: a person opens the page that got slower for real users, and sees how close the phone comes',
    { skip: process.platform === 'win32', concurrency: 4 },
    () => {
        it('Given a phone as slow as at the p75, Then the page is opened there, its place among the visits is told and it exits 0', async () => {
            const file = save('similar.json', reportOf(EVENT_PAGE));
            const { code, output, commands } = await onPhone({ lcp: 3000, ttfb: 400 }, [
                file,
                '--page',
                '/event/42?from=push',
            ]);

            assert.equal(code, 0, output);
            assert.deepEqual(
                paramsOf(commands, 'Page.navigate').map((params) => params?.url),
                ['https://stand.example.test/event/42?from=push'],
            );
            assert.match(output, /\/event\/:id LCP: worse, p75 \d+ ms → \d+ ms/);
            assert.match(
                output,
                /LCP \(worse\) 3000 ms, similar to the p75: as fast or faster were 100% of the visits of 1\.4\.0, \d+–\d+% of 1\.5\.0/,
            );
            assert.match(output, /network as it is, processor as it is/);
            // Few events: no place among them.
            assert.match(output, /INP: insufficient data/);
            // It does not promise what it cannot know.
            assert.match(output, /does not know which release/);
        });

        it('Given a phone faster than most people have, Then it says so and exits 1: the regression may not be seen there', async () => {
            const file = save('easier.json', reportOf(EVENT_PAGE));
            const { code, output } = await onPhone({ lcp: 700 }, [file, '--page', '/event/42']);

            assert.equal(code, 1, output);
            assert.match(
                output,
                /LCP \(worse\) 700 ms, easier than the p75: as fast or faster were 0% of the visits of 1\.4\.0, 0% of 1\.5\.0/,
            );
            assert.match(output, /--throttle slow-4g or --cpu/);
        });

        it('Given a slowed down phone, Then the phone is slowed down, and the report calls it simulated', async () => {
            const file = save('slowed.json', reportOf(EVENT_PAGE));
            const { code, output, commands } = await onPhone({ lcp: 9000 }, [
                ...[file, '--page', '/event/42', '--json'],
                ...['--throttle', 'slow-4g', '--cpu', '4', '--cold'],
            ]);
            const json = rec(parseJson(output.slice(output.indexOf('{\n'))));

            assert.equal(code, 1, output);
            assert.equal(paramsOf(commands, 'Network.emulateNetworkConditions')[0]?.latency, 150);
            assert.equal(paramsOf(commands, 'Emulation.setCPUThrottlingRate')[0]?.rate, 4);
            assert.equal(json?.command, 'reproduce');
            assert.equal(json?.ok, false);
            assert.equal(json?.page, '/event/:id');
            assert.equal(json?.env, 'android-webview');
            assert.deepEqual(json?.conditions, {
                runs: 1,
                cache: 'disabled',
                interact: 0,
                network: { value: 'slow-4g', fidelity: 'simulated' },
                processor: { slowdown: 4, fidelity: 'simulated' },
            });

            const lcp = list(rec)(json?.metrics)?.find(({ metric }) => metric === 'LCP');

            assert.equal(lcp?.status, 'worse');
            assert.equal(lcp?.measured, 9000);
            assert.equal(lcp?.conditions, 'harder');
            assert.deepEqual(lcp?.asFast, {
                baseline: { low: 1, high: 1 },
                candidate: { low: 1, high: 1 },
            });
            // The address of the person's own page is in no report.
            assert.doesNotMatch(JSON.stringify(json), /event\/42/);
        });

        it('Given INP got slower too and nobody taps, Then the rest is measured, and INP is n/a', async () => {
            const file = save(
                'both.json',
                reportOf([
                    { path: '/', slowest: [2000, 5000] },
                    { path: '/', slowest: [150, 400], name: 'INP' },
                ]),
            );
            const { code, output } = await onPhone({ lcp: 3000 }, [file, '--page', '/']);

            assert.equal(code, 0, output);
            assert.match(output, /INP \(worse\): n\/a, not measured on this phone/);
        });

        it('Given a page that measured nothing, Then it is n/a and no pass', async () => {
            const file = save('nothing.json', reportOf(EVENT_PAGE));
            const { code, output } = await onPhone({}, [file, '--page', '/event/42']);

            assert.equal(code, 1, output);
            assert.match(output, /LCP \(worse\): n\/a, not measured on this phone/);
        });
    },
);

describe('Feature: what cannot be reproduced is said before a phone is looked for', () => {
    const failsWith = (args: string[], message: RegExp) => {
        const { status, stdout, stderr } = run(...args);

        assert.equal(status, 1, stdout + stderr);
        assert.match(stderr, message);

        return stdout + stderr;
    };

    it('Given no page, Then those that got slower are listed, and none is opened by itself', () => {
        const file = save('pages.json', reportOf(EVENT_PAGE));
        const output = failsWith([file, ...RELEASES], /Name one that exists: --page \/event\/…/);

        assert.match(output, /android-webview \/event\/:id LCP: worse, p75 \d+ ms → \d+ ms/);
        assert.doesNotMatch(output, /insufficient|TTFB/);
    });

    it('Given a page that did not get slower, Then it names its status and the ones that did', () => {
        const file = save('same.json', reportOf(EVENT_PAGE));

        failsWith(
            [file, ...RELEASES, '--page', '/'],
            /"\/" is not surely slower in 1\.5\.0: 1 no clear difference/,
        );
        failsWith(
            [file, ...RELEASES, '--page', '/cart'],
            /No page of the reports is like "\/cart"/,
        );
    });

    it('Given no page that is surely slower, Then there is nothing to reproduce, and that is no pass', () => {
        const file = save('none.json', reportOf([{ path: '/', slowest: [2000, 2000] }]));

        failsWith([file, ...RELEASES], /Nothing to reproduce/);
    });

    it('Given a page that got slower in browsers only, Then no phone is taken for one', () => {
        const file = save(
            'browser.json',
            reportOf([{ path: '/', slowest: [2000, 5000], runtime: 'browser' }]),
        );

        failsWith([file, ...RELEASES, '--page', '/'], /slower in browser, not in a WebView/);
    });

    it('Given a page that got slower on Android only, When an iPhone is asked for, Then it is refused', () => {
        const file = save('android.json', reportOf([{ path: '/', slowest: [2000, 5000] }]));

        failsWith(
            [file, ...RELEASES, '--page', '/', '--platform', 'ios'],
            /slower in android-webview, not in ios-wkwebview/,
        );
    });

    it('Given only INP got slower, Then it asks for somebody who taps', () => {
        const file = save('inp.json', reportOf([{ path: '/', slowest: [150, 400], name: 'INP' }]));

        failsWith([file, ...RELEASES, '--page', '/'], /INP needs taps: add --interact 20/);
    });

    it('Given an iPhone, When it should be slowed down, Then it says that this cannot be done', () => {
        const file = save(
            'ios.json',
            reportOf([{ path: '/', slowest: [2000, 5000], runtime: 'ios-wkwebview' }]),
        );

        for (const flags of [
            ['--throttle', 'slow-4g'],
            ['--cpu', '4'],
        ]) {
            failsWith(
                [file, ...RELEASES, '--page', '/', ...flags],
                /iPhone cannot be slowed down from here/,
            );
        }
    });

    it('Given servers without a histogram, Then it says what to set', () => {
        const file = save(
            'blind.json',
            reportOf([{ path: '/', slowest: [2000, 9000] }], { histogram: false }),
        );

        failsWith([file, ...RELEASES, '--page', '/'], /set `histogram: true` on every server/);
    });

    it('Given an address or a missing file, Then it is a usage error', () => {
        const file = save('usage.json', reportOf(EVENT_PAGE));

        failsWith([...RELEASES], /Expected webview-lens reproduce <report\.json…>/);
        failsWith([file, '--candidate', '1.5.0'], /Expected webview-lens reproduce/);
        failsWith(
            [file, ...RELEASES, '--page', 'https://stand.example.test/event/42'],
            /Expected --page with a path/,
        );
    });

    it('Given --page for another command, Then it is refused, and --help has the command', () => {
        const { stderr } = spawnSync(process.execPath, [CLI, 'vitals', '--page', '/'], {
            encoding: 'utf8',
            timeout: 20_000,
        });

        assert.match(stderr, /--page works with: reproduce/);
        assert.match(HELP, /webview-lens reproduce <file…>/);
    });
});
