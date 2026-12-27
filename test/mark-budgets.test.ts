// Budgets for the marks that a page sets itself (`performance.mark`). The script of the page runs here
// with the User Timing of Node, which is an implementation of its own and not a double; not in a browser.
import assert from 'node:assert/strict';
import { performance, PerformanceObserver } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';

import { judgeMarks, parseBudgetSpec } from '../src/node/mark-budgets.ts';
import {
    COLLECTOR,
    collectorFor,
    decodeLabRun,
    parseBudgets,
    summarizeRuns,
} from '../src/node/vitals-lab.ts';
import { parseJson, rec } from '../src/shared/decode.ts';

const judged = (times: (number | null)[], limit = 500) => {
    const [check] = judgeMarks({ ready: times }, new Map([['ready', limit]]));

    return check ?? assert.fail('no check');
};

describe('a budget of the spec', () => {
    it('names a mark with `mark:`, next to the Web Vitals', () => {
        const { metrics, marks } = parseBudgetSpec('lcp=2500, mark:bridge-ready=500 ,CLS=0.1');

        assert.deepEqual(metrics, { LCP: 2500, CLS: 0.1 });
        assert.deepEqual([...marks], [['bridge-ready', 500]]);
    });

    it('takes the name as the page writes it: letters of both cases, `=`, `:` and names of an object', () => {
        const names = ['Auth Ready', 'a=b', 'mark:x', '__proto__', 'constructor', 'lcp', 'готово'];
        const { metrics, marks } = parseBudgetSpec(names.map((n) => `mark:${n}=1`).join(','));

        assert.deepEqual([...marks.keys()], names);
        assert.deepEqual(metrics, {});
    });

    it('without the prefix is still an unknown metric, so a typo stops at once; the error tells the way', () => {
        assert.throws(
            () => parseBudgetSpec('bridge-ready=500'),
            /Unknown budget metric "bridge-ready"\. Expected one of: LCP, .*, or mark:bridge-ready for a mark that the page sets/,
        );
        assert.throws(() => parseBudgetSpec('lpc=2500'), /Unknown budget metric "lpc"/);
    });

    it('needs a name and a limit', () => {
        for (const spec of ['mark:=500', 'mark:', 'mark: =5']) {
            assert.throws(() => parseBudgetSpec(spec), /Expected a name after "mark:"/, spec);
        }
        for (const spec of ['mark:a', 'mark:a=', 'mark:a=fast', 'mark:a=-1', 'mark:a=Infinity']) {
            assert.throws(() => parseBudgetSpec(spec), /Invalid budget value .* for mark:a/, spec);
        }
        assert.throws(() => parseBudgetSpec('lcp=-10'), /Invalid budget value "-10" for LCP/);
    });

    it('of the library is as before: only the Web Vitals', () => {
        assert.throws(() => parseBudgets('mark:bridge-ready=500'), /Unknown budget metric/);
    });
});

describe('a mark against its budget', () => {
    it('up to the limit passes, above it fails; the median of the runs counts', () => {
        assert.deepEqual(judged([700, 500, 100]), {
            metric: 'mark:ready',
            status: 'pass',
            value: 500,
            limit: 500,
            detail: '500 ms, within 500 ms',
        });
        assert.deepEqual(judged([100, 501, 900]), {
            metric: 'mark:ready',
            status: 'fail',
            value: 501,
            limit: 500,
            detail: '501 ms, over the budget of 500 ms',
        });
    });

    it('a mark at 0 is measured', () => {
        assert.equal(judged([0], 0).status, 'pass');
    });

    it('that was never set is not measured: no value, and no pass', () => {
        const check = judged([null, null, null], 1e9);

        assert.equal(check.status, 'fail');
        assert.equal(check.value, null);
        assert.match(check.detail, /^not measured: the page did not set it/);
        assert.equal(judgeMarks({}, new Map([['ready', 1]]))[0]?.value, null);
        assert.equal(judgeMarks(undefined, new Map([['ready', 1]]))[0]?.status, 'fail');
    });

    it('a run without it counts as the slowest: the runs that had it do not speak for it', () => {
        // The median of the two numbers alone would be 150.
        assert.equal(judged([100, null, 200]).value, 200);
        assert.match(
            judged([100, null, 200]).detail,
            /200 ms, within 500 ms \(set in 2 of 3 runs\)/,
        );

        const mostly = judged([100, null, null]);

        assert.equal(mostly.status, 'fail');
        assert.equal(mostly.value, null);
        assert.match(mostly.detail, /not measured: set in 1 of 3 runs/);
        assert.equal(judged([100, null]).value, null);
    });
});

describe('the script in the page', () => {
    /** A page of its own: what `set` does, before the script, before or after `load`, and what the lab reads then. */
    const read = async (
        names: readonly string[],
        {
            earlier = () => undefined,
            before = () => undefined,
            after = () => undefined,
        }: Record<string, () => unknown>,
    ) => {
        const loads: (() => void)[] = [];
        const page: Record<string, unknown> = {
            performance,
            PerformanceObserver,
            addEventListener: (_: string, onLoad: () => void) => loads.push(onLoad),
        };

        page.window = page;
        performance.clearMarks();
        earlier();
        vm.runInNewContext(collectorFor(names), page);
        before();
        loads.forEach((onLoad) => onLoad());
        after();
        // Node gives the marks to the observer in an immediate, and this one comes after it, however
        // busy the computer is. A pause of some milliseconds can end before it.
        await setImmediate();
        performance.clearMarks();

        const run = decodeLabRun(parseJson(JSON.stringify(page.__webviewLensVitals)));

        return run ?? assert.fail('no run');
    };
    const mark = (name: string, startTime: number) => performance.mark(name, { startTime });

    it('sees a mark that is set after `load`, as a bridge often is', async () => {
        const run = await read(['bridge-ready', 'auth-ready'], {
            before: () => mark('auth-ready', 120),
            after: () => mark('bridge-ready', 480.5),
        });

        assert.deepEqual(run.markTimes, [480.5, 120]);
        // As before: what was there at `load`.
        assert.deepEqual(run.marks, { 'auth-ready': 120 });
    });

    it('sees a mark that was there before the script', async () => {
        const run = await read(['ready'], { earlier: () => mark('ready', 40) });

        assert.deepEqual(run.markTimes, [40]);
    });

    it('takes the first time of a mark that is set again, also when the page clears its marks', async () => {
        const run = await read(['ready'], {
            before: () => {
                mark('ready', 0);
                mark('ready', 900);
                performance.clearMarks();
            },
            after: () => mark('ready', 1900),
        });

        assert.deepEqual(run.markTimes, [0]);
    });

    it('gives null for a mark that never came, and only the marks that were asked for', async () => {
        const run = await read(['__proto__', 'Ready', 'constructor'], {
            after: () => {
                mark('ready', 1);
                mark('user-4711', 2);
                mark('constructor', 3);
            },
        });

        assert.deepEqual(run.markTimes, [null, null, 3]);
        assert.doesNotMatch(JSON.stringify(run), /4711/);
    });

    it('is the published collector to the letter when no mark is asked for', () => {
        assert.equal(collectorFor([]), COLLECTOR);
    });

    it('a name cannot end the string it stands in', async () => {
        const name = `'"\`\\\n\u2028</script>\${1}`;

        assert.deepEqual((await read([name], { after: () => mark(name, 7) })).markTimes, [7]);
    });
});

describe('the marks of several runs', () => {
    const run = (markTimes?: (number | null)[]) => ({
        lcp: 1,
        fcp: 1,
        cls: 0,
        inp: null,
        ttfb: 1,
        ...(markTimes ? { markTimes } : {}),
    });

    it('are in the row by name and run; a run that lost the collector has none', () => {
        const row = summarizeRuns(
            '/',
            [run([10, null]), run(), run([30, 5])],
            [],
            ['a', '__proto__'],
        );

        assert.deepEqual(Object.entries(row.markTimes ?? {}), [
            ['a', [10, null, 30]],
            ['__proto__', [null, null, 5]],
        ]);
    });

    it('are not in the row when no mark was asked for', () => {
        assert.equal('markTimes' in summarizeRuns('/', [run()]), false);
    });

    it('what is no number in the answer of the page is no time', () => {
        const answer = rec({ ...run(), markTimes: [1, '2', null, Number.NaN] });

        assert.deepEqual(decodeLabRun(answer)?.markTimes, [1, null, null, null]);
        assert.equal(decodeLabRun({ ...run(), markTimes: 'x' })?.markTimes, undefined);
    });
});
