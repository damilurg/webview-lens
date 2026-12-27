// Prometheus as a sink. It comes for the numbers itself, so nothing is sent: the sink counts in memory
// and answers `GET /metrics`. Each environment has counters and metric names of its own, so a query for
// real users cannot take in a lab by mistake, and a flood of one cannot take the room of another.

import {
    createRumAggregator,
    formatLabels,
    type RumAggregator,
    type RumAggregatorOptions,
    respondToScrape,
    toPrometheusText,
} from './aggregator.ts';
import type { RumEnvironment } from './envelope.ts';
import type { MetricEvent, MetricsSink, PipelineStats } from './sinks.ts';

export interface PrometheusSinkOptions extends Omit<
    RumAggregatorOptions,
    'windowMs' | 'maxWindows'
> {
    /** Start of the metric names. Default `webview_lens`. */
    prefix?: string;
    /** Default true here: without it numbers of several servers cannot be added up. */
    totals?: boolean;
    /** Default true here, about 130 series in Prometheus for each one: set `maxPaths` and `maxSeries`. */
    histogram?: boolean;
}

export interface PrometheusSink extends MetricsSink {
    /** Fetch API handler for `GET /metrics`. Only your Prometheus should reach it. */
    handler: (request: Request) => Promise<Response>;
    /** The same as text. */
    text: () => string;
}

/** Real users have the plain names: `webview_lens_vital_bucket`, a lab `webview_lens_lab_vital_bucket`. */
const namespaceOf = (prefix: string, environment: RumEnvironment): string =>
    environment === 'production' ? prefix : `${prefix}_${environment}`;

const recordTo = (aggregator: RumAggregator, event: MetricEvent): void => {
    switch (event.kind) {
        case 'vital':
            return aggregator.recordVital(event.data);
        case 'timing':
            return aggregator.recordTiming(event.data);
        case 'error':
            return aggregator.recordError({ fields: { ...event.data } });
        case 'dropped':
            return aggregator.recordDropped(event.data);
    }
};

/** How the sinks themselves are doing: whether numbers are missing, and why. */
const toStatsText = ({ skipped, sinks }: PipelineStats, prefix: string): string => {
    const lines = [
        `# HELP ${prefix}_sink_events_total Events by what became of them on the way to a storage`,
        `# TYPE ${prefix}_sink_events_total counter`,
        ...sinks.flatMap(({ sink, written, dropped }) =>
            Object.entries({ written, ...dropped }).map(
                ([outcome, count]) =>
                    `${prefix}_sink_events_total${formatLabels({ sink, outcome })} ${count}`,
            ),
        ),
        `# HELP ${prefix}_sink_waiting Events in the queue of a storage`,
        `# TYPE ${prefix}_sink_waiting gauge`,
        ...sinks.map(
            ({ sink, waiting }) => `${prefix}_sink_waiting${formatLabels({ sink })} ${waiting}`,
        ),
    ];
    const left = Object.entries(skipped);

    if (left.length > 0) {
        lines.push(
            `# HELP ${prefix}_events_skipped_total Events not stored because of their environment`,
            `# TYPE ${prefix}_events_skipped_total counter`,
            ...left.map(
                ([environment, count]) =>
                    `${prefix}_events_skipped_total${formatLabels({ environment })} ${count}`,
            ),
        );
    }

    return `${lines.join('\n')}\n`;
};

/**
 * Counts in the memory of this process for a Prometheus that scrapes it; Prometheus adds up several
 * servers. The options are those of `createRumAggregator`, with `totals` and `histogram` on.
 *
 * @example `const prometheus = createPrometheusSink({ maxPaths: 10, maxReleases: 2, maxSeries: 500 });`
 */
export const createPrometheusSink = ({
    prefix = 'webview_lens',
    totals = true,
    histogram = true,
    ...limits
}: PrometheusSinkOptions = {}): PrometheusSink => {
    const aggregators = new Map<RumEnvironment, RumAggregator>();
    let readStats: (() => PipelineStats) | undefined;

    const aggregatorOf = (environment: RumEnvironment): RumAggregator => {
        const existing = aggregators.get(environment);

        if (existing) return existing;

        const created = createRumAggregator({ ...limits, totals, histogram });

        aggregators.set(environment, created);

        return created;
    };

    const text = (): string =>
        [
            ...Array.from(aggregators, ([environment, aggregator]) =>
                toPrometheusText(aggregator.snapshot(), namespaceOf(prefix, environment)),
            ),
            ...(readStats ? [toStatsText(readStats(), prefix)] : []),
        ].join('');

    return {
        name: 'prometheus',
        // In memory: nothing to wait for.
        flushInterval: 0,
        attach: (read) => {
            readStats = read;
        },
        write: ({ events }) => {
            for (const event of events) recordTo(aggregatorOf(event.environment), event);
        },
        text,
        handler: async (request) => respondToScrape(request, text),
    };
};
