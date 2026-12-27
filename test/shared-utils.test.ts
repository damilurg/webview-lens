import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
    findFileInDirs,
    isFile,
    descendantsOf,
    killProcessTree,
    listDirs,
    readPackageJson,
} from '../src/node/fs-utils.ts';
import {
    clip,
    errorMessage,
    isRecord,
    sleep,
    waitWithTimeout,
    withTimeout,
} from '../src/shared/utils.ts';

describe('shared/utils (Edge-safe runtime helpers)', () => {
    it('clip keeps a short text and says how much of a long one is gone', () => {
        assert.equal(clip('abc', 3), 'abc');
        assert.equal(clip('abcdef', 2), 'ab… (4 more characters)');
    });

    it('isRecord matches plain objects and rejects null, primitives and arrays', () => {
        assert.equal(isRecord({ a: 1 }), true);
        assert.equal(isRecord({}), true);
        assert.equal(isRecord(null), false);
        assert.equal(isRecord(undefined), false);
        assert.equal(isRecord([]), false);
        assert.equal(isRecord('text'), false);
        assert.equal(isRecord(42), false);
    });

    it('errorMessage extracts Error.message and stringifies arbitrary thrown values', () => {
        assert.equal(errorMessage(new Error('boom')), 'boom');
        assert.equal(errorMessage('plain'), 'plain');
        assert.equal(errorMessage(404), '404');
    });

    it('sleep resolves after delay and waitWithTimeout resolves without dangling timers', async () => {
        const start = Date.now();

        await sleep(10);
        assert.ok(Date.now() - start >= 5);

        // Resolves immediately when promise settles first (timer cleared in finally).
        await waitWithTimeout(Promise.resolve('done'), 10_000);

        // Resolves cleanly when timeout fires before a never-settling promise.
        await waitWithTimeout(new Promise(() => undefined), 10);
    });
});

describe('withTimeout', () => {
    it('leaves no timer behind, whether the work came in time, failed or was late', async (t) => {
        const cleared = t.mock.method(globalThis, 'clearTimeout');

        assert.deepEqual(await withTimeout(Promise.resolve(5), 60_000), {
            timedOut: false,
            value: 5,
        });
        await assert.rejects(withTimeout(Promise.reject(new Error('no')), 60_000), /no/);
        assert.deepEqual(await withTimeout(new Promise(() => undefined), 5), { timedOut: true });
        assert.equal(cleared.mock.callCount(), 3);
    });

    it('waitWithTimeout waits for the work', async () => {
        let isDone = false;

        await waitWithTimeout(
            sleep(20).then(() => {
                isDone = true;
            }),
            2000,
        );
        assert.equal(isDone, true);
    });
});

describe('node/fs-utils (filesystem & process helpers)', () => {
    it('finds nested files, lists directories and reads package.json safely', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webview-lens-fs-utils-'));

        try {
            const nested = path.join(tmp, 'release', 'platform-tools');

            fs.mkdirSync(nested, { recursive: true });
            const targetFile = path.join(nested, 'adb');

            fs.writeFileSync(targetFile, '');
            fs.writeFileSync(
                path.join(tmp, 'package.json'),
                JSON.stringify({ name: 'demo', scripts: { dev: 'vite' } }),
            );

            assert.equal(isFile(targetFile), true);
            assert.equal(isFile(nested), false);
            assert.equal(isFile(path.join(tmp, 'missing')), false);
            assert.deepEqual(listDirs(tmp), [path.join(tmp, 'release')]);
            assert.deepEqual(listDirs(path.join(tmp, 'missing')), []);

            assert.equal(findFileInDirs(tmp, ['platform-tools', 'adb'], 2), targetFile);
            assert.equal(findFileInDirs(tmp, ['platform-tools', 'adb'], 0), undefined);

            const pkg = readPackageJson(tmp);

            assert.equal(pkg?.name, 'demo');
            assert.equal(readPackageJson(path.join(tmp, 'missing')), undefined);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('descendantsOf finds children of children, in any order, and nobody else', () => {
        const ps =
            '    1     0\n   12    11\n   11    10\n   10     1\n   20     1\n   13    11\n\n';

        assert.deepEqual(descendantsOf(10, ps), [11, 12, 13]);
        assert.deepEqual(descendantsOf(20, ps), []);
        assert.deepEqual(descendantsOf(10, ''), []);
    });

    it('killProcessTree skips already exited or pid-less processes and sends SIGTERM on POSIX', () => {
        const killed: (NodeJS.Signals | number | undefined)[] = [];

        killProcessTree(
            {
                pid: 1234,
                exitCode: 0,
                kill(sig) {
                    killed.push(sig);

                    return true;
                },
            },
            'darwin',
        );
        killProcessTree(
            {
                pid: undefined,
                exitCode: null,
                kill(sig) {
                    killed.push(sig);

                    return true;
                },
            },
            'darwin',
        );
        assert.equal(killed.length, 0);

        killProcessTree(
            {
                // No system numbers its processes this high: `ps` must find nobody to stop.
                pid: 5_000_000,
                exitCode: null,
                kill(sig) {
                    killed.push(sig);

                    return true;
                },
            },
            'darwin',
        );
        assert.deepEqual(killed, ['SIGTERM']);
    });
});
