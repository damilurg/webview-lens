import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decodeJsAnswer, jsScript, namesSecret } from '../src/node/run-js.ts';
import { parseJson } from '../src/shared/decode.ts';

/** Runs the code as the WebView would: one expression that gives a promise of text. */
const run = async (code: string, globals: Record<string, unknown> = {}) => {
    const script = new Function(...Object.keys(globals), `return ${jsScript(code)};`);

    return decodeJsAnswer(parseJson(String(await script(...Object.values(globals)))));
};
const valueOf = async (code: string, globals?: Record<string, unknown>) =>
    (await run(code, globals))?.value;

describe('run_js: the page side', () => {
    it('gives the value of an expression, awaited', async () => {
        assert.equal(await valueOf('1 + 1'), 2);
        assert.equal(await valueOf('document.title;', { document: { title: 'Pay' } }), 'Pay');
        assert.deepEqual(await valueOf('{ a: [1, null, "x"], b: { c: true } }'), {
            a: [1, null, 'x'],
            b: { c: true },
        });
        assert.equal(await valueOf('Promise.resolve(5)'), 5);
        assert.equal(await valueOf('(await Promise.resolve({ status: 200 })).status'), 200);
        assert.equal(await valueOf('7 // the last line is a comment'), 7);
    });

    it('takes statements too; they answer with return', async () => {
        assert.equal(await valueOf('const a = await 2; if (a > 1) return a * 2; return 0;'), 4);
        assert.deepEqual(await run('const a = 1; a;'), {});
        assert.deepEqual(await run('undefined'), {});
    });

    it('runs the code once', async () => {
        const counter = { runs: 0 };

        await run('counter.runs += 1', { counter });
        await run('counter.runs += 1; return counter;', { counter });
        assert.equal(counter.runs, 2);
    });

    it('code that does not parse is refused here, before the phone', () => {
        assert.throws(() => jsScript('document.title('), /does not parse.*return/s);
        assert.throws(() => jsScript('const = 1'), /does not parse/);
        assert.throws(() => jsScript('import x from "y"'), /does not parse/);
    });

    it('what the code throws is an answer, not a silence', async () => {
        assert.deepEqual(await run('missing.field'), {
            error: 'ReferenceError: missing is not defined',
        });
        assert.deepEqual(await run('Promise.reject(new TypeError("Failed to fetch"))'), {
            error: 'TypeError: Failed to fetch',
        });
        assert.deepEqual(await run('throw "no"'), { error: 'no' });
        assert.deepEqual(await run('throw undefined'), { error: 'undefined' });
        assert.deepEqual(await run('throw Object.create(null)'), { error: 'unknown error' });
    });

    it('says what JSON has no form for', async () => {
        assert.deepEqual(
            await valueOf(
                '[10n, NaN, Infinity, Symbol("s"), function pay() {}, new Error("x"), undefined]',
            ),
            ['10n', 'NaN', 'Infinity', 'Symbol(s)', '[function pay]', 'Error: x', null],
        );
        assert.deepEqual(await valueOf('[new Map([["a", 1]]), new Set([2]), new Date(0)]'), [
            [['a', 1]],
            [2],
            '1970-01-01T00:00:00.000Z',
        ]);
    });

    it('a circular object ends at the circle; the same object twice is not a circle', async () => {
        assert.deepEqual(await valueOf('const a = { b: {} }; a.b.a = a; return a;'), {
            b: { a: '[circular]' },
        });
        assert.deepEqual(await valueOf('const a = { x: 1 }; return [a, a];'), [{ x: 1 }, { x: 1 }]);
    });

    it('an element is named, not read: its fields and framework data stay on the page', async () => {
        const field = {
            nodeType: 1,
            nodeName: 'INPUT',
            localName: 'input',
            id: 'card',
            classList: ['field', 'wide'],
            value: 'SYNTH1',
            __reactProps$x: { value: 'SYNTH2' },
        };

        assert.deepEqual(
            await valueOf('[field, page]', { field, page: { nodeType: 9, nodeName: '#document' } }),
            ['<input#card.field.wide>', '[#document]'],
        );
    });

    it('a huge result is not sent, and costs the page little', async () => {
        assert.deepEqual(await run('"x".repeat(2_000_000)'), { tooLarge: true });
        assert.deepEqual(await run('Array.from({ length: 200_000 }, () => 1)'), {
            tooLarge: true,
        });
    });

    it('another answer than its own is none', () => {
        for (const answer of [undefined, 5, 'x', []]) {
            assert.equal(decodeJsAnswer(answer), undefined);
        }
    });
});

describe('run_js: code that names a secret', () => {
    it('finds the name anywhere in the code', () => {
        for (const code of [
            'localStorage.getItem("accessToken")',
            'document.cookie',
            'document.querySelector("[name=otp]").value',
            'user_pwd',
            'document.querySelector("#cardNumber").value',
            'store.user.pin',
        ]) {
            assert.equal(namesSecret(code), true, code);
        }
    });

    it('sessionStorage is a place, not a secret', () => {
        for (const code of [
            'sessionStorage.getItem("theme")',
            'document.title',
            'author.name',
            'spinner.id',
        ]) {
            assert.equal(namesSecret(code), false, code);
        }
    });
});
