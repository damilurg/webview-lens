import assert from 'node:assert/strict';
import { it } from 'node:test';

import { pause } from '../src/core/scope.ts';
import { createHints } from '../src/node/drivers/phone-report.ts';

it('a step that would wait ends with what it says; that is not logged, and later lines are', async () => {
    const lines: string[] = [];
    const hints = createHints((line) => lines.push(line));
    const wait = async (signal: AbortSignal) => {
        hints.log('… Waiting for the phone');
        await pause(60_000, signal);

        return { found: true };
    };

    assert.equal(await hints.once(wait), 'Waiting for the phone');
    assert.deepEqual(lines, []);
    hints.log('… Waiting again');
    assert.deepEqual(lines, ['… Waiting again']);
});

it('a step that does not wait gives its value, and its own error is not taken for a hint', async () => {
    const hints = createHints(() => assert.fail('nothing to say'));

    assert.deepEqual(await hints.once(async () => ({ found: true })), { found: true });
    await assert.rejects(
        hints.once(() => Promise.reject(new Error('broken'))),
        /broken/,
    );
});
