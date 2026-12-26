// `rum compare`: whether a release is slower for real users than the one before, in which metric,
// container and page. It reads files with the reports of the servers, and needs no phone.

import fs from 'node:fs';

import {
    type ComparedReport,
    compareReleases,
    type ComparisonStatus,
    decodeReports,
    type MetricComparison,
    type ReleaseComparison,
} from '../../rum/compare.ts';
import { histogramBounds } from '../../rum/histogram.ts';
import { readJson } from '../../shared/decode.ts';
import { errorMessage } from '../../shared/utils.ts';
import type { CliContext } from '../context.ts';
import { JSON_SCHEMA_VERSION } from '../json.ts';
import { terminal } from '../output.ts';

const USAGE =
    'Expected webview-lens rum compare <report.json…> --baseline 1.4 --candidate 1.5, with files that hold what `report()` or `windows()` of createRumAggregator returned';

const DEFAULT_MIN_EVENTS = 500;

/** With fewer the bounds of a p75 are those of the whole scale. */
const LEAST_MIN_EVENTS = 30;

const minEventsOf = (given: string | undefined): number => {
    const events = Number(given ?? DEFAULT_MIN_EVENTS);

    if (!Number.isInteger(events) || events < LEAST_MIN_EVENTS) {
        throw new Error(
            `Invalid --min-events "${given}". Expected an integer >= ${LEAST_MIN_EVENTS}`,
        );
    }

    return events;
};

const readReports = (file: string): ComparedReport[] => {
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
const printable = (text: string): string => text.replace(/\p{C}/gu, '');

const MARKS: Readonly<Record<ComparisonStatus, string>> = {
    worse: '✗',
    better: '✓',
    'no-difference': '✓',
    'insufficient-data': '–',
    'n/a': '–',
};

const WORDS: Readonly<Record<ComparisonStatus, string>> = {
    worse: 'worse',
    better: 'better',
    'no-difference': 'no clear difference',
    'insufficient-data': 'insufficient data',
    'n/a': 'n/a',
};

const STATUSES = ['worse', 'better', 'no-difference', 'insufficient-data', 'n/a'] as const;

const amount = (metric: string, value: number): string =>
    metric === 'CLS' ? value.toFixed(3) : `${Math.round(value)} ms`;

/** At the ends of the scale only the end is known. */
const p75Text = (metric: string, value: number): string => {
    const bounds = histogramBounds(metric);
    const first = bounds[0] ?? 0;
    const last = bounds.at(-1) ?? Infinity;

    if (value < first) return `under ${amount(metric, first)}`;
    if (value >= last) return `over ${amount(metric, last)}`;

    return amount(metric, value);
};

const percent = (share: number): string => `${(share * 100).toFixed(1)}%`;

const comparisonLine = (comparison: MetricComparison, minEvents: number): string => {
    const { metric, path, status, baseline, candidate, possibleIncrease } = comparison;
    const name = [path, metric].filter((part) => part !== null).join(' ');
    const events = `${baseline.events} → ${candidate.events} events`;
    const start = `  ${MARKS[status]} ${printable(name)}: ${WORDS[status]}`;

    if (status === 'insufficient-data') return `${start}, ${events}, ${minEvents} of each needed`;

    const most =
        status === 'no-difference' && possibleIncrease !== null
            ? ` (at most ${amount(metric, possibleIncrease)} more)`
            : '';
    const p75 =
        baseline.p75 && candidate.p75
            ? [
                  `p75 ${p75Text(metric, baseline.p75.value)} → ${p75Text(metric, candidate.p75.value)}${most}`,
              ]
            : ['no p75: set `histogram: true` on every server'];
    const good =
        baseline.good !== null && candidate.good !== null
            ? [`good ${percent(baseline.good)} → ${percent(candidate.good)}`]
            : [];

    return [start, ...p75, ...good, events].join(', ');
};

const countsOf = (comparisons: readonly MetricComparison[]): string =>
    STATUSES.map((status) => ({
        status,
        count: comparisons.filter((one) => one.status === status).length,
    }))
        .filter(({ count }) => count > 0)
        .map(({ status, count }) => `${count} ${WORDS[status]}`)
        .join(', ');

/** Of a single page only what changed: there can be hundreds of them. */
const containerLines = (
    env: string,
    comparisons: readonly MetricComparison[],
    minEvents: number,
): string[] => {
    const pages = comparisons.filter(({ path }) => path !== null);
    const changed = pages.filter(({ status }) => status === 'worse' || status === 'better');
    const others = pages.filter((one) => !changed.includes(one));

    return [
        `${printable(env)}, all pages`,
        ...comparisons
            .filter(({ path }) => path === null)
            .map((comparison) => comparisonLine(comparison, minEvents)),
        `${printable(env)}, by page`,
        ...changed.map((comparison) => comparisonLine(comparison, minEvents)),
        ...(others.length > 0 ? [`  others: ${countsOf(others)}`] : []),
        '',
    ];
};

const isTold = ({ status }: MetricComparison): boolean =>
    status === 'worse' || status === 'better' || status === 'no-difference';

/** The same as the exit code: nothing is worse, and something could be compared at all. */
const isOk = (comparisons: readonly MetricComparison[]): boolean =>
    comparisons.some(isTold) && !comparisons.some(({ status }) => status === 'worse');

const minutes = (time: number): string => `${new Date(time).toISOString().slice(0, 16)}Z`;

const compareLines = (
    { from, to, leftOut, comparisons }: ReleaseComparison,
    { baseline, candidate, minEvents }: { baseline: string; candidate: string; minEvents: number },
): string[] => {
    const containers = [...new Set(comparisons.map(({ env }) => env))];

    return [
        `Release ${candidate} against ${baseline}, production, ${minutes(from)} to ${minutes(to)}`,
        '',
        ...containers.flatMap((env) =>
            containerLines(
                env,
                comparisons.filter((one) => one.env === env),
                minEvents,
            ),
        ),
        ...(leftOut > 0
            ? [
                  `${leftOut} events of these reports found no room on the server and are in no number: raise \`maxSeries\` or set \`maxPaths\``,
              ]
            : []),
        comparisons.some(isTold)
            ? `Result: ${countsOf(comparisons)}`
            : `Result: nothing could be compared, ${countsOf(comparisons)}`,
    ];
};

export const rum = async ({ args, values }: CliContext): Promise<void> => {
    const [subject, ...files] = args;
    const { baseline, candidate } = values;

    if (subject !== 'compare' || files.length === 0 || !baseline || !candidate) {
        throw new Error(USAGE);
    }

    const options = { baseline, candidate, minEvents: minEventsOf(values['min-events']) };
    const comparison = compareReleases(files.flatMap(readReports), options);
    const ok = isOk(comparison.comparisons);

    if (!ok) process.exitCode = 1;
    if (values.json) {
        return terminal.json({
            schemaVersion: JSON_SCHEMA_VERSION,
            command: 'rum compare',
            ok,
            ...options,
            ...comparison,
        });
    }
    compareLines(comparison, options).forEach((line) => terminal.line(line));
};
