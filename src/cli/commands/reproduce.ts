// `reproduce`: a page that got slower for real users, opened on the phone at hand. It says how close that phone
// comes to them: which share of the visits of both releases was as fast. Starts from the files of `rum compare`.

import type { DeviceDriver } from '../../node/drivers/types.ts';
import { fromGitBashPath } from '../../node/paths.ts';
import { resolveDriver } from '../../node/drivers/registry.ts';
import type { LabResult } from '../../node/vitals-lab.ts';
import {
    type ComparedReport,
    compareReleases,
    type MetricComparison,
    visitsOf,
} from '../../rum/compare.ts';
import {
    type Conditions,
    conditionsOf,
    CONTAINERS,
    findPage,
    isDynamic,
    isSlowerVital,
    type PageComparison,
    platformsOf,
    shareAsFast,
    type ShareAsFast,
    slowerPages,
} from '../../rum/reproduce.ts';
import { isMetricName } from '../../shared/thresholds.ts';
import type { CliContext } from '../context.ts';
import { JSON_SCHEMA_VERSION } from '../json.ts';
import { terminal } from '../output.ts';
import { measureOnPhone } from '../phone-lab.ts';
import { providerOf } from '../providers.ts';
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
    'Expected webview-lens reproduce <report.json…> --baseline 1.4 --candidate 1.5 --page /event/42, with the files of `rum compare`';

interface Releases {
    baseline: string;
    candidate: string;
}

const changeText = ({ metric, status, baseline, candidate }: MetricComparison): string =>
    baseline.p75 && candidate.p75
        ? `${metric}: ${WORDS[status]}, p75 ${p75Text(metric, baseline.p75.value)} → ${p75Text(metric, candidate.p75.value)}`
        : `${metric}: ${WORDS[status]}`;

const pageLine = (page: PageComparison): string =>
    printable(`  ${page.env} ${page.path} ${changeText(page)}`);

/** `/event/…`: what it looks like, and no address that can be opened as it is. */
const exampleOf = (path: string): string =>
    printable(path)
        .split('/')
        .map((part) => (isDynamic(part) ? '…' : part))
        .join('/');

/** The page as the reports have it. Throws, with what can be done, when it is not one that got slower. */
const slowerPageOf = (
    comparisons: readonly MetricComparison[],
    address: string | undefined,
    { ctx, candidate }: { ctx: CliContext; candidate: string },
): { path: string; comparisons: PageComparison[] } => {
    const slower = slowerPages(comparisons);
    const [worst] = slower;

    if (!worst) {
        throw new Error(
            `Nothing to reproduce: no Web Vital of a single page is surely worse in ${candidate} (${countsOf(comparisons.filter(({ path }) => path !== null))})`,
        );
    }

    const listThem = () => {
        ctx.progress(`Slower for real users in ${candidate}:`);
        slower.forEach((page) => ctx.progress(pageLine(page)));
    };

    // Anyone can post a path to the servers: a person says what is opened on the phone.
    if (address === undefined) {
        listThem();
        throw new Error(`Name one that exists: --page ${exampleOf(worst.path)}`);
    }

    const page = findPage(comparisons, address);

    if (!page) {
        listThem();
        throw new Error(`No page of the reports is like "${address}"`);
    }
    if (!page.comparisons.some(isSlowerVital)) {
        listThem();
        throw new Error(
            `"${printable(page.path)}" is not surely slower in ${candidate}: ${countsOf(page.comparisons)}`,
        );
    }

    return page;
};

/** The phone whose container has the slower page, and the numbers of that container. */
const phoneFor = async (
    { path, comparisons }: { path: string; comparisons: readonly PageComparison[] },
    { cfg }: Pick<CliContext, 'cfg'>,
): Promise<{ driver: DeviceDriver; metrics: PageComparison[] }> => {
    const slower = comparisons.filter(isSlowerVital);
    const platforms = platformsOf(slower);
    const [first, ...others] = platforms;
    const containers = [...new Set(slower.map(({ env }) => printable(env)))].join(', ');

    if (!first) {
        throw new Error(
            `"${printable(path)}" is slower in ${containers}, not in a WebView of a phone: ${CONTAINERS.android} or ${CONTAINERS.ios}`,
        );
    }

    const wanted = cfg.platform ?? 'auto';
    // The reports say which phone it takes, unless both do.
    const driver = await resolveDriver(wanted === 'auto' && others.length === 0 ? first : wanted);
    const env = CONTAINERS[driver.platform];

    if (!platforms.includes(driver.platform)) {
        throw new Error(`"${printable(path)}" is slower in ${containers}, not in ${env}`);
    }

    return { driver, metrics: comparisons.filter((page) => page.env === env) };
};

const NO_HISTOGRAM =
    'The reports have no p75 to compare a phone with: set `histogram: true` on every server';

/** What a run would end with anyway, said before somebody waits for a phone. */
const refuseHopeless = (
    slower: readonly MetricComparison[],
    { cfg, values }: Pick<CliContext, 'cfg' | 'values'>,
    driver: DeviceDriver,
): void => {
    const { networkThrottle, cpuThrottle } = providerOf(driver).capabilities;
    const isSlowed =
        (values.throttle !== undefined && cfg.throttle !== 'none' && !networkThrottle) ||
        (values.cpu !== undefined && !cpuThrottle);

    if (isSlowed) {
        throw new Error(
            'An iPhone cannot be slowed down from here: leave --throttle and --cpu out, and take an older one or a slower network',
        );
    }
    if (!slower.some(({ baseline, candidate }) => baseline.p75 && candidate.p75)) {
        throw new Error(NO_HISTOGRAM);
    }
    if (Number(values.interact) === 0 && slower.every(({ metric }) => metric === 'INP')) {
        throw new Error('INP needs taps: add --interact 20 and tap around on the phone');
    }
};

/** How the page was opened. `native`: as it is on this phone. */
const conditionsHere = ({ cfg }: Pick<CliContext, 'cfg'>, driver: DeviceDriver, lab: LabResult) => {
    const { networkThrottle, cpuThrottle } = providerOf(driver).capabilities;
    const throttle = networkThrottle ? (cfg.throttle ?? 'none') : 'none';
    const slowdown = cpuThrottle ? (cfg.cpu ?? 1) : 1;

    return {
        runs: lab.options.runs,
        cache: lab.options.cold ? 'disabled' : 'normal',
        interact: lab.options.interact,
        network: {
            value: throttle === 'none' ? null : throttle,
            fidelity: throttle === 'none' ? 'native' : 'simulated',
        },
        processor: { slowdown, fidelity: slowdown === 1 ? 'native' : 'simulated' },
    };
};

interface MeasuredMetric extends Omit<PageComparison, 'env' | 'path' | 'possibleIncrease'> {
    /** The median of the runs. null: this phone did not measure it. */
    measured: number | null;
    /** null: not measured, or not enough visits to say. */
    conditions: Conditions | null;
    /** The share of the real visits that took as long or less. */
    asFast: { baseline: ShareAsFast | null; candidate: ShareAsFast | null } | null;
}

const placeAmongVisits = (
    page: PageComparison,
    lab: LabResult,
    { reports, releases }: { reports: readonly ComparedReport[]; releases: Releases },
): MeasuredMetric => {
    const { metric, status, baseline, candidate, env, path } = page;
    const measured = isMetricName(metric) ? (lab.rows[0]?.[metric] ?? null) : null;
    const conditions = measured === null ? null : conditionsOf(page, measured);
    const shareOf = (release: string, value: number) =>
        shareAsFast(visitsOf(reports, { metric, env, path, release }), value);

    return {
        metric,
        status,
        baseline,
        candidate,
        measured,
        conditions,
        asFast:
            measured === null || conditions === null
                ? null
                : {
                      baseline: shareOf(releases.baseline, measured),
                      candidate: shareOf(releases.candidate, measured),
                  },
    };
};

const percents = ({ low, high }: ShareAsFast): string => {
    const [from, to] = [Math.floor(low * 100), Math.ceil(high * 100)];

    return from === to ? `${from}%` : `${from}–${to}%`;
};

const THAN_P75: Readonly<Record<Conditions, string>> = {
    easier: 'easier than the p75',
    similar: 'similar to the p75',
    harder: 'harder than the p75',
};

const metricLine = (
    { metric, status, measured, conditions, asFast }: MeasuredMetric,
    { baseline, candidate }: Releases,
): string => {
    const name = status === 'worse' ? `${metric} (worse)` : metric;

    if (status === 'insufficient-data') return `  ${name}: insufficient data`;
    if (measured === null) return `  ${name}: n/a, not measured on this phone`;
    if (!conditions || !asFast?.baseline || !asFast.candidate) {
        return `  ${name} ${amount(metric, measured)}: no p75 to compare with`;
    }

    return `  ${name} ${amount(metric, measured)}, ${THAN_P75[conditions]}: as fast or faster were ${percents(asFast.baseline)} of the visits of ${baseline}, ${percents(asFast.candidate)} of ${candidate}`;
};

const adviceOf = (
    slower: readonly MeasuredMetric[],
    { platform }: Pick<DeviceDriver, 'platform'>,
): string => {
    const has = (wanted: Conditions) => slower.some(({ conditions }) => conditions === wanted);

    if (has('similar')) {
        return 'Result: about as slow as at the p75 of real users, so the change can be looked for here';
    }
    if (has('easier')) {
        return `Result: easier than at the p75 of real users, so the change may not be seen here. ${
            platform === 'android'
                ? 'Make it harder: --throttle slow-4g or --cpu 2'
                : 'Take an older iPhone or a slower network'
        }`;
    }
    if (has('harder')) {
        return 'Result: harder than at the p75 of real users. Without --throttle and --cpu a development server alone can do that: open a production build';
    }

    return 'Result: nothing that got worse was measured on this phone';
};

const conditionsText = ({
    runs,
    cache,
    network,
    processor,
}: ReturnType<typeof conditionsHere>): string =>
    [
        `${runs} ${runs === 1 ? 'run' : 'runs'}`,
        `cache ${cache}`,
        `network ${network.value === null ? 'as it is' : `${network.value} (simulated)`}`,
        `processor ${processor.slowdown === 1 ? 'as it is' : `${processor.slowdown} times slower (simulated)`}`,
    ].join(', ');

export const reproduce = async (ctx: CliContext): Promise<void> => {
    const { args: files, values, progress } = ctx;
    const { baseline, candidate } = values;
    const address = values.page === undefined ? undefined : fromGitBashPath(values.page);

    if (files.length === 0 || !baseline || !candidate) throw new Error(USAGE);
    if (address !== undefined && !address.startsWith('/')) {
        throw new Error(
            'Expected --page with a path such as /event/42. The origin is the page the app has open',
        );
    }

    const releases = { baseline, candidate };
    const minEvents = minEventsOf(values['min-events']);
    const reports = files.flatMap(readReports);
    const { comparisons } = compareReleases(reports, { ...releases, minEvents });
    const page = slowerPageOf(comparisons, address, { ctx, candidate });
    const { driver, metrics } = await phoneFor(page, ctx);
    const slower = metrics.filter(isSlowerVital);

    refuseHopeless(slower, ctx, driver);
    progress(
        `Real users, release ${candidate} against ${baseline}, ${CONTAINERS[driver.platform]}:`,
    );
    slower.forEach((one) => progress(printable(`  ${one.path} ${changeText(one)}`)));

    const lab = await measureOnPhone(ctx, { driver, paths: [address ?? page.path] });
    const conditions = conditionsHere(ctx, driver, lab);
    const measured = metrics
        .filter(({ metric }) => isMetricName(metric))
        .map((one) => placeAmongVisits(one, lab, { reports, releases }));
    const worse = measured.filter(({ status }) => status === 'worse');
    const ok = worse.some((one) => one.conditions === 'similar');

    if (!ok) process.exitCode = 1;
    if (values.json) {
        return terminal.json({
            schemaVersion: JSON_SCHEMA_VERSION,
            command: 'reproduce',
            ok,
            ...releases,
            minEvents,
            page: page.path,
            env: CONTAINERS[driver.platform],
            device: lab.device,
            origin: lab.origin,
            conditions,
            metrics: measured,
        });
    }
    [
        '',
        `This phone: ${lab.device}`,
        `${lab.origin}, ${conditionsText(conditions)}`,
        ...measured.map((one) => metricLine(one, releases)),
        adviceOf(worse, driver),
        'It is one phone, with the build that is at this address: webview-lens does not know which release that is. To see the change itself, run it again with the other release and the same flags',
    ].forEach((line) => terminal.line(line));
};
