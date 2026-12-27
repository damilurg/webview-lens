// Characterization of `measureVitals` around the edges the existing tests leave out: a run that lost
// its collector, throttling a platform cannot do, and what is restored when a navigation fails.
// Fake driver and session only: nothing here ran on a phone.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DeviceDriver, InspectorSession } from '../src/node/drivers/types.ts';
import { measureVitals } from '../src/node/vitals-lab.ts';

const TARGET = {
    id: 'p1',
    platform: 'android' as const,
    type: 'page',
    url: 'https://stand.example.test/home?utm=x',
    title: 'Stand',
    debuggerUrl: 'ws://fake',
};

const run = (lcp: number) => JSON.stringify({ lcp, fcp: 400, cls: 0, inp: null, ttfb: 90 });

/** A driver whose session answers each collector read with the next of `answers`. */
const fakeDriver = (
    answers: unknown[],
    over: Partial<InspectorSession> = {},
    platform: 'android' | 'ios' = 'android',
) => {
    const events: string[] = [];
    const session: InspectorSession = {
        platform,
        capabilities: { lcp: true, cls: true, inp: true, cdpFetchOverride: true },
        evaluate: async () => answers.shift(),
        addInitScript: async () => undefined,
        navigate: async (url) => void events.push(`navigate ${url}`),
        reload: async () => undefined,
        setCacheDisabled: async (disabled) => void events.push(`cache disabled=${disabled}`),
        close: () => void events.push('close'),
        closed: new Promise<void>(() => undefined),
        ...over,
    };
    const driver: DeviceDriver = {
        platform,
        listDevices: () => [],
        isAvailable: () => true,
        diagnose: async () => '',
        doctor: async () => ({ platform, checks: [], targets: [TARGET] }),
        listTargets: async () => [TARGET],
        waitForTarget: async () => TARGET,
        getDeviceDescription: async () => 'Pixel (Android WebView)',
        connectInspector: async () => session,
    };

    return { driver, events };
};

const measure = (driver: DeviceDriver, runs: number) =>
    measureVitals({
        driver,
        paths: ['/', '/cart'],
        runs,
        settleMs: 0,
        log: () => undefined,
    });

describe('measureVitals', () => {
    it('measures each path on the origin of the open page, and the median skips a run that lost the collector', async () => {
        // `null` is what the page answers when window.__webviewLensVitals is missing.
        const { driver, events } = fakeDriver([
            run(1000),
            'null',
            run(3000),
            run(500),
            run(700),
            run(900),
        ]);
        const result = await measure(driver, 3);

        assert.deepEqual(
            events.filter((event) => event.startsWith('navigate')),
            [
                ...Array.from({ length: 3 }, () => 'navigate https://stand.example.test/'),
                ...Array.from({ length: 3 }, () => 'navigate https://stand.example.test/cart'),
            ],
        );
        assert.deepEqual(
            result.rows.map((row) => [row.path, row.LCP]),
            [
                ['/', 2000],
                ['/cart', 700],
            ],
        );
        assert.equal(result.origin, 'https://stand.example.test');
    });

    it('follows the marks it is asked for, with the script of the page, and says in the row what each run gave', async () => {
        const scripts: string[] = [];
        const lines: string[] = [];
        const { driver } = fakeDriver(
            [
                JSON.stringify({ lcp: 1, fcp: 1, cls: 0, inp: null, ttfb: 1, markTimes: [480] }),
                'null',
            ],
            { addInitScript: async (source) => void scripts.push(source) },
        );
        const { rows } = await measureVitals({
            driver,
            paths: ['/'],
            runs: 2,
            settleMs: 0,
            marks: ['bridge-ready'],
            log: (line) => lines.push(line),
        });

        assert.equal(scripts.length, 1);
        assert.match(scripts[0] ?? '', /\["bridge-ready"\]/);
        assert.deepEqual(rows[0]?.markTimes, { 'bridge-ready': [480, null] });
        assert.ok(lines.includes('  / #1: LCP 1 ms, CLS 0.000, mark:bridge-ready 480 ms'));
        assert.ok(lines.includes('  / #2: LCP —, CLS —, mark:bridge-ready —'));
    });

    it('tells in the log when the platform cannot throttle, and still measures', async () => {
        const lines: string[] = [];
        const { driver } = fakeDriver([run(100)], {}, 'ios');
        const result = await measureVitals({
            driver,
            paths: ['/'],
            runs: 1,
            settleMs: 0,
            throttle: 'slow-4g',
            cpu: 4,
            log: (line) => lines.push(line),
        });

        assert.ok(lines.includes('Note: network throttling (slow-4g) is not supported on ios'));
        assert.ok(lines.includes('Note: CPU throttling (4x) is not supported on ios'));
        assert.equal(result.rows[0]?.LCP, 100);
    });

    it('a failed navigation rejects, and the throttling, the cache and the session are given back', async () => {
        const throttled: string[] = [];
        const { driver, events } = fakeDriver([], {
            navigate: async () => {
                throw new Error('Navigation timed out');
            },
            setNetworkThrottle: async (preset) => void throttled.push(`network ${preset}`),
            setCpuThrottle: async (rate) => void throttled.push(`cpu ${rate}`),
        });

        await assert.rejects(
            measureVitals({
                driver,
                paths: ['/'],
                runs: 1,
                settleMs: 0,
                cold: true,
                throttle: '3g',
                cpu: 6,
                log: () => undefined,
            }),
            /Navigation timed out/,
        );
        assert.deepEqual(throttled, ['network 3g', 'cpu 6', 'network none', 'cpu 1']);
        assert.deepEqual(events, ['cache disabled=true', 'cache disabled=false', 'close']);
    });
});
