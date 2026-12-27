import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import { createApprover } from '../src/cli/approve.ts';
import { sleep, withTimeout } from '../src/shared/utils.ts';

const setup = ({ isTTY = true, outputIsTTY = true } = {}) => {
    const shown: string[] = [];
    const raw: boolean[] = [];
    let interrupts = 0;
    const input = Object.assign(new PassThrough(), {
        isTTY,
        setRawMode: (mode: boolean) => raw.push(mode),
    });
    const approver = createApprover({
        input,
        output: { isTTY: outputIsTTY },
        show: (line) => shown.push(line),
        interrupt: () => {
            interrupts += 1;
        },
        settleMs: 30,
    });
    /** A key pressed once the question could be read. */
    const press = async (key: string) => {
        await sleep(50);
        input.write(key);
        await sleep(5);
    };

    return { ...approver, input, shown, raw, press, interrupts: () => interrupts };
};

const isOpen = async (answer: Promise<boolean>) => (await withTimeout(answer, 20)).timedOut;

describe('createApprover: whether a device may use the proxy', () => {
    it('one key answers: y lets it in, n refuses it, in either case', async () => {
        const { approve, press, shown, raw } = setup();

        for (const [key, answer] of [
            ['y', true],
            ['Y', true],
            ['n', false],
            ['N', false],
            // Held down or pressed twice, it comes as one piece.
            ['yy', true],
        ] as const) {
            const asked = approve('192.168.1.86');

            await press(key);
            assert.equal(await asked, answer, key);
            assert.equal(shown.at(-1), `192.168.1.86 is ${answer ? 'let in' : 'refused'}`);
        }
        assert.match(shown[0] ?? '', /192\.168\.1\.86.*IP Address.*y .*n /);
        // Keys come one by one only while a question is open: Ctrl+C is a signal the rest of the time.
        assert.deepEqual(raw, [true, false, true, false, true, false, true, false, true, false]);
    });

    it('Enter, another layout and pasted text are no answer', async () => {
        const { approve, press, shown } = setup();
        const asked = approve('192.168.1.86');

        for (const key of ['\r', '\n', ' ', 'н', 'yes', 'y\n']) {
            await press(key);
            assert.equal(await isOpen(asked), true, JSON.stringify(key));
        }
        assert.equal(shown.filter((line) => /Latin/.test(line)).length, 1);
        await press('n');
        assert.equal(await asked, false);
    });

    it('asks about one device at a time; a key pressed twice does not answer for the next one', async () => {
        const { approve, press, shown, input } = setup();
        const first = approve('192.168.1.86');
        const second = approve('192.168.1.87');

        await sleep(5);
        assert.equal(shown.length, 1);
        await press('y');
        input.write('y');
        assert.equal(await first, true);
        assert.equal(await isOpen(second), true);
        await press('n');
        assert.equal(await second, false);
    });

    it('Ctrl+C ends the command as it does without a question', async () => {
        const { approve, press, raw, interrupts } = setup();
        const asked = approve('192.168.1.86');

        await press('\x03');
        assert.equal(interrupts(), 1);
        assert.deepEqual(raw, [true, false]);
        assert.equal(await asked, false);
    });

    it('a terminal that goes away is a refusal', async () => {
        const { approve, input } = setup();
        const asked = approve('192.168.1.86');

        await sleep(5);
        input.end();
        assert.equal(await asked, false);
    });

    it('nowhere to ask (no input, or an output nobody sees): refused, and nothing is read', async () => {
        for (const where of [{ isTTY: false }, { outputIsTTY: false }]) {
            const { approve, canAsk, input, shown, raw } = setup(where);

            input.write('y');
            assert.equal(canAsk, false);
            assert.equal(await approve('192.168.1.86'), false);
            assert.deepEqual([shown, raw], [[], []]);
        }
    });
});
