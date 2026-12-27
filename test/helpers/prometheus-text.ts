// A strict reader of the Prometheus text format 0.0.4, by the rules of
// https://prometheus.io/docs/instrumenting/exposition_formats/: it throws where Prometheus would refuse a
// scrape or read it wrong. It is not Prometheus.

export interface Sample {
    name: string;
    labels: Record<string, string>;
    value: number;
}

export type MetricType = 'counter' | 'gauge' | 'histogram' | 'summary';

export interface Family {
    name: string;
    type: MetricType;
    samples: Sample[];
}

const SAMPLE = /^([a-zA-Z_:][\w:]*)(?:\{(.*)\})? (\S+)$/;
const LABEL = /([a-zA-Z_]\w*)="((?:\\[\\"n]|[^\\"\n])*)"(?:,|$)/y;
const TYPES: readonly string[] = ['counter', 'gauge', 'histogram', 'summary'];

const parseLabels = (text: string): Record<string, string> => {
    const labels: Record<string, string> = {};

    LABEL.lastIndex = 0;
    while (LABEL.lastIndex < text.length) {
        const at = LABEL.lastIndex;
        const match = LABEL.exec(text);

        if (!match) throw new Error(`broken labels at ${at}: ${text}`);

        const [, name = '', value = ''] = match;

        if (name in labels) throw new Error(`label ${name} twice: ${text}`);
        labels[name] = value.replace(/\\(.)/g, (_, char: string) => (char === 'n' ? '\n' : char));
    }

    return labels;
};

const parseValue = (text: string): number => {
    const value = Number(text.replace(/^([+-])Inf$/, '$1Infinity'));

    if (Number.isNaN(value) && text !== 'NaN') throw new Error(`not a number: ${text}`);

    return value;
};

/** The names of samples a family may have. */
const suffixesOf = (type: MetricType): readonly string[] =>
    ({
        counter: [''],
        gauge: [''],
        histogram: ['_bucket', '_sum', '_count'],
        summary: ['', '_sum', '_count'],
    })[type];

const keyOf = (labels: Record<string, string>): string =>
    JSON.stringify(Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Buckets grow, never fall, and end with all values. */
const checkHistogram = ({ name, samples }: Family): void => {
    const series = new Map<string, { bounds: number[]; counts: number[]; count?: number }>();

    for (const { name: sample, labels, value } of samples) {
        const { le, ...rest } = labels;
        const key = keyOf(rest);
        const known = series.get(key) ?? { bounds: [], counts: [] };

        series.set(key, known);
        if (sample === `${name}_count`) known.count = value;
        if (sample !== `${name}_bucket`) continue;
        if (le === undefined) throw new Error(`${name}: a bucket without le`);
        known.bounds.push(parseValue(le));
        known.counts.push(value);
    }
    for (const [key, { bounds, counts, count }] of series) {
        const isGrowing = (list: number[], isBelow: (a: number, b: number) => boolean) =>
            list.every((item, i) => i === 0 || isBelow(list[i - 1] ?? 0, item));

        if (!isGrowing(bounds, (a, b) => a < b)) throw new Error(`${name}: bounds of ${key}`);
        if (!isGrowing(counts, (a, b) => a <= b)) throw new Error(`${name}: counts of ${key}`);
        if (bounds.at(-1) !== Infinity) throw new Error(`${name}: no +Inf in ${key}`);
        if (counts.at(-1) !== count) throw new Error(`${name}: +Inf is not _count in ${key}`);
    }
};

/** The families of a scrape, or an error that names the line. */
export const parsePrometheusText = (text: string): Family[] => {
    if (text === '') return [];
    if (!text.endsWith('\n')) throw new Error('the last line must end with a line feed');
    if (text.includes('\r')) throw new Error('a carriage return');

    const families = new Map<string, Family>();
    const helped = new Set<string>();
    const seen = new Set<string>();
    let current: Family | undefined;

    for (const line of text.slice(0, -1).split('\n')) {
        if (line === '') continue;

        const help = /^# HELP (\S+) /.exec(line)?.[1];

        if (help) {
            if (helped.has(help)) throw new Error(`HELP twice: ${help}`);
            helped.add(help);
            continue;
        }

        const [, typed, type] = /^# TYPE (\S+) (\S+)$/.exec(line) ?? [];

        if (typed && type) {
            if (families.has(typed)) throw new Error(`TYPE twice: ${typed}`);
            if (!TYPES.includes(type)) throw new Error(`unknown type: ${line}`);
            current = { name: typed, type: type as MetricType, samples: [] };
            families.set(typed, current);
            continue;
        }

        const [, name = '', labelText = '', valueText = ''] = SAMPLE.exec(line) ?? [];

        if (!name) throw new Error(`cannot be read: ${line}`);
        if (!current || !suffixesOf(current.type).some((end) => name === current?.name + end)) {
            throw new Error(`outside of its family: ${line}`);
        }

        const labels = parseLabels(labelText);
        const key = name + keyOf(labels);

        if (seen.has(key)) throw new Error(`the same series twice: ${line}`);
        seen.add(key);
        current.samples.push({ name, labels, value: parseValue(valueText) });
    }

    const all = [...families.values()];

    all.filter(({ type }) => type === 'histogram').forEach(checkHistogram);

    return all;
};

/** The sum of the samples of a name with these labels. */
export const sumOf = (
    families: readonly Family[],
    name: string,
    labels: Record<string, string> = {},
): number =>
    families
        .flatMap(({ samples }) => samples)
        .filter(
            (sample) =>
                sample.name === name &&
                Object.entries(labels).every(([label, value]) => sample.labels[label] === value),
        )
        .reduce((sum, { value }) => sum + value, 0);
