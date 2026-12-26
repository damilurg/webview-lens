// Characterization of how `watchKeyboard` ends, and of the probe's sample decoder, as of f3aa23d.
// The existing keyboard tests cover printing and the page closing; the other endings had no
// assertion. A double for the session, no phone.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    decodeKeyboardDrain,
    DRAIN_EXPRESSION,
    type KeyboardSample,
    watchKeyboard,
} from '../src/node/keyboard-probe.ts';

const wire = (over: Record<string, unknown> = {}) => ({
    t: 10,
    innerWidth: 402,
    innerHeight: 874,
    visualHeight: 874,
    offsetTop: 0,
    baseline: 874,
    keyboardOpen: false,
    keyboardHeight: 0,
    keyboardInset: 0,
    ...over,
});

const session = (drain: () => Promise<unknown>) => {
    const evaluated: string[] = [];

    return {
        evaluated,
        session: {
            closed: new Promise<void>(() => undefined),
            addInitScript: async () => undefined,
            evaluate: async (expression: string) => {
                evaluated.push(expression === DRAIN_EXPRESSION ? 'drain' : 'probe');

                return expression === DRAIN_EXPRESSION ? drain() : 'ok';
            },
        },
    };
};

describe('watchKeyboard: why it ends', () => {
    it('a page that stops answering ends it as unresponsive (a stale iOS target)', async () => {
        const { session: stale } = session(() => new Promise(() => undefined));

        assert.equal(
            await watchKeyboard({ session: stale, timeoutMs: 20, log: () => undefined }),
            'unresponsive',
        );
    });

    it('a page that went behind another screen ends it as hidden, after printing what it saw', async () => {
        const lines: string[] = [];
        const { session: covered } = session(async () =>
            JSON.stringify([
                wire({ reason: 'attach' }),
                wire({ reason: 'visibility', pageVisible: false }),
            ]),
        );

        assert.equal(
            await watchKeyboard({
                session: covered,
                intervalMs: 1,
                log: (line) => lines.push(line),
            }),
            'hidden',
        );
        assert.match(lines[0] ?? '', /page 402×874/);
    });

    it('an abort ends it as aborted before the page is read at all', async () => {
        const { session: idle, evaluated } = session(async () => null);

        assert.equal(
            await watchKeyboard({
                session: idle,
                signal: AbortSignal.abort(),
                log: () => undefined,
            }),
            'aborted',
        );
        assert.deepEqual(evaluated, ['probe']);
    });
});

describe('decodeKeyboardDrain: what a sample may leave out', () => {
    it('fills the defaults and keeps only the CSS variables that are text', () => {
        const [decoded] = decodeKeyboardDrain(
            JSON.stringify([
                wire({
                    cssVars: { '--wl-keyboard-height': '336px', '--wl-scroll-room': 5, bad: null },
                }),
            ]),
        );
        const expected: KeyboardSample = {
            ...wire(),
            reason: 'change',
            focus: null,
            covered: null,
            hidden: false,
            pageVisible: true,
            barHeight: 0,
            atEnd: false,
            cssVars: { '--wl-keyboard-height': '336px' },
            metaViewport: null,
        };

        assert.deepEqual(decoded, expected);
    });
});
