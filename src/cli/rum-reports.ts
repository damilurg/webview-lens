// What `rum compare` and `reproduce` share: the files with the reports of the servers, and how their numbers
// are written.

import fs from 'node:fs';

import {
    type ComparedReport,
    type ComparisonStatus,
    decodeReports,
    type MetricComparison,
} from '../rum/compare.ts';
import { histogramBounds } from '../rum/histogram.ts';
import { readJson } from '../shared/decode.ts';
import { errorMessage } from '../shared/utils.ts';

const DEFAULT_MIN_EVENTS = 500;

/** With fewer the bounds of a p75 are those of the whole scale. */
const LEAST_MIN_EVENTS = 30;

export const minEventsOf = (given: string | undefined): number => {
    const events = Number(given ?? DEFAULT_MIN_EVENTS);

    if (!Number.isInteger(events) || events < LEAST_MIN_EVENTS) {
        throw new Error(
            `Invalid --min-events "${given}". Expected an integer >= ${LEAST_MIN_EVENTS}`,
        );
    }

    return events;
};

export const readReports = (file: string): ComparedReport[] => {
    const read = () => {
        try {
            return fs.readFileSync(file, 'utf8');
        } catch (error) {
            throw new Error(`Cannot read ${file}: ${errorMessage(error)}`, { cause: error });
        }
    };
    const json = readJson(read());

    // The message of the parser quotes the file.
    if (!json.ok) throw new Error(`${file}: not JSON`);

    const reports = decodeReports(json.value);

    if (!reports) {
        throw new Error(
            `${file}: not a report of this version of webview-lens. Expected what \`report()\` or \`windows()\` of createRumAggregator returned`,
        );
    }

    return reports;
};

/** Anyone can post a container or a page: nothing in its name may steer the terminal or the CI log. */
export const printable = (text: string): string => text.replace(/\p{C}/gu, '');

export const WORDS: Readonly<Record<ComparisonStatus, string>> = {
    worse: 'worse',
    better: 'better',
    'no-difference': 'no clear difference',
    'insufficient-data': 'insufficient data',
    'n/a': 'n/a',
};

const STATUSES = ['worse', 'better', 'no-difference', 'insufficient-data', 'n/a'] as const;

export const amount = (metric: string, value: number): string =>
    metric === 'CLS' ? value.toFixed(3) : `${Math.round(value)} ms`;

/** At the ends of the scale only the end is known. */
export const p75Text = (metric: string, value: number): string => {
    const bounds = histogramBounds(metric);
    const first = bounds[0] ?? 0;
    const last = bounds.at(-1) ?? Infinity;

    if (value < first) return `under ${amount(metric, first)}`;
    if (value >= last) return `over ${amount(metric, last)}`;

    return amount(metric, value);
};

export const countsOf = (comparisons: readonly MetricComparison[]): string =>
    STATUSES.map((status) => ({
        status,
        count: comparisons.filter((one) => one.status === status).length,
    }))
        .filter(({ count }) => count > 0)
        .map(({ status, count }) => `${count} ${WORDS[status]}`)
        .join(', ');
