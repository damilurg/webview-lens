// `webview-lens emulate ios`: the real CLI in its own process, with a stand-in for Playwright.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { describe, it } from 'node:test';
import path from 'node:path';

import { HELP } from '../../src/cli/help.ts';
import { DEVICE_PROFILES } from '../../src/core/device-profile.ts';
import { sleep } from '../../src/shared/utils.ts';
import { createEmptyProject, createFakePlaywright } from '../helpers/fake-playwright.ts';
import { freePort } from '../helpers/fake-webview.ts';
import { startLocalProject } from '../helpers/local-project.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const CLI = path.join(ROOT, 'src/cli.ts');

const start = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}) => {
    const child = spawn(process.execPath, [CLI, ...args], {
        cwd,
        // NODE_PATH: the computer may have a Playwright of its own.
        env: { ...process.env, LOCAL_URL: '', NODE_PATH: '', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        // A command that does not end fails its test and is not left behind.
        timeout: 30_000,
        killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));

    return { child, ended: once(child, 'close'), stdout: () => stdout, stderr: () => stderr };
};

const run = async (args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv) => {
    const { child, ended, stdout, stderr } = start(args, cwd, env);

    await ended;

    return { code: child.exitCode, stdout: stdout(), stderr: stderr() };
};

const startServer = async () => {
    const server = http.createServer((_, response) => {
        response.writeHead(200, { 'content-type': 'text/html' }).end('<title>Local</title>');
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const address = server.address();

    assert.ok(address !== null && typeof address === 'object');

    return {
        url: `http://127.0.0.1:${address.port}`,
        close: () => {
            server.closeAllConnections();
            server.close();
        },
    };
};

describe('Feature: a page in WebKit without an iPhone', () => {
    it('Given no Playwright, When `emulate ios` runs, Then it says how to get it, in one line, and exits 1', async () => {
        const { project, remove } = createEmptyProject();

        try {
            const { code, stdout, stderr } = await run(['emulate', 'ios'], project);

            assert.equal(code, 1);
            assert.equal(stdout, '');
            assert.match(
                stderr,
                /npm install --save-dev playwright.*npx playwright install webkit/,
            );
            assert.equal(stderr.trim().split('\n').length, 1, stderr);
        } finally {
            remove();
        }
    });

    it('Given Playwright without its browser, Then the command to download it is there and it exits 1', async () => {
        const { project, remove } = createFakePlaywright({ browser: 'missing' });

        try {
            const { code, stderr } = await run(['emulate', 'ios'], project);

            assert.equal(code, 1);
            assert.match(stderr, /npx playwright install webkit/);
        } finally {
            remove();
        }
    });

    it('Given a local page, When its window is closed, Then the command ends with 0 and has said that this is not an iPhone', async () => {
        const server = await startServer();
        const { project, calls, remove } = createFakePlaywright({ closeWindowAfterMs: 50 });

        try {
            const { code, stdout, stderr } = await run(['emulate', 'ios', server.url], project);

            assert.equal(code, 0, stderr);
            assert.match(stdout, /WebKit from Playwright 1\.66\.1/);
            assert.match(stdout, /iPhone 16 Pro \(iphone-16-pro@1\)/);
            assert.match(stdout, /Engine: WebKit 27\.2$/m);
            assert.match(stdout, /not an iPhone/);
            assert.ok(stdout.includes(server.url), stdout);

            const made = calls();

            assert.equal(made.find(({ call }) => call === 'launch')?.headless, false);
            assert.deepEqual(made.find(({ call }) => call === 'newContext')?.viewport, {
                width: 402,
                height: 681,
            });
            assert.equal(made.at(-1)?.call, 'browser.close');
        } finally {
            remove();
            server.close();
        }
    });

    it('Given no address, Then it opens the local server of the project, as `dev` does', async () => {
        const server = await startServer();
        const { project, calls, remove } = createFakePlaywright({ closeWindowAfterMs: 50 });

        try {
            const { code, stderr } = await run(['emulate', 'ios'], project, {
                LOCAL_URL: server.url,
            });

            assert.equal(code, 0, stderr);
            assert.equal(calls().find(({ call }) => call === 'goto')?.url, server.url);
        } finally {
            remove();
            server.close();
        }
    });

    it(
        'Given an open page, When the command is stopped, Then the browser is closed and it exits 0',
        {
            // Windows ends a process on a signal without telling it.
            skip: process.platform === 'win32',
        },
        async () => {
            const server = await startServer();
            const { project, calls, remove } = createFakePlaywright();

            try {
                for (const signal of ['SIGINT', 'SIGTERM'] as const) {
                    const { child, ended, stdout, stderr } = start(
                        ['emulate', 'ios', server.url],
                        project,
                    );
                    const deadline = Date.now() + 15_000;

                    while (!stdout().includes('Ctrl+C') && Date.now() < deadline) await sleep(20);
                    child.kill(signal);
                    await ended;
                    assert.equal(child.exitCode, 0, stderr());
                    assert.equal(calls().at(-1)?.call, 'browser.close', signal);
                }
            } finally {
                remove();
                server.close();
            }
        },
    );

    it('Given the wrong arguments, Then nothing is started and the message says what is expected', async () => {
        const { project, calls, remove } = createFakePlaywright();

        try {
            for (const [args, expected] of [
                [['emulate'], /emulate ios/],
                [['emulate', 'android'], /only.*ios/i],
                [['emulate', 'ios', 'localhost:5173'], /http:\/\/localhost:5173/],
                [['emulate', 'ios', 'file:///etc/hosts'], /http/],
                [['emulate', 'ios', 'http://localhost:1', 'more'], /emulate ios/],
                [['emulate', 'ios', '--device', 'iphone-4'], /iphone-4.*iphone-16-pro@1/],
                [['devices', '--device', 'iphone-16'], /--device works with: emulate/],
            ] as const) {
                const { code, stderr } = await run(args, project);

                assert.equal(code, 1, args.join(' '));
                assert.match(stderr, expected);
            }
            assert.deepEqual(calls(), []);
        } finally {
            remove();
        }
    });

    it('Given --remote, Then the window is at the stand, the local server answers and the terminal shows it', async () => {
        const local = await startLocalProject();
        const { project, calls, remove } = createFakePlaywright({ closeWindowAfterMs: 600 });
        const stand = 'https://stand.example.test';

        try {
            for (const address of [`${local.origin}/old`, `${stand}/old`]) {
                const { code, stdout, stderr } = await run(
                    ['emulate', 'ios', address, '--remote', stand, '--bypass', '/api'],
                    project,
                    { LOCAL_URL: local.origin },
                );

                assert.equal(code, 0, stderr);
                assert.equal(stderr, '');
                assert.ok(stdout.includes(`${stand} is answered by ${local.origin}`), stdout);
                assert.match(stdout, /--bypass is not used here/);
                assert.match(stdout, /^302 GET \/old$/m);
                assert.match(stdout, /^200 GET \/new$/m);
                assert.equal(
                    calls().findLast(({ call }) => call === 'document')?.url,
                    `${stand}/new?from=old`,
                );
            }
        } finally {
            remove();
            await local.close();
        }
    });

    it('Given --remote with base paths, Then the window opens the same page below the base of the stand', async () => {
        const local = await startLocalProject();
        const { project, calls, remove } = createFakePlaywright({ closeWindowAfterMs: 50 });

        try {
            const { code, stderr } = await run(
                [
                    'emulate',
                    'ios',
                    `${local.origin}/data.json?a=1`,
                    '--remote',
                    'https://stand.example.test',
                    '--remote-base',
                    'shop',
                ],
                project,
            );

            assert.equal(code, 0, stderr);
            assert.equal(
                calls().find(({ call }) => call === 'goto')?.url,
                'https://stand.example.test/shop/data.json?a=1',
            );
            assert.equal(local.asked[0]?.path, '/data.json?a=1');
        } finally {
            remove();
            await local.close();
        }
    });

    it('Given a server that is not started yet, Then --cmd starts it, and it ends with the window', async () => {
        const { project, remove } = createFakePlaywright({ closeWindowAfterMs: 50 });
        const port = await freePort();
        const code = `require('node:http').createServer((_, r) => r.end('<title>Late</title>')).listen(${port}, 'localhost')`;

        try {
            const result = await run(
                [
                    'emulate',
                    'ios',
                    `http://localhost:${port}`,
                    '--cmd',
                    `"${process.execPath}" -e "${code}"`,
                ],
                project,
            );

            assert.equal(result.code, 0, result.stderr);
            assert.match(result.stdout, /Starting the local server/);
            assert.match(result.stdout, /Opened/);
            await assert.rejects(fetch(`http://localhost:${port}`));
        } finally {
            remove();
        }
    });

    it('Given a local page that sends the window elsewhere, Then the terminal says so without the path', async () => {
        const other = await startServer();
        const local = await startLocalProject(() => ({
            '/': [302, { location: `${other.url}/?code=secret` }],
        }));
        const { project, remove } = createFakePlaywright({ closeWindowAfterMs: 300 });

        try {
            const { code, stdout } = await run(['emulate', 'ios', local.origin], project);

            assert.equal(code, 0);
            assert.match(
                stdout,
                /The page went to http:\/\/127\.0\.0\.1:\d+: this is not your local/,
            );
            assert.doesNotMatch(stdout, /secret/);
        } finally {
            remove();
            other.close();
            await local.close();
        }
    });

    it('Given --remote that cannot work, Then nothing is started and the reason is one line', async () => {
        const { project, calls, remove } = createFakePlaywright({ version: '1.59.0' });

        try {
            for (const [remote, expected] of [
                ['https://stand.example.test', /1\.59\.0.*--remote.*1\.60/],
                ['http://localhost:3000', /is the local server itself/],
                ['shop://stand', /http:\/\/ or https:\/\//],
            ] as const) {
                const { code, stderr } = await run(['emulate', 'ios', '--remote', remote], project);

                assert.equal(code, 1, remote);
                assert.match(stderr, expected);
                assert.equal(stderr.trim().split('\n').length, 1, stderr);
            }
            assert.deepEqual(calls(), []);
        } finally {
            remove();
        }
    });

    it('Given Playwright in the project, When the other commands run, Then it is not even loaded', async () => {
        const { project, calls, remove } = createFakePlaywright();
        // No phone tools, not even those of an Android SDK or a home folder: how the commands end does
        // not matter here, and an adb server that they start would stay behind and, on Windows, hold
        // the folder it was started in.
        const env = {
            ADB: '',
            ANDROID_HOME: '',
            ANDROID_SDK_ROOT: '',
            PATH: project,
            HOME: project,
            USERPROFILE: project,
            LOCALAPPDATA: project,
        };

        try {
            const outputs = await Promise.all(
                [
                    ['--help'],
                    ['--version'],
                    ['init'],
                    ['devices'],
                    ['doctor', '--platform', 'android'],
                    ['pair', 'ios'],
                ].map((args) => run(args, project, env)),
            );

            assert.match(outputs[0]?.stdout ?? '', /emulate ios \[url\].*not an iPhone/);
            assert.deepEqual(calls(), []);
        } finally {
            remove();
        }
    });

    it('The commands that install Playwright install it: with --save-dev, wherever they are given', () => {
        // Without the flag npm 11 and 12 say "up to date" and install nothing in this repository, where
        // package.json names Playwright as an optional peer.
        const texts = [
            HELP,
            ...[
                'CONTRIBUTING.md',
                'llms.txt',
                'docs/getting-started.md',
                'docs/ru/getting-started.md',
            ].map((file) => fs.readFileSync(path.join(ROOT, file), 'utf8')),
        ];

        for (const text of texts) {
            const commands = text.match(/npm (?:install|i) [^\n`&]*playwright/g) ?? [];

            assert.ok(commands.length > 0);
            for (const command of commands) assert.match(command, / --save-dev /);
        }
    });

    it('Every device profile is in --help', () => {
        for (const { name } of DEVICE_PROFILES) assert.ok(HELP.includes(name), name);
    });
});
