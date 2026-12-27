// What a measured page means for a budget. Pure: numbers in, verdicts out.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decodeMeasured, judgeBudgets, type Measured } from '../src/node/budget-audit.ts';
import { parseBudgets } from '../src/node/vitals-lab.ts';

const measured = (more: Partial<Measured> = {}): Measured => ({
    values: { LCP: 2000, FCP: 900, CLS: 0.05, INP: null, TTFB: 100 },
    supported: ['LCP', 'FCP', 'CLS', 'INP', 'TTFB'],
    isRouted: false,
    ...more,
});
const statuses = (spec: string, page = measured()) =>
    judgeBudgets(page, parseBudgets(spec)).map(
        ({ metric, status, value }) => [metric, status, value] as const,
    );

describe('budgets of a page in the lab', () => {
    it('up to the limit passes, above it fails, the same as in vitals', () => {
        assert.deepEqual(statuses('lcp=2000,fcp=899,cls=0.05'), [
            ['LCP', 'pass', 2000],
            ['FCP', 'fail', 900],
            ['CLS', 'pass', 0.05],
        ]);
    });

    it('what this WebKit does not measure fails without a value: never a pass and never 0', () => {
        const page = measured({
            values: { LCP: 2000, FCP: 900, CLS: null, INP: null, TTFB: 100 },
            supported: ['LCP', 'FCP', 'TTFB'],
        });
        const [lcp, cls] = judgeBudgets(page, parseBudgets('cls=0.1,lcp=2500'));

        assert.equal(lcp?.status, 'pass');
        assert.equal(cls?.status, 'fail');
        assert.equal(cls?.value, null);
        assert.match(cls?.detail ?? '', /^not measured: this WebKit does not measure CLS\. /);
        // The budget may be that of the config, made for a phone.
        assert.match(
            cls?.detail ?? '',
            /Leave CLS out: --budget .* wins over "budget" of the config/,
        );
    });

    it('INP needs a person who taps, wherever it is supported', () => {
        const [inp] = judgeBudgets(measured(), parseBudgets('inp=200'));

        assert.equal(inp?.status, 'fail');
        assert.equal(inp?.value, null);
        assert.match(inp?.detail ?? '', /vitals --interact/);
    });

    it('TTFB is not measured where the answers are handed to the page: the browser has no time for them', () => {
        assert.deepEqual(statuses('ttfb=800', measured({ isRouted: true })), [
            ['TTFB', 'fail', null],
        ]);
    });

    it('a metric that is measured here and that the page did not give is a failure', () => {
        const [lcp] = judgeBudgets(
            measured({ values: { LCP: null, FCP: null, CLS: 0, INP: null, TTFB: 1 } }),
            parseBudgets('lcp=2500'),
        );

        assert.equal(lcp?.status, 'fail');
        assert.match(lcp?.detail ?? '', /^not measured: the page gave no LCP/);
    });
});

describe('what the page answers', () => {
    it('is decoded; a TTFB of 0 is no time', () => {
        const answer = decodeMeasured({
            vitals: { lcp: 10, fcp: 5, cls: null, inp: null, ttfb: 0 },
            types: ['paint', 'navigation', 7],
            address: 'http://localhost/cart?q=1',
        });

        assert.equal(answer?.run.ttfb, null);
        assert.equal(answer?.run.lcp, 10);
        assert.deepEqual(answer?.supported, ['FCP', 'TTFB']);
        assert.equal(answer?.address, 'http://localhost/cart?q=1');
        assert.equal(decodeMeasured({ vitals: null, types: [] }), undefined);
    });
});
