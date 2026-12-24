// `webview-lens audit` in a CI job: the real CLI in its own process, with a stand-in for Playwright. What a
// job reads is checked: the exit code, stdout, and the files that it keeps.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { HELP } from '../../src/cli/help.ts';
import { decodePng } from '../../src/node/png.ts';
import { list, parseJson, rec, str } from '../../src/shared/decode.ts';
import {
    createEmptyProject,
    createFakePlaywright,
    type FakePlaywrightOptions,
} from '../helpers/fake-playwright.ts';
import { freePort } from '../helpers/fake-webview.ts';
import { startKeyboardPages } from '../helpers/keyboard-pages.ts';
import { startLabPages } from '../helpers/lab-pages.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const KEPT = `cart.iphone-16-pro@1.${process.platform}.webkit-27.2.png`;

const start = (args: readonly string[], cwd: string) => {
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

    return { child, output, ended: once(child, 'close') };
};

const run = async (args: readonly string[], cwd: string) => {
    const { child, output, ended } = start(args, cwd);

    await ended;

    return { code: child.exitCode, ...output };
};

/** A project with a job's folder for what it keeps. */
const inProject = async (
    work: (
        project: string,
        job: (name: string) => {
            files: string[];
            read: (file: string) => string;
            json: Record<string, unknown>;
        },
    ) => Promise<void>,
    options: FakePlaywrightOptions = {},
) => {
    const { project, remove } = createFakePlaywright(options);
    const job = (name: string) => {
        const dir = path.join(project, 'out', name);
        const read = (file: string) => fs.readFileSync(path.join(dir, file), 'utf8');

        return {
            files: fs.readdirSync(dir).toSorted(),
            read,
            json: rec(parseJson(read('report.json'))) ?? {},
        };
    };

    try {
        await work(project, job);
    } finally {
        remove();
    }
};

describe('Feature: a CI job learns that a keyboard covers a page', () => {
    it('Given a covered button, When the job runs, Then the code is 1, stdout is one JSON document, and the folder has the report, JUnit XML and pictures', async () => {
        const pages = await startKeyboardPages();

        try {
            await inProject(async (project, job) => {
                const { code, stdout, stderr } = await run(
                    [
                        'keyboard',
                        `${pages.origin}/plain?token=SYNTH`,
                        '--json',
                        '--artifacts',
                        'out',
                    ],
                    project,
                );
                const report = rec(parseJson(stdout));
                const { files, read, json } = job('keyboard-overlay-plain-iphone-16-pro');

                assert.equal(code, 1, stderr);
                assert.match(stderr, /✗ button: button#pay/);
                assert.deepEqual(files, [
                    '1-input-email-portrait.png',
                    '2-input-comment-landscape.png',
                    '2-input-comment-portrait.png',
                    'junit.xml',
                    'report.json',
                ]);
                assert.deepEqual(json, report);
                assert.equal(json.schemaVersion, 1);
                assert.equal(json.command, 'audit');
                assert.equal(json.subject, 'keyboard');
                assert.equal(json.ok, false);
                assert.equal(json.error, null);
                assert.equal(json.page, `${pages.origin}/plain`);
                assert.deepEqual(json.lab, {
                    device: 'iphone-16-pro@1',
                    os: process.platform,
                    webkit: '27.2',
                    playwright: '1.66.1',
                });
                // A reader of the report is told as well that no iPhone was asked.
                assert.equal(rec(json.signals)?.keyboard, 'simulated');
                assert.deepEqual(
                    list(rec)(json.fields)?.map(({ field }) => field),
                    ['input#email', 'input#comment'],
                );

                const xml = read('junit.xml');

                assert.match(xml, /tests="10" failures="6" errors="0"/);
                assert.match(
                    xml,
                    /classname="input#email" name="button"><failure [^>]*>[^<]*\n1-input-email-portrait\.png</,
                );
                assert.match(
                    xml,
                    /classname="input#comment" name="orientation"><failure [^>]*>[^<]*\n2-input-comment-landscape\.png</,
                );
                assert.doesNotMatch(stdout + xml, /SYNTH/);
            });
        } finally {
            pages.close();
        }
    });

    it('Given a page that passes, Then the code is 0, there are no pictures, and those of the run before are gone', async () => {
        const pages = await startKeyboardPages();

        try {
            await inProject(async (project, job) => {
                const dir = path.join(project, 'out', 'keyboard-overlay-pay-iphone-16-pro');

                fs.mkdirSync(dir, { recursive: true });
                for (const file of ['1-input-email-portrait.png', 'report.json', 'notes.txt'])
                    fs.writeFileSync(path.join(dir, file), 'before');

                const { code, stdout } = await run(
                    ['keyboard', `${pages.origin}/recipe`, '--name', 'pay', '--artifacts', 'out'],
                    project,
                );
                const { files, json, read } = job('keyboard-overlay-pay-iphone-16-pro');

                assert.equal(code, 0, stdout);
                assert.deepEqual(files, ['junit.xml', 'notes.txt', 'report.json']);
                assert.equal(json.ok, true);
                assert.match(read('junit.xml'), /failures="0" errors="0"/);
                assert.match(stdout, /Report: .*keyboard-overlay-pay-iphone-16-pro/);
            });
        } finally {
            pages.close();
        }
    });
});

describe('Feature: a CI job learns that a page looks different', () => {
    it('Given no kept picture, Then nothing has passed; kept once, the same page passes and a changed one fails with three pictures', async () => {
        const pages = await startLabPages();
        const cart = ['screen', `${pages.origin}/cart`, '--artifacts', 'out'];

        try {
            await inProject(async (project, job) => {
                const name = 'screen-cart-iphone-16-pro';
                const kept = path.join(project, 'webview-lens-baseline', KEPT);
                const first = await run(cart, project);

                assert.equal(first.code, 1);
                assert.match(
                    first.stdout,
                    /✗ There is no .*nothing was compared.*--update-baseline/,
                );
                assert.equal(job(name).json.status, 'no-baseline');
                // Named as it has to be: a Mac cannot make the picture of a job on Linux.
                assert.deepEqual(job(name).files, [KEPT, 'junit.xml', 'report.json']);
                assert.equal(fs.existsSync(kept), false);

                const update = await run([...cart, '--update-baseline'], project);

                assert.equal(update.code, 0);
                assert.match(update.stdout, /✓ Kept as .*look at it before you commit it/);
                assert.equal(decodePng(fs.readFileSync(kept)).height, 681);

                const same = await run(cart, project);

                assert.equal(same.code, 0, same.stdout);
                assert.deepEqual(job(name).files, ['junit.xml', 'report.json']);
                assert.equal(job(name).json.status, 'same');

                pages.show('/cart', '/cart-broken');

                const changed = await run([...cart, '--json'], project);
                const { files, json, read } = job(name);

                assert.equal(changed.code, 1);
                assert.deepEqual(files, [
                    'actual.png',
                    'difference.png',
                    'expected.png',
                    'junit.xml',
                    'report.json',
                ]);
                assert.deepEqual(json, rec(parseJson(changed.stdout)));
                assert.equal(json.status, 'changed');
                assert.equal(json.baseline, `webview-lens-baseline/${KEPT}`);
                assert.deepEqual(rec(json.difference)?.area, {
                    x: 0,
                    y: 100,
                    width: 402,
                    height: 50,
                });
                assert.match(
                    read('junit.xml'),
                    /<failure message="The page does not look as in [^"]*: 20100 px differ \(7\.34 %\), all in 402x50 px at 0,100 from the top left">/,
                );
            });
        } finally {
            pages.close();
        }
    });

    it('Given a picture of another system or one that is not there in full, Then it says so and nothing has passed', async () => {
        const pages = await startLabPages();
        const cart = ['screen', `${pages.origin}/cart`];

        try {
            await inProject(async (project) => {
                const dir = path.join(project, 'webview-lens-baseline');

                fs.mkdirSync(dir);
                fs.writeFileSync(path.join(dir, 'cart.iphone-16-pro@1.other.webkit-27.2.png'), '');

                const other = await run(cart, project);

                assert.equal(other.code, 1);
                assert.match(
                    other.stdout,
                    /there is cart\.iphone-16-pro@1\.other\.webkit-27\.2\.png/,
                );

                fs.writeFileSync(
                    path.join(dir, KEPT),
                    'version https://git-lfs.github.com/spec/v1\n',
                );

                const pointer = await run([...cart, '--artifacts', 'out'], project);

                assert.equal(pointer.code, 1);
                assert.match(
                    pointer.stderr,
                    /webkit-27\.2\.png: The picture cannot be read: it is no PNG/,
                );
            });
        } finally {
            pages.close();
        }
    });

    it('Given an error page, Then it is not kept in place of the page', async () => {
        const pages = await startLabPages();

        try {
            await inProject(async (project) => {
                const { code, stderr } = await run(
                    ['screen', `${pages.origin}/down`, '--update-baseline'],
                    project,
                );

                assert.equal(code, 1);
                assert.match(stderr, /server answered 500/);
                assert.equal(fs.existsSync(path.join(project, 'webview-lens-baseline')), false);
            });
        } finally {
            pages.close();
        }
    });
});

describe('Feature: an audit that could not run is no pass either', () => {
    it('Given no Playwright, no page or a stopped job, Then the report says why, or there is none', async () => {
        const { project, remove } = createEmptyProject();

        try {
            const { code, stdout, stderr } = await run(
                ['screen', 'http://localhost:1/cart', '--json', '--artifacts', 'out'],
                project,
            );
            const dir = path.join(project, 'out', 'screen-cart-iphone-16-pro');
            const report = rec(parseJson(stdout));

            assert.equal(code, 1);
            assert.match(stderr, /npm install --save-dev playwright/);
            assert.equal(report?.ok, false);
            assert.match(str(report?.error) ?? '', /npm install --save-dev playwright/);
            assert.match(
                fs.readFileSync(path.join(dir, 'junit.xml'), 'utf8'),
                /tests="1" failures="0" errors="1".*[\s\S]*<error message="/,
            );
        } finally {
            remove();
        }
    });

    it('Given a job that is stopped, Then the code is 130 and no report of an earlier run is left', async () => {
        const pages = await startLabPages();

        try {
            await inProject(async (project) => {
                const dir = path.join(project, 'out', 'screen-restless-iphone-16-pro');

                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(path.join(dir, 'report.json'), '{"ok":true}');

                const { child, output, ended } = start(
                    ['screen', `${pages.origin}/restless`, '--artifacts', 'out'],
                    project,
                );

                child.stdout.on('data', () => {
                    if (output.stdout.includes('Opening')) child.kill('SIGINT');
                });
                await ended;
                assert.deepEqual(fs.readdirSync(dir), []);
                // Windows has no signals: the process is ended without a word.
                if (process.platform !== 'win32') assert.equal(child.exitCode, 130);
            });
        } finally {
            pages.close();
        }
    });

    it('Given a server that the command starts and a stand, Then stdout still holds the JSON alone', async () => {
        await inProject(async (project) => {
            const port = await freePort();

            fs.writeFileSync(
                path.join(project, 'server.mjs'),
                `import http from 'node:http';
                http.createServer((_, response) => {
                    response.writeHead(200, { 'content-type': 'text/html' }).end('<div style="height:900px;background:#888888"></div>');
                }).listen(${port}, () => console.log('ready'));`,
            );

            const { code, stdout, stderr } = await run(
                [
                    'screen',
                    `http://localhost:${port}/`,
                    '--remote',
                    'https://stand.example.test',
                    '--cmd',
                    'node server.mjs',
                    '--update-baseline',
                    '--json',
                ],
                project,
            );
            const report = rec(parseJson(stdout));

            assert.equal(code, 0, stderr);
            assert.equal(report?.status, 'updated');
            assert.equal(report?.page, 'https://stand.example.test/');
            assert.match(stderr, /\[server\] ready/);
        });
    });

    it('Given flags that do not belong together, Then nothing starts and one line says so', async () => {
        await inProject(async (project) => {
            for (const [args, expected] of [
                [
                    ['screen', '--mode', 'resize'],
                    /--mode is for audit keyboard, not for audit screen/,
                ],
                [['screen', '--scenario', 'text'], /--scenario is for audit keyboard/],
                [['keyboard', '--element', '#a'], /--element is for audit screen/],
                [['keyboard', '--update-baseline'], /--update-baseline is for audit screen/],
                [['screen', '--max-diff', '100'], /--max-diff "100"/],
                [['screen', '--max-diff', 'few'], /--max-diff "few"/],
                [['screen', '--max-diff', ''], /--max-diff ""/],
                [['screen', '--name', '//'], /--name "\/\/"/],
                [['screen', '--artifacts', ''], /--artifacts/],
                [['screen', 'http://localhost:1', 'more'], /audit screen/],
            ] as const) {
                const { code, stdout, stderr } = await run(args, project);

                assert.equal(code, 1, args.join(' '));
                assert.equal(stdout, '');
                assert.match(stderr, expected);
                assert.equal(stderr.trim().split('\n').length, 1, stderr);
            }
        });
    });

    it('The command and its flags are in --help', () => {
        for (const text of [
            'audit screen',
            '--element',
            '--baseline',
            '--update-baseline',
            '--max-diff',
            '--name',
            '--artifacts',
        ]) {
            assert.ok(HELP.includes(text), text);
        }
    });
});
