// `rum compare`: whether a release is slower for real users than the one before, in which metric,
// container and page. It reads files with the reports of the servers, and needs no phone.

import {
    compareReleases,
    type ComparisonStatus,
    type MetricComparison,
    type ReleaseComparison,
} from '../../rum/compare.ts';
import type { CliContext } from '../context.ts';
import { JSON_SCHEMA_VERSION } from '../json.ts';
import { terminal } from '../output.ts';
import {
    amount,
    countsOf,
    minEventsOf,
    p75Text,
    printable,
    readReports,
    WORDS,
} from '../rum-reports.ts';

const USAGE =
    'Expected webview-lens rum compare <report.json…> --baseline 1.4 --candidate 1.5, with files that hold what `report()` or `windows()` of createRumAggregator returned';

const MARKS: Readonly<Record<ComparisonStatus, string>> = {
    worse: '✗',
    better: '✓',
    'no-difference': '✓',
    'insufficient-data': '–',
    'n/a': '–',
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
