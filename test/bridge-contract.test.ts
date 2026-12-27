import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { eventsOf, failureOf, methodsOn } from '../src/bridge/contract.ts';
import { decodeContract, defineBridge } from '../src/bridge/index.ts';
import { decodeSchema, resolveSchema, valueProblems } from '../src/bridge/value.ts';
import { contractWith, training, trainingJson } from './helpers/bridge.ts';

const problemsOf = (input: unknown): readonly string[] => decodeContract(input).problems ?? [];
const text = { type: 'string' };

describe('the contract of a bridge', () => {
    it('the training contract is right, and is kept as it was written', () => {
        assert.deepEqual(problemsOf(trainingJson()), []);
        assert.deepEqual(training(), trainingJson());
    });

    it('says every problem at once, each with its place', () => {
        const contract = trainingJson();

        contract.methods.scanCode.mode = 'later';
        contract.methods.setTitle.arguments[0].schema.type = 'text';
        contract.methods.shareText.resuls = true;
        contract.android.namespace = 'my app';

        const problems = problemsOf(contract);

        assert.equal(problems.length, 4, problems.join('\n'));
        assert.match(problems[0] ?? '', /^android\.namespace: expected a name as in JavaScript/);
        assert.match(problems[1] ?? '', /^methods\.setTitle\.arguments\[0\]\.schema\.type: /);
        assert.match(problems[2] ?? '', /^methods\.scanCode\.mode: expected "sync", "async"/);
        assert.match(problems[3] ?? '', /^methods\.shareText: unknown "resuls", expected /);
        assert.throws(() => defineBridge(contract), /not right:\n {2}android\.namespace/);
    });

    it('another form of the file is refused, never read by guess', () => {
        for (const input of [undefined, null, [], 'text', {}, { schema: 'other' }]) {
            assert.equal(problemsOf(input).length, 1);
        }
        assert.match(
            problemsOf({ ...trainingJson(), schema: 'webview-lens/bridge-2' })[0] ?? '',
            /another form of the contract: update webview-lens/,
        );
        assert.doesNotMatch(problemsOf({ schema: 'other' })[0] ?? '', /update/);
    });

    it('knows what the WebView of a platform cannot do', () => {
        const answers = { success: 'a' };

        assert.deepEqual(problemsOf(contractWith({ mode: 'async', result: text, answers })), [
            'methods.ask: a method on Android cannot return a promise: expected "sync" or "callback"',
        ]);
        assert.deepEqual(problemsOf(contractWith({ mode: 'sync', result: text, answers })), [
            'methods.ask: a message on iOS returns nothing: expected "async" or "callback"',
        ]);
        // Nothing to read, so both can do it.
        assert.deepEqual(problemsOf(contractWith({ mode: 'sync' })), []);
        assert.deepEqual(
            problemsOf(contractWith({ mode: 'sync', result: text, answers, ios: false })),
            [],
        );
    });

    it('a method may differ on a platform, or be only on one', () => {
        const contract = defineBridge(
            contractWith(
                {
                    mode: 'callback',
                    callback: { function: 'onAnswer' },
                    result: text,
                    answers: { success: 'a', error: 'b' },
                    ios: { name: 'askNow', mode: 'async', answers: { error: { $throws: 'No' } } },
                },
                { events: { closed: { callback: { event: 'closed' } } } },
            ),
        );
        const [android] = methodsOn(contract, 'android');
        const [ios] = methodsOn(contract, 'ios');

        assert.equal(android?.name, 'ask');
        assert.deepEqual(android?.callback, { function: 'onAnswer' });
        assert.equal(ios?.name, 'askNow');
        assert.equal(ios?.callback, undefined);
        assert.equal(failureOf(ios?.answers.error), 'No');
        assert.equal(ios?.answers.success, 'a');
        assert.deepEqual(eventsOf(contract), [{ key: 'closed', callback: { event: 'closed' } }]);
        assert.deepEqual(
            methodsOn(defineBridge(contractWith({ mode: 'sync', android: false })), 'android'),
            [],
        );
    });

    it('answers are examples: each has to be as the result says', () => {
        const method = {
            mode: 'callback',
            callback: { function: 'onAnswer' },
            result: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        };

        assert.deepEqual(problemsOf(contractWith(method)), [
            'methods.ask.answers.success: is missing: an example of the result (Android)',
            'methods.ask.answers.success: is missing: an example of the result (iOS)',
        ]);
        assert.deepEqual(
            problemsOf(
                contractWith({
                    ...method,
                    answers: { success: { ok: 1 }, error: { $throws: 'x' }, cancel: {} },
                }),
            ),
            [
                'methods.ask.answers.success.ok: expected boolean, got integer',
                'methods.ask.answers.error: a call that is answered by a callback does not fail with "$throws"',
                'methods.ask.answers.cancel.ok: is missing',
            ],
        );
        assert.deepEqual(problemsOf(contractWith({ mode: 'sync', answers: { cancel: 1 } })), [
            'methods.ask.answers.cancel: the method has no "result"',
        ]);
    });

    it('the way back has to exist, and is never a function that runs a text', () => {
        const method = { mode: 'callback', result: text, answers: { success: 'a' } };
        const withCallback = (callback: unknown, more: object = {}) =>
            problemsOf(contractWith({ ...method, callback, ...more }));

        assert.match(problemsOf(contractWith(method))[0] ?? '', /"callback" is missing on Android/);
        for (const name of ['eval', 'Function', 'setTimeout', 'open', 'constructor', 'a.b', '']) {
            assert.match(
                withCallback({ function: name })[0] ?? '',
                /^methods\.ask\.callback\.function: expected a name/,
                name,
            );
        }
        assert.match(
            withCallback({ function: 'a', event: 'b' })[0] ?? '',
            /exactly one of "function", "argument" and "event"/,
        );
        assert.match(withCallback({ argument: 'done' })[0] ?? '', /"done" is no argument with/);
        assert.deepEqual(
            withCallback({ argument: 'done' }, { arguments: [{ name: 'done', schema: text }] }),
            [],
        );
        assert.match(
            withCallback({ function: 'a' }, { mode: 'sync', ios: false })[0] ?? '',
            /"callback" is only for "mode": "callback"/,
        );
        assert.match(
            problemsOf(
                contractWith(
                    { mode: 'sync' },
                    { events: { one: { callback: { argument: 'done' } } } },
                ),
            )[0] ?? '',
            /an event has no arguments/,
        );
    });

    it('what does not fit together is said: names, versions, arguments, platforms', () => {
        const contract = contractWith(
            {
                mode: 'sync',
                since: '1.1.0',
                arguments: [
                    { name: 'a', optional: true, schema: text },
                    { name: 'a', schema: text },
                ],
            },
            {
                ios: undefined,
                methods: undefined,
                events: { one: { since: '2.0.0', callback: { event: 'x' }, example: 1 } },
            },
        );
        const { ask } = contractWith({
            mode: 'sync',
            since: '1.1.0',
            arguments: [
                { name: 'a', optional: true, schema: text },
                { name: 'a', schema: text },
            ],
            ios: { name: 'x' },
        }).methods;

        assert.deepEqual(
            problemsOf({
                ...contract,
                methods: {
                    ask,
                    same: { mode: 'sync', name: 'ask' },
                    nowhere: { mode: 'sync', android: false },
                },
            }),
            [
                'methods.ask.since: 1.1.0 is later than the contract itself, 1.0.0',
                'events.one.since: 2.0.0 is later than the contract itself, 1.0.0',
                'methods.ask.arguments[1]: "a" is there twice',
                'methods.ask.arguments[1]: "a" comes after "a", which may be left out',
                'methods.ask.ios: the contract has no "ios"',
                'methods.nowhere: no platform has it',
                'methods.same: "ask" is "ask" already on Android',
                'events.one.example: the event has no "payload"',
            ],
        );
        assert.deepEqual(problemsOf({ ...contract, android: undefined, methods: {}, events: {} }), [
            'expected "android", "ios" or both',
            'methods: expected at least one',
        ]);
    });

    it('an envelope belongs to one way in for all methods', () => {
        const envelope = { method: 'type', arguments: null };

        assert.deepEqual(
            defineBridge(
                contractWith(
                    { mode: 'sync' },
                    {
                        android: { namespace: 'App', entry: 'postMessage' },
                        ios: { handler: 'app', envelope, body: 'json' },
                    },
                ),
            ),
            contractWith(
                { mode: 'sync' },
                {
                    android: {
                        namespace: 'App',
                        entry: 'postMessage',
                        envelope: { method: 'method', arguments: 'arguments' },
                    },
                    ios: { handler: 'app', envelope, body: 'json' },
                },
            ),
        );
        assert.deepEqual(problemsOf(contractWith({ mode: 'sync' }, { ios: { envelope: {} } })), [
            'ios.envelope: is only used with "handler"',
        ]);
    });

    it('names of the prototype are no names of a contract', () => {
        for (const name of ['constructor', 'toString', '__proto__', 'a-b']) {
            // As it comes from a file: an own property, whatever its name is.
            const methods = Object.fromEntries([[name, { mode: 'sync' }]]);

            assert.match(
                problemsOf({ ...contractWith({}), methods })[0] ?? '',
                /expected a name as in JavaScript/,
                name,
            );
        }
        assert.equal(Object.hasOwn(Object.prototype, 'mode'), false);
    });

    it('the id of a call is an argument that comes back', () => {
        const method = {
            mode: 'callback',
            callback: { function: 'onAnswer' },
            arguments: [{ name: 'id', schema: text }],
            answers: { success: { id: 'x' } },
            id: 'id',
        };

        assert.deepEqual(
            problemsOf(
                contractWith({ ...method, result: { type: 'object', properties: { id: text } } }),
            ),
            [],
        );
        assert.deepEqual(problemsOf(contractWith({ ...method, result: { type: 'object' } })), [
            'methods.ask.id: "id" has to be an argument and a property of the result',
        ]);
    });
});

describe('the schemas of its values', () => {
    const decoded = (input: unknown) => {
        const problems: string[] = [];
        const schema = decodeSchema(input, 'at', (at, problem) =>
            problems.push(`${at}: ${problem}`),
        );

        return { schema, problems };
    };

    it('what is not understood is refused, not ignored', () => {
        for (const [input, expected] of [
            [null, /expected a schema/],
            [{}, /expected "type", "enum" or "\$ref"/],
            [{ type: 'string', pattern: 'a+' }, /unknown "pattern"/],
            [{ type: [] }, /at\.type: expected one of/],
            [{ enum: [] }, /at least one value/],
            [{ enum: [{}] }, /a list of texts, numbers/],
            [{ type: 'array' }, /"items"/],
            [{ type: 'string', items: { type: 'string' } }, /"items"/],
            [{ type: 'string', properties: {} }, /are for "type": "object"/],
            [{ type: 'object', required: ['a'] }, /"required" names "a"/],
            [{ type: 'object', properties: { a: { type: 'x' } } }, /at\.properties\.a\.type/],
            [{ $ref: 'other.json' }, /expected "\$ref": "#\/\$defs\/<name>"/],
            [{ $ref: '#/$defs/A', type: 'string' }, /nothing but a description/],
        ] as const) {
            const { problems } = decoded(input);

            assert.match(problems[0] ?? '', expected, JSON.stringify(input));
        }
    });

    it('a definition is put in its place; one that is not there or has no end is said', () => {
        const problems: string[] = [];
        const report = (at: string, problem: string) => void problems.push(`${at}: ${problem}`);
        const definitions = {
            Name: { type: 'string' },
            Person: { type: 'object', properties: { name: { $ref: '#/$defs/Name' } } },
            Tree: { type: 'object', properties: { below: { $ref: '#/$defs/Tree' } } },
        } as const;
        const resolve = ($ref: string) =>
            resolveSchema({ $ref }, definitions, { at: 'at', report });

        assert.deepEqual(resolve('#/$defs/Person'), {
            type: 'object',
            properties: { name: { type: 'string' } },
        });
        assert.deepEqual(problems, []);
        resolve('#/$defs/Tree');
        resolve('#/$defs/toString');
        assert.deepEqual(problems, [
            'at.below: "Tree" leads back to itself (Tree → Tree)',
            'at: "$ref" names "toString", which is not in "$defs"',
        ]);
    });

    it('a value is checked to its last field, and never quoted', () => {
        const schema = {
            type: 'object',
            properties: {
                sum: { type: 'number' },
                count: { type: 'integer' },
                kind: { enum: ['a', 1, null] },
                note: { type: ['string', 'null'] },
                tags: { type: 'array', items: { type: 'string' } },
            },
            required: ['sum'],
            additionalProperties: false,
        } as const;

        assert.deepEqual(
            valueProblems(
                schema,
                { sum: 1, count: 2, kind: null, note: null, tags: [], extra: undefined },
                'v',
            ),
            [],
        );
        assert.deepEqual(
            valueProblems(
                schema,
                { count: 1.5, kind: 'SECRET', note: 7, tags: ['a', 'SECRET', {}], toString: 1 },
                'v',
            ),
            [
                'v.sum: is missing',
                'v.count: expected integer, got number',
                'v.kind: expected one of "a", 1, null',
                'v.note: expected string or null, got integer',
                'v.tags[2]: expected string, got object',
                'v.toString: is not in the contract',
            ],
        );
        assert.deepEqual(valueProblems({ type: 'number' }, Number.NaN, 'v'), [
            'v: expected number, got a number that JSON does not have',
        ]);
        assert.deepEqual(valueProblems({ type: 'object' }, { any: 1 }, 'v'), []);
        assert.deepEqual(valueProblems({ type: 'object' }, undefined, 'v'), [
            'v: expected object, got nothing',
        ]);
    });
});
