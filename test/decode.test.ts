import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    decodeBindingCall,
    decodeConsoleEvent,
    decodeCookies,
    decodeEvaluateHandle,
    decodeEvaluateResult,
    decodeExceptionEvent,
    decodeLoadingFailed,
    decodePausedRequest,
    decodePerformanceMetrics,
    decodeRemoteObject,
    decodeRequestId,
    decodeRequestWillBeSent,
    decodeResponseReceived,
    decodeRpcMessage,
    sendDecoded,
    subscribe,
} from '../src/node/protocol.ts';
import { decodeLabRun } from '../src/node/vitals-lab.ts';
import {
    bool,
    list,
    num,
    oneOf,
    parseJson,
    readJson,
    rec,
    someOf,
    str,
    stringMap,
} from '../src/shared/decode.ts';

describe('shared decoders', () => {
    it('narrow primitives and reject other shapes', () => {
        assert.equal(str('a'), 'a');
        assert.equal(str(1), undefined);
        assert.equal(num(3), 3);
        assert.equal(num(Number.NaN), undefined);
        assert.equal(num('3'), undefined);
        assert.equal(oneOf(['fail', 'continue'])('fail'), 'fail');
        assert.equal(oneOf(['fail', 'continue'])('maybe'), undefined);
    });

    it('list is all-or-nothing, someOf keeps the items that decode', () => {
        assert.deepEqual(list(num)([1, 2]), [1, 2]);
        assert.equal(list(num)([1, 'x']), undefined);
        assert.deepEqual(someOf(num)([1, 'x', 3]), [1, 3]);
        assert.equal(someOf(num)('nope'), undefined);
    });

    it('stringMap accepts only string values; parseJson never throws', () => {
        assert.deepEqual(stringMap({ a: 'b' }), { a: 'b' });
        assert.equal(stringMap({ a: 1 }), undefined);
        assert.equal(parseJson('{'), undefined);
        assert.deepEqual(parseJson('{"a":1}'), { a: 1 });
    });

    it('a shape is taken for what it is, and never for something like it', () => {
        for (const other of ['true', 1, 0, null, undefined, {}])
            assert.equal(bool(other), undefined);
        assert.equal(bool(false), false);
        for (const other of [[], null, 'a', () => 1]) {
            assert.equal(rec(other), undefined);
            assert.equal(stringMap(other), undefined);
        }
        assert.deepEqual(rec({ a: 1 }), { a: 1 });
    });

    it('text that is not JSON says why, for a config file', () => {
        const broken = readJson('{"a":}');

        assert.equal(broken.ok, false);
        assert.match(broken.ok ? '' : broken.error, /JSON/);
        assert.deepEqual(readJson('null'), { ok: true, value: null });
    });
});

describe('protocol decoders', () => {
    it('decode replies, errors and events; skip non-objects', () => {
        assert.deepEqual(decodeRpcMessage({ id: 3, result: { ok: true } }), {
            id: 3,
            result: { ok: true },
        });
        assert.deepEqual(decodeRpcMessage({ id: 4, error: { code: -32601 } }), {
            id: 4,
            error: { message: 'protocol error' },
        });
        assert.deepEqual(decodeRpcMessage({ method: 'Page.loadEventFired', params: {} }), {
            method: 'Page.loadEventFired',
            params: {},
        });
        assert.equal(decodeRpcMessage([1, 2]), undefined);
        assert.equal(decodeRpcMessage('frame'), undefined);
    });

    it('drop a console event without type or args, keep odd args out', () => {
        assert.equal(decodeConsoleEvent({ args: [] }), undefined);
        assert.deepEqual(
            decodeConsoleEvent({ type: 'log', args: [{ type: 'string', value: 'hi' }, 7] }),
            {
                type: 'log',
                args: [{ type: 'string', value: 'hi' }],
            },
        );
    });

    it('keep exception details even when the frame is sparse', () => {
        assert.deepEqual(decodeExceptionEvent({ exceptionDetails: { lineNumber: 4 } }), {
            exceptionDetails: { text: 'Uncaught', lineNumber: 4 },
        });
        assert.equal(decodeExceptionEvent({}), undefined);
    });

    it('validate a paused request: url and method required, headers must be strings', () => {
        assert.equal(
            decodePausedRequest({ requestId: '1', request: { url: 'https://a/' } }),
            undefined,
        );
        assert.deepEqual(
            decodePausedRequest({
                requestId: '1',
                request: { url: 'https://a/', method: 'POST', headers: { a: 1 }, postData: 'x' },
            }),
            {
                requestId: '1',
                request: { url: 'https://a/', method: 'POST', headers: {}, postData: 'x' },
            },
        );
    });

    it('read bindings, cookies, evaluate results and heap metrics', () => {
        assert.equal(decodeBindingCall({ name: 'b', payload: 5 }), undefined);
        assert.deepEqual(decodeCookies({ cookies: [{ name: 's', value: 'v' }, { name: 1 }] }), [
            { name: 's', value: 'v' },
        ]);
        assert.deepEqual(decodeEvaluateResult({ result: { type: 'number', value: 2 } }), {
            value: 2,
        });
        assert.deepEqual(
            decodeEvaluateResult({
                exceptionDetails: { text: 'Uncaught', exception: { description: 'Boom' } },
            }),
            { value: undefined, exception: 'Boom' },
        );
        assert.equal(
            decodePerformanceMetrics({
                metrics: [{ name: 'JSHeapUsedSize', value: 2048 }, { name: 'x' }],
            })?.get('JSHeapUsedSize'),
            2048,
        );
    });

    it('a frame without what it is about is none, whatever is wrong with it', () => {
        const required = [
            [decodeBindingCall, { name: 'b', payload: 'p' }],
            [decodeConsoleEvent, { type: 'log', args: [] }],
            [decodeRequestId, { requestId: '1' }],
            [decodeLoadingFailed, { requestId: '1' }],
            [decodeRequestWillBeSent, { requestId: '1', request: { url: '/a' } }],
            [decodeResponseReceived, { requestId: '1', response: { url: '/a', status: 200 } }],
            [
                decodePausedRequest,
                { requestId: '1', request: { url: '/a', method: 'GET', headers: {} } },
            ],
        ] as const;

        for (const [decode, frame] of required) {
            assert.deepEqual(decode(frame), frame);
            for (const junk of [undefined, null, 'frame', 7, [], [frame], {}]) {
                assert.equal(decode(junk), undefined);
            }
            for (const name of Object.keys(frame)) {
                for (const wrong of [undefined, null, 7, true]) {
                    assert.equal(decode({ ...frame, [name]: wrong }), undefined, name);
                }
            }
        }
        for (const decode of [
            decodeRemoteObject,
            decodeExceptionEvent,
            decodeEvaluateResult,
            decodeEvaluateHandle,
            decodeCookies,
            decodePerformanceMetrics,
        ]) {
            for (const junk of [undefined, null, 'frame', 7, []]) {
                assert.equal(decode(junk), undefined);
            }
        }
    });

    it('what may be missing is left out, never filled in', () => {
        assert.deepEqual(
            decodeRequestWillBeSent({ requestId: '1', request: { url: '/a', method: 'PUT' } }),
            { requestId: '1', request: { url: '/a', method: 'PUT' } },
        );
        assert.deepEqual(decodeResponseReceived({ requestId: '1', response: { status: 500 } }), {
            requestId: '1',
            response: { url: '', status: 500 },
        });
        assert.deepEqual(decodeLoadingFailed({ requestId: '1', errorText: 'net::ERR' }), {
            requestId: '1',
            errorText: 'net::ERR',
        });
        assert.deepEqual(
            decodeRemoteObject({
                value: null,
                unserializableValue: '-0',
                preview: {
                    properties: [{ name: 'a', value: '1' }, { name: 'b' }, { value: '2' }, 7],
                },
            }),
            {
                type: 'object',
                value: null,
                unserializableValue: '-0',
                preview: { properties: [{ name: 'a', value: '1' }, { name: 'b' }] },
            },
        );
        assert.deepEqual(decodeRemoteObject({ type: 'object', preview: {} }), {
            type: 'object',
            preview: {},
        });
        assert.deepEqual(
            decodeConsoleEvent({
                type: 'log',
                args: [],
                timestamp: 5,
                stackTrace: { callFrames: [{ url: 'a.js', lineNumber: 1, columnNumber: 2 }, 7] },
            }),
            {
                type: 'log',
                args: [],
                timestamp: 5,
                stackTrace: { callFrames: [{ url: 'a.js', lineNumber: 1, columnNumber: 2 }] },
            },
        );
    });

    it('evaluate by reference: a promise of Chrome and of WebKit, a value, and what was thrown', () => {
        assert.deepEqual(decodeEvaluateHandle({ result: { subtype: 'promise', objectId: '1' } }), {
            objectId: '1',
            isPromise: true,
            value: undefined,
        });
        assert.deepEqual(
            decodeEvaluateHandle({ result: { className: 'Promise', objectId: '1' } }),
            { objectId: '1', isPromise: true, value: undefined },
        );
        assert.deepEqual(decodeEvaluateHandle({ result: { value: 5 } }), {
            isPromise: false,
            value: 5,
        });
        for (const [exceptionDetails, exception] of [
            [{ exception: { description: 'TypeError: x' }, text: 'Uncaught' }, 'TypeError: x'],
            [{ text: 'Uncaught' }, 'Uncaught'],
            [{}, 'evaluation failed'],
        ] as const) {
            assert.deepEqual(decodeEvaluateHandle({ exceptionDetails, result: { value: 5 } }), {
                isPromise: false,
                value: undefined,
                exception,
            });
        }
    });

    it('subscribe skips frames that do not decode; sendDecoded rejects with the method', async () => {
        let listener: ((params: unknown) => void) | undefined;
        const seen: string[] = [];

        subscribe(
            {
                on: (_method, fn) => {
                    listener = fn;

                    return () => undefined;
                },
            },
            'Runtime.bindingCalled',
            decodeBindingCall,
            ({ payload }) => seen.push(payload),
        );
        listener?.({ name: 'b' });
        listener?.({ name: 'b', payload: 'ok' });
        assert.deepEqual(seen, ['ok']);

        await assert.rejects(
            sendDecoded(
                { send: async () => ({ nope: true }) },
                'Network.getCookies',
                {},
                decodeCookies,
            ),
            /Network\.getCookies: unexpected result/,
        );
    });
});

describe('lab vitals decoder', () => {
    it('reads the collector output field by field', () => {
        assert.deepEqual(
            decodeLabRun({
                lcp: 812,
                fcp: 300,
                cls: null,
                inp: 'x',
                ttfb: 90,
                shifts: [0.01],
                marks: { a: 5, b: 'no' },
            }),
            { lcp: 812, fcp: 300, cls: null, inp: null, ttfb: 90, shifts: [0.01], marks: { a: 5 } },
        );
        assert.equal(decodeLabRun(null), undefined);
    });
});
