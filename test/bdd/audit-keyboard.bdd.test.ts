// `webview-lens audit keyboard`: the real CLI in its own process, with a stand-in for Playwright and
// a page of the phone that answers as the inspector does.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { describe, it } from 'node:test';

import { HELP } from '../../src/cli/help.ts';
import { auditNativeKeyboard } from '../../src/node/keyboard-audit.ts';
import { createFakePlaywright } from '../helpers/fake-playwright.ts';
import { startKeyboardPages } from '../helpers/keyboard-pages.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');

const run = async (args: readonly string[], cwd: string) => {
    const child = spawn(process.execPath, [CLI, 'audit', ...args], {
        cwd,
        env: { ...process.env, LOCAL_URL: '', NODE_PATH: '', ADB: path.join(cwd, 'no-adb') },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    await once(child, 'close');

    return { code: child.exitCode, stdout, stderr };
};

describe('Feature: what a keyboard would cover, without a phone', () => {
    it('Given a page with a bar at its bottom, When the keyboard is simulated, Then the covered button is a problem, the code is 1 and the report says what was simulated', async () => {
        const pages = await startKeyboardPages();
        const { project, calls, remove } = createFakePlaywright();

        try {
            const { code, stdout, stderr } = await run(
                ['keyboard', `${pages.origin}/plain`],
                project,
            );

            assert.equal(code, 1, stderr);
            assert.match(stdout, /not from an iPhone/);
            assert.match(stdout, /Synthetic keyboard.*403 px/);
            assert.match(stdout, /Not imitated.*safe area/);
            assert.match(stdout, /✗ button: button#pay/);
            assert.match(stdout, /not a pass on an iPhone/);
            assert.equal(calls().find(({ call }) => call === 'launch')?.headless, true);
            assert.equal(calls().at(-1)?.call, 'browser.close');
        } finally {
            remove();
            pages.close();
        }
    });

    it('Given a page that follows the recipe, Then the code is 0 and the report still says that this is not an iPhone', async () => {
        const pages = await startKeyboardPages();
        const { project, remove } = createFakePlaywright();

        try {
            const { code, stdout, stderr } = await run(
                ['keyboard', `${pages.origin}/recipe`],
                project,
            );

            assert.equal(code, 0, stdout + stderr);
            assert.doesNotMatch(stdout, /^ {2}✗/m);
            assert.match(stdout, /not a pass on an iPhone/);
        } finally {
            remove();
            pages.close();
        }
    });

    it('Given WebKit on this computer, When a real keyboard is asked of it, Then it is unsupported: no pass, nothing started', async () => {
        const { project, calls, remove } = createFakePlaywright();

        try {
            const { code, stdout, stderr } = await run(
                ['keyboard', 'http://localhost:1', '--mode', 'native'],
                project,
            );

            assert.equal(code, 1);
            assert.equal(stdout, '');
            assert.match(stderr, /not supported.*WebKit.*phone/);
            assert.deepEqual(calls(), []);
        } finally {
            remove();
        }
    });

    it('Given the wrong arguments, Then nothing is started and one line says what is expected', async () => {
        const { project, calls, remove } = createFakePlaywright();

        try {
            for (const [args, expected] of [
                [[], /audit keyboard/],
                [['pages'], /audit keyboard/],
                [['keyboard', 'http://localhost:1', 'more'], /audit keyboard/],
                [['keyboard', 'localhost:5173'], /http:\/\/localhost:5173/],
                [['keyboard', '--mode', 'real'], /overlay, resize, native/],
                [['keyboard', '--scenario', 'pin'], /text, numeric/],
                [['keyboard', '--keyboard-height', '0'], /--keyboard-height/],
                [['keyboard', '--keyboard-height', '700'], /--keyboard-height.*680/],
                [
                    ['keyboard', '--mode', 'native', '--device', 'iphone-16'],
                    /--device.*not.*native/,
                ],
            ] as const) {
                const { code, stderr } = await run(args, project);

                assert.equal(code, 1, args.join(' '));
                assert.match(stderr, expected);
                assert.equal(stderr.trim().split('\n').length, 1, stderr);
            }
            assert.deepEqual(calls(), []);
        } finally {
            remove();
        }
    });

    it('The command and its flags are in --help', () => {
        for (const text of [
            'audit keyboard',
            '--mode',
            '--scenario',
            '--button',
            '--keyboard-height',
        ]) {
            assert.ok(HELP.includes(text), text);
        }
    });
});

describe('Feature: the same checks with the real keyboard of a phone', () => {
    const closedPage = {
        hasTarget: false,
        open: false,
        keyboardHeight: 0,
        visibleTop: 0,
        visibleBottom: 714,
        focus: null,
        bars: [],
        buttons: [],
        end: null,
    };
    const field = {
        name: 'input#email',
        top: 100,
        bottom: 140,
        room: 0,
        clearTop: 0,
        clearBottom: 345,
    };
    const openPage = {
        ...closedPage,
        open: true,
        keyboardHeight: 369,
        visibleBottom: 345,
        focus: field,
        buttons: [{ name: 'button#pay', top: 654, bottom: 714, room: 0 }],
    };
    /** Answers one reading after the other, the last one again and again. */
    const phone = (readings: readonly object[]) => {
        const left = [...readings];
        const lines: string[] = [];

        return {
            lines,
            log: (line: string) => lines.push(line),
            session: {
                closed: new Promise<void>(() => undefined),
                evaluate: async (expression: string) => {
                    if (!expression.includes('.read(')) return JSON.stringify({ ok: true });

                    return JSON.stringify(left.length > 1 ? left.shift() : left[0]);
                },
            },
        };
    };

    it('Given a tap on a field, When its keyboard has settled, Then the checks run on the real numbers and are called native', async () => {
        const { session, log } = phone([
            closedPage,
            { ...openPage, visibleBottom: 600, keyboardHeight: 130 },
            openPage,
        ]);
        const audit = await auditNativeKeyboard({ session, log, everyMs: 1 });

        assert.equal(audit.mode, 'native');
        assert.equal(audit.signals.keyboard, 'native');
        assert.equal(audit.keyboard.portrait, 369);

        const [found] = audit.fields;

        assert.equal(found?.field, 'input#email');
        assert.deepEqual(
            found?.checks.map(({ name, status }) => [name, status]),
            [
                ['focus', 'pass'],
                ['sticky', 'n/a'],
                ['button', 'fail'],
                ['scroll', 'n/a'],
                ['orientation', 'n/a'],
            ],
        );
    });

    it('Given a keyboard that is open already, Then it asks to close it once', async () => {
        const { session, log, lines } = phone([
            { ...openPage, keyboardHeight: 300 },
            { ...openPage, keyboardHeight: 300 },
            closedPage,
            openPage,
        ]);

        const audit = await auditNativeKeyboard({ session, log, everyMs: 1 });

        assert.equal(audit.keyboard.portrait, 369, 'the reading from before the close was taken');
        assert.equal(lines.filter((line) => /close it/i.test(line)).length, 1);
    });

    it('Given no keyboard in time, a page that is gone or that does not answer, Then nothing has passed', async () => {
        const { session, log } = phone([closedPage]);

        await assert.rejects(
            auditNativeKeyboard({ session, log, everyMs: 1, waitMs: 30 }),
            /No keyboard.*nothing was checked/,
        );
        await assert.rejects(
            auditNativeKeyboard({
                session: { ...session, closed: Promise.resolve() },
                log,
                everyMs: 1,
            }),
            /page closed.*nothing was checked/,
        );
        await assert.rejects(
            auditNativeKeyboard({
                session: { ...session, evaluate: () => new Promise(() => undefined) },
                log,
                answerMs: 20,
            }),
            /does not answer/,
        );
    });
});
