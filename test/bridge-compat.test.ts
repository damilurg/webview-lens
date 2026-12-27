import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compareContracts, defineBridge } from '../src/bridge/index.ts';
import { contractWith, training, trainingJson } from './helpers/bridge.ts';

const text = { type: 'string' };

/** The training contract after a change. */
const changed = (change: (contract: Record<string, any>) => void, version = '1.1.0') => {
    const contract = trainingJson();

    contract.version = version;
    change(contract);

    return compareContracts(training(), defineBridge(contract));
};

/** What a page loses when the only method changes from one to the other. */
const breakingOf = (before: object, after: object, more: object = {}) =>
    compareContracts(
        defineBridge(contractWith(before, more)),
        defineBridge(contractWith(after, { version: '2.0.0', ...more })),
    ).breaking;

describe('two versions of a contract', () => {
    it('the same contract needs no new version', () => {
        assert.deepEqual(
            changed(() => undefined),
            {
                breaking: [],
                added: [],
                isSame: true,
                lowest: '1.1.0',
                problems: [],
            },
        );
    });

    it('another text or example is a new last number', () => {
        const { isSame, lowest, problems } = changed((contract) => {
            contract.methods.scanCode.description = 'Another one';
        });

        assert.equal(isSame, false);
        assert.equal(lowest, '1.1.1');
        assert.equal(problems.length, 1);
    });

    it('a new method is a new second number, and says since when it is there', () => {
        const add = (since?: string) => (contract: Record<string, any>) => {
            contract.methods.ring = { mode: 'sync', ...(since ? { since } : {}) };
        };

        assert.deepEqual(changed(add('1.2.0'), '1.2.0'), {
            breaking: [],
            added: ['ring on Android', 'ring on iOS'],
            isSame: false,
            lowest: '1.2.0',
            problems: [],
        });
        assert.deepEqual(changed(add(), '1.2.0').problems, [
            'ring is new: say so with "since", later than 1.1.0',
        ]);
        assert.match(
            changed(add('1.1.1'), '1.1.1').problems[0] ?? '',
            /has to be 1\.2\.0 or later/,
        );
    });

    it('a method, an event or a platform that is gone breaks pages', () => {
        const gone = changed((contract) => {
            delete contract.methods.setTitle;
            contract.methods.scanCode.ios = false;
            delete contract.events;
        }, '1.2.0');

        assert.deepEqual(gone.breaking, [
            'setTitle on Android is gone',
            'setTitle on iOS is gone',
            'scanCode on iOS is gone',
            'event appResumed is gone',
        ]);
        assert.equal(gone.lowest, '2.0.0');
        assert.match(gone.problems[0] ?? '', /has to be 2\.0\.0 or later/);

        const { breaking, problems } = changed((contract) => {
            delete contract.ios;
            delete contract.methods.getAppInfo.ios;
        }, '2.0.0');

        assert.deepEqual(breaking, ['iOS is gone']);
        assert.deepEqual(problems, []);
    });

    it('before 1.0.0 the second number is the one that breaks', () => {
        const old = defineBridge(contractWith({ mode: 'sync' }, { version: '0.4.2' }));
        const next = defineBridge(
            contractWith({ mode: 'sync', name: 'other' }, { version: '0.5.0' }),
        );

        assert.equal(compareContracts(old, next).lowest, '0.5.0');
        assert.deepEqual(compareContracts(old, next).problems, []);
    });

    it('the way to the app is part of the contract', () => {
        const { breaking } = changed((contract) => {
            contract.android.namespace = 'Other';
            contract.ios.body = 'json';
        }, '2.0.0');

        assert.deepEqual(breaking, [
            'Android: the page reaches the app in another way ("android")',
            'iOS: the page reaches the app in another way ("ios")',
        ]);
    });

    it('what the page sends may only get wider', () => {
        const sends = (schema: object, more: object = {}) => ({
            mode: 'sync',
            ios: false,
            arguments: [{ name: 'a', schema, ...more }],
        });
        const object = (properties: object, more: object = {}) => ({
            type: 'object',
            properties,
            additionalProperties: false,
            ...more,
        });

        assert.deepEqual(breakingOf(sends({ type: 'integer' }), sends({ type: 'number' })), []);
        assert.deepEqual(breakingOf(sends({ enum: ['x'] }), sends(text)), []);
        assert.deepEqual(breakingOf(sends({ type: 'number' }), sends({ type: 'integer' })), [
            'ask on Android(a): number is no longer taken',
        ]);
        assert.deepEqual(breakingOf(sends({ enum: ['x', 'y'] }), sends({ enum: ['x', 'z'] })), [
            'ask on Android(a): "y" is no longer taken',
        ]);
        assert.deepEqual(breakingOf(sends(text), sends({ enum: ['x'] })), [
            'ask on Android(a): only some values are taken now',
        ]);
        assert.deepEqual(
            breakingOf(
                sends(object({ x: text, y: text })),
                sends(object({ x: text, z: text }, { required: ['z'] })),
            ),
            ['ask on Android(a).z: is required now', 'ask on Android(a).y: is no longer taken'],
        );
        assert.deepEqual(
            breakingOf(
                sends({ type: 'array', items: { type: ['string', 'null'] } }),
                sends({ type: 'array', items: text }),
            ),
            ['ask on Android(a)[]: null is no longer taken'],
        );
        assert.deepEqual(breakingOf(sends(text, { optional: true }), sends(text)), [
            'ask on Android: argument "a" is required now',
        ]);
    });

    it('what the page reads may only get narrower, but for a property more', () => {
        const gives = (result: object, success: unknown) => ({
            mode: 'sync',
            ios: false,
            result,
            answers: { success },
        });
        const object = (properties: object, required: string[]) => ({
            type: 'object',
            properties,
            required,
            additionalProperties: false,
        });

        assert.deepEqual(
            breakingOf(
                gives(object({ x: text }, ['x']), { x: 'a' }),
                gives(object({ x: { enum: ['a'] }, y: text }, ['x', 'y']), { x: 'a', y: 'b' }),
            ),
            [],
        );
        assert.deepEqual(
            breakingOf(
                gives(object({ x: { enum: ['a'] } }, ['x']), { x: 'a' }),
                gives(object({ x: { enum: ['a', 'b'] } }, []), {}),
            ),
            [
                'ask on Android result.x: may be missing now',
                'ask on Android result.x: "b" may come now',
            ],
        );
        assert.deepEqual(breakingOf(gives({ enum: ['a'] }, 'a'), gives(text, 'a')), [
            'ask on Android result: any string may come now',
        ]);
        assert.deepEqual(breakingOf(gives(text, 'a'), { mode: 'sync', ios: false }), [
            'ask on Android: there is no result any more',
        ]);
    });

    it('the arguments of a call have places, those of a message have names', () => {
        const [a, b] = [
            { name: 'a', schema: text },
            { name: 'b', schema: text },
        ];
        const before = { mode: 'sync', arguments: [a, b] };

        assert.deepEqual(breakingOf(before, { mode: 'sync', arguments: [b, a] }), [
            'ask on Android: argument 1 was "a" and is "b"',
            'ask on Android: argument 2 was "b" and is "a"',
        ]);
        assert.deepEqual(
            breakingOf(
                before,
                { mode: 'sync', arguments: [b, a] },
                {
                    android: { namespace: 'App', entry: 'send' },
                },
            ),
            [],
        );
        assert.deepEqual(breakingOf(before, { mode: 'sync', arguments: [a] }, { ios: undefined }), [
            'ask on Android: argument "b" is gone',
        ]);
        assert.deepEqual(
            breakingOf({ mode: 'sync' }, { mode: 'sync', arguments: [a] }, { ios: undefined }),
            ['ask on Android: argument "a" is new and required'],
        );

        const { added, breaking } = compareContracts(
            defineBridge(contractWith({ mode: 'sync' })),
            defineBridge(
                contractWith(
                    { mode: 'sync', arguments: [{ ...a, optional: true }] },
                    { version: '1.1.0' },
                ),
            ),
        );

        assert.deepEqual(breaking, []);
        assert.deepEqual(added, ['ask on Android: argument "a"', 'ask on iOS: argument "a"']);
    });

    it('the way of the answer is part of it too', () => {
        const id = { name: 'id', schema: text };
        const before = {
            mode: 'callback',
            callback: { function: 'onAnswer' },
            arguments: [id],
            id: 'id',
            result: { type: 'object', properties: { id: text } },
            answers: { success: { id: 'x' } },
            ios: false,
        };

        assert.deepEqual(
            breakingOf(before, {
                ...before,
                name: 'askNow',
                callback: { event: 'answer', as: 'json' },
                id: undefined,
            }),
            [
                'ask on Android: was called ask and is askNow',
                'ask on Android: answered to window.onAnswer, and now to the event "answer" with JSON text',
                'ask on Android: "id" does not come back with the answer',
            ],
        );
        assert.deepEqual(breakingOf(before, { ...before, callback: { argument: 'id' } }), [
            'ask on Android: answered to window.onAnswer, and now to the function named in "id"',
        ]);
        assert.deepEqual(
            breakingOf(before, { mode: 'sync', arguments: [id], ios: false })[0],
            'ask on Android: was callback and is sync',
        );
    });

    it('the events of the app count as what the page reads', () => {
        const { breaking, added } = changed((contract) => {
            contract.events.appResumed.callback = { function: 'onResume' };
            contract.events.appResumed.payload = { type: 'object', properties: {} };
            contract.events.appResumed.example = {};
            contract.events.paused = { since: '2.0.0', callback: { event: 'paused' } };
        }, '2.0.0');

        assert.deepEqual(breaking, [
            'event appResumed: came to the event "training-app-resumed", and now to window.onResume',
            'event appResumed payload.awayMs: may be missing now',
        ]);
        assert.deepEqual(added, ['event paused']);
        assert.deepEqual(
            changed((contract) => {
                delete contract.events.appResumed.payload;
                delete contract.events.appResumed.example;
            }, '2.0.0').breaking,
            ['event appResumed: there is no payload any more'],
        );
    });
});
