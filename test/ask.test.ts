import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import { askHidden } from '../src/cli/ask.ts';

const ask = (typed: string, isTTY: boolean) => {
    const shown: string[] = [];
    const input = Object.assign(new PassThrough(), { isTTY });
    const answer = askHidden('Code: ', { input, prompt: (text) => shown.push(text) });

    input.end(typed);

    return { answer, shown };
};

describe('askHidden', () => {
    it('in a terminal nothing typed is shown, corrections work', async () => {
        const { answer, shown } = ask('4829\x7f915\r', true);

        assert.equal(await answer, '482915');
        assert.deepEqual(shown, ['Code: ', '\n']);
    });

    it('Ctrl+C and an empty input end it with an error', async () => {
        await assert.rejects(ask('48\x03', true).answer, /No pairing code/);
        await assert.rejects(ask('', false).answer, /No pairing code/);
    });

    it('from a pipe the first line is the answer', async () => {
        assert.equal(await ask('482915\nmore\n', false).answer, '482915');
    });
});
