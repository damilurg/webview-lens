// Budgets for the marks that the page sets itself with `performance.mark`: `--budget mark:bridge-ready=500`.
// The name is the app's own: what it means is not known here. A mark that never came is not measured, and that
// is no pass. Pure: a text and numbers in, verdicts out.
//
// Internal: `vitals` and `audit --budget` use it. `parseBudgets` and `checkBudgets` of the library know the
// Web Vitals only.

import { isMetricName, METRIC_NAMES } from '../shared/thresholds.ts';
import {
    type BudgetThresholds,
    formatMark,
    type LabRow,
    median,
    parseBudgets,
} from './vitals-lab.ts';

/** Without it a name is that of a Web Vital, so a typo in one is an error at once. */
const PREFIX = 'mark:';

/** ms by the name of the mark. A map: a page may call its mark `constructor`. */
export type MarkBudgets = ReadonlyMap<string, number>;

export interface BudgetSpec {
    metrics: BudgetThresholds;
    marks: MarkBudgets;
}

/** `mark:bridge-ready=500`: up to the last `=`, because a name may have one. */
const parseMark = (part: string): readonly [name: string, limit: number] => {
    const at = part.lastIndexOf('=');
    const name = part.slice(PREFIX.length, at < PREFIX.length ? undefined : at).trim();
    const value = at < PREFIX.length ? '' : part.slice(at + 1).trim();
    const limit = Number(value);

    if (name === '') {
        throw new Error(`Expected a name after "${PREFIX}", such as ${PREFIX}bridge-ready=500`);
    }
    if (value === '' || !Number.isFinite(limit) || limit < 0) {
        throw new Error(`Invalid budget value "${value}" for ${PREFIX}${name}. Expected ms`);
    }

    return [name, limit];
};

/** The value of `--budget`: Web Vitals as `parseBudgets` reads them, and marks. */
export const parseBudgetSpec = (spec: string): BudgetSpec => {
    const parts = spec
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
    const metrics = parts.filter((part) => !part.startsWith(PREFIX));
    const unknown = metrics
        .map((part) => (part.split('=')[0] ?? '').trim())
        .find((name) => !isMetricName(name.toUpperCase()));

    if (unknown !== undefined) {
        throw new Error(
            `Unknown budget metric "${unknown}". Expected one of: ${METRIC_NAMES.join(', ')}, or ${PREFIX}${unknown || 'name'} for a mark that the page sets itself`,
        );
    }

    return {
        metrics: parseBudgets(metrics.join(',')),
        marks: new Map(parts.filter((part) => part.startsWith(PREFIX)).map(parseMark)),
    };
};

export interface MarkCheck {
    /** `mark:bridge-ready`, as in the budget. */
    readonly metric: string;
    readonly status: 'pass' | 'fail';
    /** null: not measured. */
    readonly value: number | null;
    readonly limit: number;
    readonly detail: string;
}

/**
 * The median of the runs, where a run without the mark counts as the slowest: the other runs do not speak for
 * it. When the median falls on such a run, there is no value.
 */
const medianOf = (times: readonly (number | null)[]): number | null => {
    const middle = median(times.map((time) => time ?? Number.POSITIVE_INFINITY));

    return middle !== null && Number.isFinite(middle) ? middle : null;
};

const judge = (metric: string, limit: number, times: readonly (number | null)[]): MarkCheck => {
    const value = medianOf(times);
    const set = times.filter((time) => time !== null).length;
    const runs = `set in ${set} of ${times.length} runs`;

    if (value === null) {
        const reason =
            set === 0
                ? 'the page did not set it while it was watched. Is the name the same?'
                : runs;

        return { metric, status: 'fail', value, limit, detail: `not measured: ${reason}` };
    }

    const isOver = value > limit;
    const verdict = `${formatMark(value)}, ${isOver ? 'over the budget of' : 'within'} ${formatMark(limit)}`;

    return {
        metric,
        status: isOver ? 'fail' : 'pass',
        value,
        limit,
        detail: set === times.length ? verdict : `${verdict} (${runs})`,
    };
};

/** `markTimes` of a row, against the budgets. */
export const judgeMarks = (
    markTimes: LabRow['markTimes'],
    budgets: MarkBudgets,
): readonly MarkCheck[] =>
    [...budgets].map(([name, limit]) =>
        judge(`${PREFIX}${name}`, limit, new Map(Object.entries(markTimes ?? {})).get(name) ?? []),
    );
