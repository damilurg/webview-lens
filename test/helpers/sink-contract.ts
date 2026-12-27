// What every sink of `webview-lens/rum/server` must do, whatever storage is behind it.

import assert from 'node:assert/strict';
import { it } from 'node:test';

import type {
    MetricBatch,
    MetricEvent,
    MetricsSink,
    RumEnvironment,
    VitalMetric,
} from '../../src/rum/server.ts';

export const vital = (fields: Partial<VitalMetric> = {}): VitalMetric => ({
    name: 'LCP',
    value: 1000,
    rating: 'good',
    path: '/',
    ...fields,
});

/** One event of each kind. */
export const eventsOf = (environment: RumEnvironment, receivedAt = 0): MetricEvent[] => [
    { kind: 'vital', environment, receivedAt, data: vital({ context: { env: 'browser' } }) },
    {
        kind: 'timing',
        environment,
        receivedAt,
        data: { name: 'bridge.ready', duration: 40, path: '/' },
    },
    { kind: 'error', environment, receivedAt, data: { path: '/' } },
    { kind: 'dropped', environment, receivedAt, data: { counts: { overflow: 2 } } },
];

const deepFreeze = <T>(value: T): T => {
    if (typeof value !== 'object' || value === null) return value;
    Object.values(value).forEach(deepFreeze);

    return Object.freeze(value);
};

const batchOf = (events: readonly MetricEvent[], id = 'a'.repeat(32)): MetricBatch =>
    deepFreeze({ id, events });

export interface SinkUnderTest {
    sink: MetricsSink;
    /** How many vitals the storage has of an environment. */
    countVitals: (environment: RumEnvironment) => number | Promise<number>;
}

export const itKeepsTheSinkContract = (create: () => SinkUnderTest | Promise<SinkUnderTest>) => {
    const options = { signal: new AbortController().signal };

    it('has a name, and takes a batch without events', async () => {
        const { sink } = await create();

        assert.ok(sink.name.length > 0);
        await sink.write(batchOf([]), options);
    });

    it('takes every kind of event and changes none of them: other sinks get the same objects', async () => {
        const { sink, countVitals } = await create();

        // Frozen: a change would throw.
        await sink.write(batchOf(eventsOf('production')), options);
        assert.equal(await countVitals('production'), 1);
    });

    it('keeps the numbers of each environment apart', async () => {
        const { sink, countVitals } = await create();
        const events = [
            ...eventsOf('production'),
            ...eventsOf('lab'),
            ...eventsOf('lab'),
            ...eventsOf('synthetic'),
            ...eventsOf('synthetic'),
            ...eventsOf('synthetic'),
        ];

        await sink.write(batchOf(events), options);
        assert.deepEqual(
            [
                await countVitals('production'),
                await countVitals('lab'),
                await countVitals('synthetic'),
            ],
            [1, 2, 3],
        );
    });
};
