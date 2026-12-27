// `webview-lens audit` with a form, a slow or lost network and budgets: the real CLI in its own process,
// with a stand-in for Playwright. What a job reads is checked: the exit code, stdout and its files.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { HELP } from '../../src/cli/help.ts';
import { parseFill } from '../../src/cli/lab-setup.ts';
import { list, parseJson, rec } from '../../src/shared/decode.ts';
import { createFakePlaywright, type FakePlaywrightOptions } from '../helpers/fake-playwright.ts';
import { startKeyboardPages } from '../helpers/keyboard-pages.ts';
import { startSetupPages } from '../helpers/setup-pages.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');

const run = async (args: readonly string[], cwd: string) => {
    const child = spawn(process.execPath, [CLI, 'audit', ...args], {
        cwd,
        env: { ...process.env, LOCAL_URL: '', NODE_PATH: '', ADB: path.join(cwd, 'no-adb') },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        killSignal: 'SIGKILL',
    });
    const output = { stdout: '', stderr: '' };

    child.stdout.on('data', (chunk) => (output.stdout += chunk));
    child.stderr.on('data', (chunk) => (output.stderr += chunk));
    await once(child, 'close');

    return { code: child.exitCode, ...output };
};

const inProject = async (
    work: (
        project: string,
        origin: string,
        read: (folder: string, file: string) => string,
    ) => Promise<void>,
    options: FakePlaywrightOptions = {},
) => {
    const { project, remove } = createFakePlaywright(options);
    const pages = await startSetupPages();

    try {
        await work(project, pages.origin, (folder, file) =>
            fs.readFileSync(path.join(project, 'out', folder, file), 'utf8'),
        );
    } finally {
        pages.close();
        remove();
    }
};

describe('Feature: a CI job fails on a page that is too slow', { concurrency: 3 }, () => {
    it('Given a budget, When the page takes longer, Then the code is 1 and the reports have the number, the limit and what was not measured', async () => {
        await inProject(async (project, origin, read) => {
            const { code, stdout, stderr } = await run(
                [
                    `${origin}/text?ms=700&token=SYNTH`,
                    '--budget',
                    'lcp=500,ttfb=20000,cls=0.1',
                    '--runs',
                    '1',
                    '--json',
                    '--artifacts',
                    'out',
                ],
                project,
            );
            const report = rec(parseJson(stdout));
            const folder = 'budget-text-iphone-16-pro';
            const xml = read(folder, 'junit.xml');

            assert.equal(code, 1, stderr);
            assert.deepEqual(rec(parseJson(read(folder, 'report.json'))), report);
            assert.equal(report?.subject, 'budget');
            assert.equal(report?.ok, false);
            assert.equal(report?.page, `${origin}/text`);
            assert.deepEqual(
                list(rec)(report?.checks)?.map(({ metric, status }) => [metric, status]),
                [
                    ['LCP', 'fail'],
                    ['CLS', 'fail'],
                    ['TTFB', 'pass'],
                ],
            );
            assert.equal(rec(report?.row)?.CLS, null);
            assert.deepEqual(report?.options, { runs: 1, cold: true });
            assert.match(xml, /tests="3" failures="2" errors="0" skipped="0"/);
            assert.match(xml, /name="LCP"><failure message="\d+ ms, over the budget of 500 ms"/);
            assert.match(
                xml,
                /name="CLS"><failure message="not measured: this WebKit does not measure CLS/,
            );
            assert.match(stderr, /✗ LCP: .*\n.*✗ CLS: not measured: this WebKit/);
            assert.match(stderr, /not of an iPhone/);
            assert.doesNotMatch(xml + stdout, /SYNTH/);
        });
    });

    it('Given a budget for a mark of the page, When the mark comes in time, late or never, Then only the first is a pass, and the reports name it', async () => {
        await inProject(async (project, origin, read) => {
            const audit = (spec: string, name: string) =>
                run(
                    [
                        `${origin}/marks`,
                        ...['--budget', spec, '--runs', '1', '--name', name],
                        ...['--json', '--artifacts', 'out'],
                    ],
                    project,
                );
            const [inTime, late] = await Promise.all([
                audit('mark:bridge-ready=20000', 'in time'),
                audit('mark:bridge-ready=100,mark:auth-ready=20000', 'late'),
            ]);
            const checksOf = (stdout: string) =>
                list(rec)(rec(parseJson(stdout))?.checks)?.map(({ metric, status }) => [
                    metric,
                    status,
                ]);
            const xml = read('budget-late-iphone-16-pro', 'junit.xml');

            assert.equal(inTime.code, 0, inTime.stderr);
            assert.deepEqual(checksOf(inTime.stdout), [['mark:bridge-ready', 'pass']]);
            assert.match(inTime.stderr, /#1: mark:bridge-ready \d+ ms/);
            assert.match(inTime.stderr, /✓ mark:bridge-ready: \d+ ms, within 20000 ms/);

            assert.equal(late.code, 1, late.stderr);
            assert.deepEqual(checksOf(late.stdout), [
                ['mark:bridge-ready', 'fail'],
                ['mark:auth-ready', 'fail'],
            ]);
            assert.match(late.stderr, /✗ mark:auth-ready: not measured/);
            assert.match(xml, /tests="2" failures="2" errors="0" skipped="0"/);
            assert.match(xml, /name="mark:bridge-ready"><failure message="\d+ ms, over the budget/);
        });
    });

    it('Given the budget and the network of the config, Then they count as for vitals, and the report says that the network is simulated', async () => {
        await inProject(async (project, origin, read) => {
            fs.writeFileSync(
                path.join(project, 'webview-lens.config.json'),
                JSON.stringify({
                    local: `${origin}/text`,
                    budget: 'fcp=20000',
                    throttle: '3g',
                    cpu: 4,
                }),
            );

            const { code, stdout } = await run(['--runs', '1', '--artifacts', 'out'], project);
            const folder = 'budget-text-3g-iphone-16-pro';
            const report = rec(parseJson(read(folder, 'report.json')));

            assert.equal(code, 0, stdout);
            assert.equal(rec(report?.setup)?.throttle, '3g');
            assert.ok(Number(rec(report?.row)?.FCP) >= 300);
            assert.match(read(folder, 'junit.xml'), /name="network" value="3g \(simulated\)"/);
            assert.match(stdout, /"cpu": 4 of the config is for a phone/);
        });
    });

    it('Given a budget of the config that was made for a phone, Then CLS in it fails with what to do, and a budget without it on the command line passes', async () => {
        await inProject(async (project, origin) => {
            fs.writeFileSync(
                path.join(project, 'webview-lens.config.json'),
                JSON.stringify({ budget: 'fcp=20000,cls=0.1' }),
            );

            const audit = (...more: string[]) =>
                run([`${origin}/text`, '--runs', '1', ...more], project);
            const [shared, own] = await Promise.all([audit(), audit('--budget', 'fcp=20000')]);

            assert.equal(shared.code, 1, shared.stderr);
            assert.match(shared.stdout, /✓ FCP: /);
            assert.match(shared.stdout, /✗ CLS: not measured: .*Leave CLS out: --budget/);
            assert.match(shared.stdout, /Result: 1 over budget or not measured/);
            assert.equal(own.code, 0, own.stderr);
        });
    });

    it('Given a budget that cannot be measured here, Then nothing has passed', async () => {
        await inProject(
            async (project, origin, read) => {
                const { code, stdout } = await run(
                    [`${origin}/text`, '--budget', 'lcp=2500', '--runs', '1', '--artifacts', 'out'],
                    project,
                );

                assert.equal(code, 1);
                assert.match(stdout, /✗ LCP: not measured: this WebKit does not measure LCP/);
                assert.match(
                    read('budget-text-iphone-16-pro', 'junit.xml'),
                    /failures="1" errors="0"/,
                );
            },
            { entryTypes: ['navigation'] },
        );
    });
});

describe('Feature: an audit looks at a page after its form', { concurrency: 3 }, () => {
    const filled = (origin: string) => [
        'screen',
        `${origin}/form`,
        '--fill',
        '[name="user[email]"]=typed@example.test',
        '--press',
        '#next',
    ];

    it('Given a filled form, Then its picture is another one than that of the empty page, and what was typed is in no report', async () => {
        await inProject(async (project, origin, read) => {
            const kept = await run([...filled(origin), '--update-baseline'], project);

            assert.equal(kept.code, 0, kept.stderr);
            assert.match(kept.stdout, /form-filled\.iphone-16-pro@1/);

            const { code, stdout, stderr } = await run(
                [...filled(origin), '--json', '--artifacts', 'out'],
                project,
            );
            const report = rec(parseJson(stdout));
            const folder = 'screen-form-filled-iphone-16-pro';

            assert.equal(code, 0, stderr);
            assert.deepEqual(report?.setup, {
                throttle: null,
                filled: ['[name="user[email]"]'],
                offline: false,
                pressed: '#next',
            });
            assert.match(stderr, /Filled in \[name="user\[email\]"\]/);
            assert.doesNotMatch(
                stdout + stderr + read(folder, 'junit.xml') + read(folder, 'report.json'),
                /typed@example/,
            );
        });
    });

    it('Given a lost network, Then the page is seen without it, under a name of its own', async () => {
        await inProject(async (project, origin, read) => {
            const { code, stdout } = await run(
                [...filled(origin), '--offline', '--throttle', 'fast-4g', '--artifacts', 'out'],
                project,
            );
            const folder = 'screen-form-filled-offline-iphone-16-pro';

            // There is no kept picture yet.
            assert.equal(code, 1);
            assert.match(stdout, /There is no .*form-filled-offline\./);
            assert.match(
                read(folder, 'junit.xml'),
                /name="network" value="fast-4g, then offline \(simulated\)"/,
            );
        });
    });

    it('Given a field that cannot be filled in, Then the audit did not run, and says why without the value', async () => {
        await inProject(async (project, origin, read) => {
            const { code, stderr } = await run(
                ['screen', `${origin}/form`, '--fill', '#secret=V4LUE', '--artifacts', 'out'],
                project,
            );
            const report = read('screen-form-filled-iphone-16-pro', 'report.json');

            assert.equal(code, 1);
            assert.match(stderr, /--fill "#secret": it is for a password/);
            assert.match(report, /signing in is not possible here yet/);
            assert.doesNotMatch(stderr + report, /V4LUE/);
        });
    });

    it('Given a page that is loaded again while it is checked, Then that is no result', async () => {
        await inProject(async (project, origin) => {
            const { code, stderr } = await run(
                ['screen', `${origin}/reloads?after=900`, '--press', '#go', '--update-baseline'],
                project,
            );

            assert.equal(code, 1);
            assert.match(stderr, /loaded again after it was prepared/);
            assert.equal(fs.existsSync(path.join(project, 'webview-lens-baseline')), false);
        });
    });

    it('Given a keyboard, Then the fields are checked after the form is filled in, on a slow network too', async () => {
        const keyboard = await startKeyboardPages();

        try {
            await inProject(async (project) => {
                const { code, stdout, stderr } = await run(
                    [
                        'keyboard',
                        `${keyboard.origin}/recipe`,
                        '--fill',
                        '#email=a@example.test',
                        '--throttle',
                        'slow-4g',
                        '--json',
                    ],
                    project,
                );
                const report = rec(parseJson(stdout));

                assert.equal(code, 0, stderr);
                assert.equal(rec(report?.setup)?.throttle, 'slow-4g');
                assert.equal(report?.name, 'keyboard-overlay-recipe-filled-iphone-16-pro');
            });
        } finally {
            keyboard.close();
        }
    });
});

describe('The flags of a prepared page', () => {
    it('a selector may hold = in brackets and quotes; the value is the rest as it is', () => {
        assert.deepEqual(parseFill('#a=b=c'), { selector: '#a', value: 'b=c' });
        assert.deepEqual(parseFill('[name="x]=y"] = z'), {
            selector: '[name="x]=y"]',
            value: ' z',
        });
        assert.deepEqual(parseFill('#a='), { selector: '#a', value: '' });
        for (const wrong of ['V4LUE', '=V4LUE', '[name=V4LUE]', '']) {
            assert.throws(
                () => parseFill(wrong),
                (error: Error) =>
                    /Expected --fill/.test(error.message) && !error.message.includes('V4LUE'),
            );
        }
    });

    it('Given flags that do not belong together, Then nothing starts and one line says so', async () => {
        await inProject(async (project) => {
            const budget = ['--budget', 'lcp=1'];

            await Promise.all(
                (
                    [
                        [[], /Expected webview-lens audit keyboard/],
                        [['http://localhost:1'], /--budget lcp=2500/],
                        [['http://localhost:1', 'more', ...budget], /one address/],
                        [['screen', ...budget], /--budget is for audit \[url\] and vitals/],
                        [[...budget, '--offline'], /--offline is for audit keyboard and audit scr/],
                        [[...budget, '--fill', '#a=b'], /--fill is for .*not for audit --budget/],
                        [[...budget, '--element', '#a'], /--element is for audit screen/],
                        [[...budget, '--cpu', '4'], /--cpu is not supported here/],
                        [[...budget, '--interact', '5'], /--interact is not supported here/],
                        [['--budget', 'speed=1'], /Unknown budget metric "speed".*mark:speed/],
                        [['--budget', 'mark:speed'], /Invalid budget value "" for mark:speed/],
                        [['--budget', ','], /Expected --budget with a metric/],
                        [['screen', '--throttle', 'slow'], /--throttle "slow"/],
                        [['screen', '--press', ''], /Expected --press/],
                        [['keyboard', '--mode', 'native', '--offline'], /--offline .*native/],
                        [['keyboard', '--mode', 'native', '--fill', '#a=b'], /--fill .*native/],
                    ] as const
                ).map(async ([args, expected]) => {
                    const { code, stdout, stderr } = await run(args, project);

                    assert.equal(code, 1, args.join(' '));
                    assert.equal(stdout, '');
                    assert.match(stderr, expected);
                    assert.equal(stderr.trim().split('\n').length, 1, stderr);
                }),
            );
        });
    });

    it('are in --help', () => {
        for (const text of ['audit [url] --budget', '--fill', '--press', '--offline']) {
            assert.ok(HELP.includes(text), text);
        }
    });
});
