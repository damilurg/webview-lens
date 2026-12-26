// `webview-lens rum compare` as a CI job runs it: the real CLI in its own process, on files with what the
// aggregator of `webview-lens/rum/server` reports. What a job reads is checked: the exit code and the output.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { HELP } from '../../src/cli/help.ts';
import { createRumAggregator, type RumAggregator } from '../../src/rum/server.ts';
import { rate } from '../../src/shared/thresholds.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');

interface Traffic {
    release: string;
    events: number;
    /** The slowest: values are spread evenly from half of it. */
    slowest: number;
    path?: string;
    env?: string;
    name?: 'LCP' | 'INP';
}

const send = (
    rum: RumAggregator,
    { release, events, slowest, path: page = '/', env, name = 'LCP' }: Traffic,
): void => {
    for (let index = 0; index < events; index += 1) {
        const value = (slowest * (events + index)) / (2 * events);

        rum.recordVital({
            name,
            value,
            rating: rate(name, value),
            path: page,
            schema: 'webview-lens/1',
            eventId: '0'.repeat(32),
            environment: 'production',
            runtime: 'android-webview',
            release,
            ...(env ? { context: { env } } : {}),
        });
    }
};

const serverWith = (traffic: readonly Traffic[], options = {}): RumAggregator => {
    const rum = createRumAggregator({ histogram: true, maxReleases: 5, ...options });

    traffic.forEach((one) => send(rum, one));

    return rum;
};

describe('Feature: CI and people see whether a release is slower for real users', () => {
    let dir = '';

    before(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-rum-compare-'));
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const save = (name: string, content: unknown): string => {
        fs.writeFileSync(path.join(dir, name), JSON.stringify(content));

        return name;
    };
    const run = (...args: string[]) => {
        const { status, stdout, stderr } = spawnSync(
            process.execPath,
            [CLI, 'rum', 'compare', ...args],
            { cwd: dir, encoding: 'utf8', timeout: 60_000 },
        );

        return { status, stdout, stderr };
    };
    const releases = ['--baseline', '1.4.0', '--candidate', '1.5.0'];

    describe('Scenario: one page got slower in the new release', () => {
        it('Given reports of two servers, When compared, Then the metric, container and page are named and it exits 1', () => {
            const traffic = [
                { release: '1.4.0', events: 2000, slowest: 2000 },
                { release: '1.5.0', events: 2000, slowest: 2000 },
                { release: '1.4.0', events: 1000, slowest: 2000, path: '/event/:id' },
                { release: '1.5.0', events: 1000, slowest: 5000, path: '/event/:id' },
                { release: '1.4.0', events: 1000, slowest: 150, name: 'INP' as const },
                { release: '1.5.0', events: 20, slowest: 150, name: 'INP' as const },
            ];
            const files = ['a.json', 'b.json'].map((name) =>
                save(name, serverWith(traffic).report()),
            );
            const { status, stdout } = run(...files, ...releases);

            assert.equal(status, 1, stdout);
            assert.match(stdout, /1\.5\.0 against 1\.4\.0, production/);
            assert.match(stdout, /android-webview, all pages/);
            assert.match(
                stdout,
                /✗ \/event\/:id LCP: worse, p75 \d+ ms → \d+ ms, good 100\.0% → \d+\.\d%, 2000 → 2000 events/,
            );
            // Few events: said, and not marked as a pass.
            assert.match(stdout, /– INP: insufficient data, 2000 → 40 events, 500 of each needed/);
            assert.doesNotMatch(stdout, /✓ INP/);
            assert.match(stdout, /Result: \d+ worse/);
        });
    });

    describe('Scenario: nothing got slower', () => {
        it('Given enough events, When compared, Then it exits 0 and says how much slower the release may still be', () => {
            const file = save(
                'same.json',
                serverWith([
                    { release: '1.4.0', events: 3000, slowest: 2000 },
                    { release: '1.5.0', events: 3000, slowest: 2000 },
                ]).report(),
            );
            const { status, stdout } = run(file, ...releases);

            assert.equal(status, 0, stdout);
            assert.match(
                stdout,
                /✓ LCP: no clear difference, p75 \d+ ms → \d+ ms \(at most \d+ ms more\)/,
            );
        });

        it('Given a list of windows, When compared with --json, Then stdout is one JSON document', () => {
            const file = save(
                'windows.json',
                serverWith(
                    [
                        { release: '1.4.0', events: 3000, slowest: 2000 },
                        { release: '1.5.0', events: 3000, slowest: 2000 },
                    ],
                    { windowMs: 3_600_000 },
                ).windows(),
            );
            const { status, stdout } = run(file, ...releases, '--json');
            const json = JSON.parse(stdout);

            assert.equal(status, 0);
            assert.equal(json.schemaVersion, 1);
            assert.equal(json.command, 'rum compare');
            assert.equal(json.ok, true);
            assert.equal(json.baseline, '1.4.0');
            assert.equal(json.candidate, '1.5.0');
            assert.equal(json.minEvents, 500);
            assert.deepEqual(
                json.comparisons.map(({ metric, path, status }: Record<string, unknown>) => [
                    metric,
                    path,
                    status,
                ]),
                [
                    ['LCP', null, 'no-difference'],
                    ['LCP', '/', 'no-difference'],
                ],
            );
        });
    });

    describe('Scenario: values beyond the scale of the histogram', () => {
        it('Given them, When printed, Then only the end of the scale is claimed, never 0', () => {
            const file = save(
                'ends.json',
                serverWith([
                    { release: '1.4.0', events: 1000, slowest: 200_000, path: '/fixed' },
                    { release: '1.5.0', events: 1000, slowest: 0.1, path: '/fixed' },
                ]).report(),
            );
            const { status, stdout } = run(file, ...releases);

            assert.equal(status, 0, stdout);
            assert.match(stdout, /✓ \/fixed LCP: better, p75 over 65536 ms → under 1 ms, /);
        });
    });

    describe('Scenario: the release has just gone out', () => {
        it('Given a few events of it, When compared, Then insufficient data is no pass: it exits 1', () => {
            const file = save(
                'few.json',
                serverWith([
                    { release: '1.4.0', events: 3000, slowest: 2000 },
                    { release: '1.5.0', events: 100, slowest: 2000 },
                ]).report(),
            );
            const { status, stdout } = run(file, ...releases);

            assert.equal(status, 1);
            assert.match(stdout, /Result: nothing could be compared/);
            assert.equal(JSON.parse(run(file, ...releases, '--json').stdout).ok, false);
            // A small app may lower the bar itself.
            assert.equal(run(file, ...releases, '--min-events', '100').status, 0);
        });
    });

    describe('Scenario: servers without a histogram', () => {
        it('Given only totals, When compared, Then it says what to set and does not pass', () => {
            const file = save(
                'totals.json',
                serverWith(
                    [
                        { release: '1.4.0', events: 3000, slowest: 1000 },
                        { release: '1.5.0', events: 3000, slowest: 2400 },
                    ],
                    { histogram: false, totals: true },
                ).report(),
            );
            const { status, stdout } = run(file, ...releases);

            assert.equal(status, 1);
            assert.match(stdout, /– LCP: n\/a, .*histogram: true/);
        });
    });

    describe('Scenario: what is given cannot be compared', () => {
        it('Given a mistake, When run, Then one line says what to do, on stderr, and it exits 1', () => {
            const good = save(
                'good.json',
                serverWith([{ release: '1.4.0', events: 1, slowest: 2 }]).report(),
            );

            save('other.json', { total: {}, windows: [] });
            fs.writeFileSync(path.join(dir, 'broken.json'), '{"schema":');

            for (const [args, expected] of [
                [[good, ...releases], /No events of release 1\.5\.0.*1\.4\.0/],
                [[...releases], /rum compare <report\.json…>/],
                [[good, '--baseline', '1.4.0'], /--baseline 1\.4 --candidate 1\.5/],
                [['nowhere.json', ...releases], /nowhere\.json/],
                [['broken.json', ...releases], /broken\.json: not JSON/],
                [['other.json', ...releases], /other\.json: .*report\(\)/],
                [[good, ...releases, '--min-events', '3'], /--min-events "3"/],
                [[good, ...releases, '--min-events', 'x'], /--min-events "x"/],
            ] as const) {
                const { status, stdout, stderr } = run(...args);

                assert.equal(status, 1, String(expected));
                assert.equal(stdout, '');
                assert.match(stderr, expected);
                assert.equal(stderr.trim().split('\n').length, 1, stderr);
            }
        });

        it('Given another command, When its flags are used there, Then they are refused', () => {
            const cli = (...args: string[]) =>
                spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8' });

            assert.match(cli('rum').stderr, /rum compare/);
            assert.match(cli('rum', 'export').stderr, /rum compare/);
            assert.match(cli('vitals', '--candidate', '1').stderr, /--candidate works with: rum/);
            assert.match(cli('dev', '--min-events', '1').stderr, /--min-events works with: rum/);
            assert.match(cli('dev', '--baseline', 'x').stderr, /--baseline works with: audit, rum/);
        });
    });

    describe('Scenario: anyone can post events', () => {
        it('Given a container name with terminal codes, When printed, Then the codes are gone', () => {
            const env = 'web\u001b[2Jview\u009b31m\n::error::x';
            const file = save(
                'codes.json',
                serverWith([
                    { release: '1.4.0', events: 600, slowest: 2000, env },
                    { release: '1.5.0', events: 600, slowest: 2000, env },
                ]).report(),
            );
            const { stdout } = run(file, ...releases);

            assert.match(stdout, /^web\[2Jview31m::error::x, all pages$/m);
            assert.doesNotMatch(stdout, /[\u001b\u009b]/);
        });

        it('Given events that found no room on a server, When compared, Then their number is told', () => {
            const file = save(
                'full.json',
                serverWith(
                    [
                        { release: '1.4.0', events: 600, slowest: 2000 },
                        { release: '1.5.0', events: 600, slowest: 2000 },
                        { release: '1.5.0', events: 7, slowest: 2000, path: '/late' },
                    ],
                    { maxSeries: 2 },
                ).report(),
            );

            assert.match(run(file, ...releases).stdout, /7 events.*maxSeries/);
        });
    });

    it('is in the help', () => {
        for (const text of ['rum compare', '--candidate', '--min-events', '--baseline <release>']) {
            assert.ok(HELP.includes(text), text);
        }
    });
});
