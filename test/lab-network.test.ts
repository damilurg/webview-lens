// How long a simulated network holds an answer back, on a clock of the test.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';

import { createLabNetwork, wireSize } from '../src/node/drivers/playwright/network.ts';

const PROFILE = {
    offline: false,
    latency: 100,
    downloadThroughput: 1000,
    uploadThroughput: 500,
};

/** Waits are written down instead of waited for. */
const create = () => {
    const clock = { now: 0 };
    const waits: number[] = [];
    const network = createLabNetwork({
        profile: PROFILE,
        signal: new AbortController().signal,
        now: () => clock.now,
        wait: async (ms) => void waits.push(ms),
    });

    return { clock, waits, network };
};

describe('the simulated slow network', () => {
    it('holds an answer for the latency and for the time its bytes take', async () => {
        const { network, waits } = create();

        await network.hold({ sent: 0, received: 0 });
        await network.hold({ sent: 0, received: 2000 });
        assert.deepEqual(waits, [100, 2100]);
    });

    it('answers at the same time share the line; one after a pause has it alone', async () => {
        const { network, waits, clock } = create();

        await network.hold({ sent: 0, received: 1000 });
        await network.hold({ sent: 0, received: 1000 });
        clock.now = 5000;
        await network.hold({ sent: 0, received: 1000 });
        assert.deepEqual(waits, [1100, 2100, 1100]);
    });

    it('what the page sends takes its time as well, on a line of its own', async () => {
        const { network, waits } = create();

        await network.hold({ sent: 1000, received: 1000 });
        assert.deepEqual(waits, [3100]);
    });

    it('is lost once, and stays lost', () => {
        const { network } = create();

        assert.equal(network.isLost(), false);
        network.lose();
        assert.equal(network.isLost(), true);
    });
});

describe('the size of an answer on the way', () => {
    const body = Buffer.from('x'.repeat(10_000));

    it('is what the server said, else that of the body, packed when it was packed', () => {
        assert.equal(wireSize({ 'content-length': '120', 'content-encoding': 'br' }, body), 120);
        assert.equal(wireSize({}, body), 10_000);
        assert.equal(wireSize({ 'content-encoding': 'gzip' }, body), gzipSync(body).length);
        assert.equal(wireSize({ 'content-encoding': 'identity' }, body), 10_000);
        assert.equal(wireSize({ 'content-length': 'many' }, body), 10_000);
    });
});
