// What `reproduce` tells from the reports before and after the phone: which page it is, and where the
// number of one phone stands among those of real users. Synthetic events, no phone.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    compareReleases,
    decodeReports,
    type MetricComparison,
    visitsOf,
} from '../src/rum/compare.ts';
import {
    conditionsOf,
    findPage,
    isPageOf,
    platformsOf,
    shareAsFast,
    slowerPages,
} from '../src/rum/reproduce.ts';
import { createRumAggregator, type VitalMetric } from '../src/rum/server.ts';
import { rate } from '../src/shared/thresholds.ts';

interface Traffic {
    release: string;
    path: string;
    /** Values are spread evenly from half of it. */
    slowest: number;
    events?: number;
    name?: VitalMetric['name'];
    env?: string;
    environment?: 'production' | 'lab';
}

const RELEASES = { baseline: '1.4', candidate: '1.5' };

const compare = (traffic: readonly Traffic[]) => {
    const rum = createRumAggregator({ histogram: true, maxReleases: 5 });

    for (const { release, path, slowest, events = 1000, name = 'LCP', ...more } of traffic) {
        for (let index = 0; index < events; index += 1) {
            const value = (slowest * (events + index)) / (2 * events);

            rum.recordVital({
                name,
                value,
                rating: rate(name, value),
                path,
                schema: 'webview-lens/1',
                eventId: '0'.repeat(32),
                environment: more.environment ?? 'production',
                runtime: 'android-webview',
                release,
                ...(more.env ? { context: { env: more.env } } : {}),
            });
        }
    }

    const reports = decodeReports(JSON.parse(JSON.stringify(rum.report()))) ?? [];

    return { reports, ...compareReleases(reports, { ...RELEASES, minEvents: 500 }) };
};

/** The page in both releases, `times` slower in the new one. */
const page = (path: string, times: number, more: Partial<Traffic> = {}): Traffic[] => [
    { release: '1.4', path, slowest: 2000, ...more },
    { release: '1.5', path, slowest: 2000 * times, ...more },
];

describe('which addresses a page of the reports has', () => {
    const cases: [template: string, page: string, isOne: boolean][] = [
        ['/', '/', true],
        ['/', '/orders', false],
        ['/orders', '/orders', true],
        ['/orders', '/orders?tab=2#last', true],
        ['/orders', '/orders/7', false],
        ['/orders/7', '/orders', false],
        ['/event/:id', '/event/42', true],
        ['/event/:id', '/event/', false],
        ['/event/:id', '/event/42/seats', false],
        ['/event/:id/seats', '/event/42/seats', true],
        ['/event/[id]', '/event/42', true],
        ['/event/[id]', '/place/42', false],
        ['/docs/[...slug]', '/docs/a/b', true],
        ['/docs/[...slug]', '/docs', false],
        ['/docs/[[...slug]]', '/docs', true],
        ['/docs/[[...slug]]', '/docs/a/b', true],
        // Pages that found no room under `maxPaths`: nobody knows which.
        ['other', '/other', false],
        ['other/orders', '/orders', false],
    ];

    for (const [template, address, isOne] of cases) {
        it(`${address} is ${isOne ? '' : 'not '}one of ${template}`, () => {
            assert.equal(isPageOf(template, address), isOne);
        });
    }
});

describe('the pages that got slower', () => {
    it('are single pages, the one that got slowest first; the sum of all pages is no page to open', () => {
        const { comparisons } = compare([
            ...page('/', 1),
            ...page('/orders', 1.5),
            ...page('/event/:id', 3),
        ]);

        assert.ok(comparisons.some(({ path, status }) => path === null && status === 'worse'));
        assert.deepEqual(
            slowerPages(comparisons).map(({ path }) => path),
            ['/event/:id', '/orders'],
        );
    });

    it('are not those with only a timing of the app: a phone here does not measure it', () => {
        const [slower] = slowerPages(compare(page('/orders', 3)).comparisons);

        assert.ok(slower);
        assert.deepEqual(slowerPages([{ ...slower, metric: 'bridge-ready' }]), []);
    });

    it('are none when too few people opened them', () => {
        const { comparisons } = compare([...page('/', 1), ...page('/orders', 3, { events: 100 })]);

        assert.deepEqual(slowerPages(comparisons), []);
    });
});

describe('the page of an address', () => {
    const { comparisons } = compare([
        ...page('/event/new', 1),
        ...page('/event/:id', 3),
        ...page('/event/:id', 3, { env: 'ios-wkwebview' }),
    ]);

    it('is a page of the reports, in every container', () => {
        const found = findPage(comparisons, '/event/42');

        assert.equal(found?.path, '/event/:id');
        assert.deepEqual(
            found?.comparisons.map(({ env, status }) => [env, status]),
            [
                ['android-webview', 'worse'],
                ['ios-wkwebview', 'worse'],
            ],
        );
    });

    it('is the one with that very name before a template that takes it too', () => {
        assert.equal(findPage(comparisons, '/event/new')?.path, '/event/new');
    });

    it('is not there when nobody opened it', () => {
        assert.equal(findPage(comparisons, '/cart'), undefined);
    });
});

describe('the phone for a container', () => {
    const { comparisons } = compare([
        ...page('/a', 3),
        ...page('/a', 3, { env: 'ios-wkwebview' }),
        ...page('/a', 3, { env: 'browser' }),
        ...page('/a', 3, { env: 'superapp' }),
    ]);

    it('is known for the two WebViews only', () => {
        assert.deepEqual(platformsOf(comparisons.filter(({ path }) => path === '/a')), [
            'android',
            'ios',
        ]);
    });
});

describe('where one phone stands among real users', () => {
    const { reports, comparisons } = compare([
        ...page('/a', 2),
        ...page('/a', 9, { environment: 'lab' }),
        ...page('/b', 9),
    ]);
    const place = { metric: 'LCP', env: 'android-webview', path: '/a' };
    const visits = visitsOf(reports, { ...place, release: '1.4' });

    it('takes the visits of that page, container and release from production only', () => {
        assert.equal(visits.count, 1000);
    });

    // Evenly from 1000 to 2000 ms: the share is known.
    for (const [value, share] of [
        [1100, 0.1],
        [1500, 0.5],
        [1750, 0.75],
        [1990, 0.99],
    ] as const) {
        it(`${value} ms is as fast as ${share * 100}% of the visits, within a bucket`, () => {
            const { low = NaN, high = NaN } = shareAsFast(visits, value) ?? {};

            assert.ok(low <= share && share <= high, `${low} to ${high}`);
            assert.ok(high - low <= 0.19, `${low} to ${high}`);
        });
    }

    it('says 0 and 1 beyond all of them, also beyond the scale', () => {
        assert.deepEqual(shareAsFast(visits, 10), { low: 0, high: 0 });
        assert.deepEqual(shareAsFast(visits, 5000), { low: 1, high: 1 });
        assert.deepEqual(shareAsFast(visits, 1_000_000), { low: 1, high: 1 });
    });

    it('counts visits beyond the scale as slower than anything measured on it', () => {
        const slow = { name: 'LCP', count: 4, buckets: { 1024: 1, '+Inf': 3 } };

        assert.deepEqual(shareAsFast(slow, 60_000), { low: 0.25, high: 0.25 });
        assert.deepEqual(shareAsFast(slow, 70_000), { low: 0.25, high: 1 });
    });

    it('counts a value at the bound of a bucket as in it, as the servers do', () => {
        const visits = { name: 'LCP', count: 4, buckets: { 1024: 1, 1116.68: 3 } };

        assert.deepEqual(shareAsFast(visits, 1024), { low: 0, high: 0.25 });
    });

    it('does not guess without a histogram or without visits', () => {
        assert.equal(shareAsFast({ name: 'LCP', count: 5 }, 100), null);
        assert.equal(shareAsFast({ name: 'LCP', count: 0, buckets: {} }, 100), null);
    });

    it('is like the p75 between the p75 of the two releases, easier below and harder above', () => {
        const [comparison] = comparisons.filter(({ path }) => path === '/a');

        assert.ok(comparison);
        assert.equal(conditionsOf(comparison, 1300), 'easier');
        assert.equal(conditionsOf(comparison, 1750), 'similar');
        assert.equal(conditionsOf(comparison, 2500), 'similar');
        assert.equal(conditionsOf(comparison, 3500), 'similar');
        assert.equal(conditionsOf(comparison, 5000), 'harder');
    });

    it('is the same for a release that got faster', () => {
        const [comparison] = compare(page('/a', 0.5)).comparisons.filter(
            ({ path }) => path === '/a',
        );

        assert.ok(comparison);
        assert.equal(conditionsOf(comparison, 700), 'easier');
        assert.equal(conditionsOf(comparison, 1200), 'similar');
        assert.equal(conditionsOf(comparison, 2500), 'harder');
    });

    it('is not told from too few visits, or without a p75', () => {
        const [few] = compare(page('/a', 2, { events: 100 })).comparisons;
        const [some] = comparisons;

        assert.ok(few && some);
        assert.equal(few.status, 'insufficient-data');
        assert.equal(conditionsOf(few, 1000), null);

        const blind: MetricComparison = { ...some, candidate: { ...some.candidate, p75: null } };

        assert.equal(conditionsOf(blind, 1000), null);
    });
});
