// Characterization of the limits that keep RUM input from growing without bound or poisoning
// the aggregator, as of f3aa23d: what the server-side parsers refuse and how the aggregator caps
// series. The input is JSON text, as a page sends it.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    createRumAggregator,
    type ParseOptions,
    parseTiming,
    parseVital,
} from '../src/rum/server.ts';

const vital = (over: Record<string, unknown>, options?: ParseOptions) =>
    parseVital(
        JSON.parse(JSON.stringify({ name: 'LCP', value: 1, rating: 'good', path: '/', ...over })),
        options,
    );

describe('RUM parsers: what is refused', () => {
    it('context tags that are poisoned or unbounded refuse the whole report', () => {
        const longValue = 'x'.repeat(121);
        const tooMany = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v']));
        const refused: Record<string, unknown>[] = [
            { env: 'a', '': 'empty key' },
            { 'bad key!': 'v' },
            { env: 7 },
            { env: longValue },
            tooMany,
        ];

        for (const context of refused)
            assert.equal(vital({ context }), null, JSON.stringify(context));
        // Written out as JSON text: JSON.parse makes `__proto__` and `constructor` own keys.
        for (const key of ['__proto__', 'constructor']) {
            const input: unknown = JSON.parse(
                `{"name":"LCP","value":1,"rating":"good","path":"/","context":{"${key}":"x"}}`,
            );

            assert.equal(parseVital(input), null, key);
        }
        assert.equal(vital({ context: ['a'] }), null);
        assert.equal(vital({ context: null }), null);
    });

    it('accepts ten tags of 120 characters, and the same limits apply to custom timings', () => {
        const edge = Object.fromEntries(
            Array.from({ length: 10 }, (_, i) => [`k${i}`, 'x'.repeat(120)]),
        );

        assert.deepEqual(vital({ context: edge })?.context, edge);
        assert.equal(
            parseTiming({
                name: 'bridge_init',
                duration: 5,
                path: '/',
                context: { env: 'x'.repeat(121) },
            }),
            null,
        );
    });

    it('a navigation type over 40 characters or of the wrong type refuses the report', () => {
        assert.equal(vital({ navigationType: 'reload' })?.navigationType, 'reload');
        // One the schema does not know is left out, and kept only for a body taken as it is.
        assert.equal(vital({ navigationType: 'n'.repeat(40) })?.navigationType, undefined);
        assert.equal(
            vital({ navigationType: 'n'.repeat(40) }, { scrubLegacy: false })?.navigationType,
            'n'.repeat(40),
        );
        assert.equal(vital({ navigationType: 'n'.repeat(41) }), null);
        assert.equal(vital({ navigationType: 5 }), null);
    });
});

describe('createRumAggregator: error counters', () => {
    it('count per path and env, with defaults for what the page left out', () => {
        const aggregator = createRumAggregator();

        aggregator.recordError({ fields: { path: '/cart', context: { env: 'ios-wkwebview' } } });
        aggregator.recordError({ fields: { path: '/cart', context: { env: 'ios-wkwebview' } } });
        aggregator.recordError({ fields: { message: 'no path, no context' } });
        aggregator.recordError({ fields: { path: '', context: { env: '' } } });

        assert.deepEqual(aggregator.snapshot().errors, [
            { path: '/cart', env: 'ios-wkwebview', count: 2 },
            { path: '/', env: 'unknown', count: 2 },
        ]);
    });

    it('stop taking new error series at maxSeries, but keep counting the ones it has', () => {
        const aggregator = createRumAggregator({ maxSeries: 2 });

        for (const path of ['/a', '/b', '/c', '/a', '/c'])
            aggregator.recordError({ fields: { path } });

        assert.deepEqual(aggregator.snapshot().errors, [
            { path: '/a', env: 'unknown', count: 2 },
            { path: '/b', env: 'unknown', count: 1 },
        ]);
    });
});
