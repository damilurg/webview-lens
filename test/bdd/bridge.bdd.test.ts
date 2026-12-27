// `webview-lens bridge` as two teams use it: the real CLI in its own process on files. What a CI job reads is
// checked: the exit code and the output.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { TRAINING_FILE, trainingJson } from '../helpers/bridge.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');

describe('Feature: the web team and the app team share the contract of the bridge', () => {
    let dir = '';

    before(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-bridge-'));
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const run = (...args: string[]) =>
        spawnSync(process.execPath, [CLI, 'bridge', ...args], {
            cwd: dir,
            encoding: 'utf8',
            timeout: 30_000,
        });
    const write = (name: string, content: unknown): string => {
        fs.writeFileSync(
            path.join(dir, name),
            typeof content === 'string' ? content : JSON.stringify(content),
        );

        return name;
    };

    it('Given a contract that is right, Then the check passes and says what is in it', () => {
        const { status, stdout } = run('check', TRAINING_FILE);

        assert.equal(status, 0);
        assert.equal(stdout, '✓ training-app 1.1.0: 4 methods (Android 4, iOS 4), 1 event\n');
        // An editor on Windows writes a mark at the start.
        assert.equal(
            run('check', write('bom.json', `\uFEFF${JSON.stringify(trainingJson())}`)).status,
            0,
        );
    });

    it('Given a mistake in it, Then the job fails and the place is named, without a stack trace', () => {
        const contract = trainingJson();

        contract.methods.scanCode.answers.cancel.status = 'canceled';

        const { status, stderr } = run('check', write('wrong.json', contract));

        assert.equal(status, 1);
        assert.match(stderr, /^✗ wrong\.json: this contract cannot be used\n/);
        assert.match(
            stderr,
            / {2}methods\.scanCode\.answers\.cancel\.status: expected one of "scanned", "cancelled", "failed"\n$/,
        );
    });

    it('Given an app that dropped a method, Then the job fails until the version says so', () => {
        const contract = trainingJson();

        delete contract.methods.setTitle;
        contract.version = '1.2.0';

        const minor = run('check', write('new.json', contract), '--against', TRAINING_FILE);

        assert.equal(minor.status, 1);
        assert.match(minor.stdout, /Compared with 1\.1\.0:\n {2}- setTitle on Android is gone\n/);
        assert.match(minor.stdout, /Pages built for 1\.1\.0 may not work in an app with 1\.2\.0/);
        assert.match(minor.stdout, /✗ the version is 1\.2\.0, .* it has to be 2\.0\.0 or later/);

        contract.version = '2.0.0';

        const major = run('check', write('new.json', contract), '--against', TRAINING_FILE);

        assert.equal(major.status, 0, major.stdout);
        assert.match(major.stdout, /✓ The version numbers fit the changes\n$/);
    });

    it('Given nothing new, or only another text, Then that is said', () => {
        assert.match(
            run('check', TRAINING_FILE, '--against', TRAINING_FILE).stdout,
            / {2}nothing has changed\n✓/,
        );

        const contract = trainingJson();

        contract.version = '1.1.1';
        contract.methods.scanCode.description = 'Another text';
        assert.match(
            run('check', write('text.json', contract), '--against', TRAINING_FILE).stdout,
            / {2}only descriptions or examples have changed\n✓/,
        );
    });

    it('Given a call that cannot be answered, Then it says what to do', () => {
        for (const [args, expected] of [
            [[], /Expected webview-lens bridge check <contract\.json>/],
            [['check'], /Expected webview-lens bridge check/],
            [['check', 'missing.json'], /missing\.json cannot be read: /],
            [['check', write('text.txt', 'not json')], /text\.txt is no JSON: /],
            [
                [
                    'check',
                    write('other.json', { ...trainingJson(), name: 'x' }),
                    '--against',
                    TRAINING_FILE,
                ],
                /is the contract of "training-app", not of "x"/,
            ],
        ] as const) {
            const { status, stderr } = run(...args);

            assert.equal(status, 1);
            assert.match(stderr, expected);
            assert.doesNotMatch(stderr, /\n {4}at /);
        }

        const foreign = spawnSync(process.execPath, [CLI, 'doctor', '--against', 'x'], {
            encoding: 'utf8',
        });

        assert.match(foreign.stderr, /--against works with: bridge check/);
    });
});
