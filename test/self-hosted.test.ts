// examples/rum/self-hosted: the collector, and that the dashboard asks for what the collector really
// exposes. Neither Prometheus nor Grafana runs here.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { metrics, metricsServer, server } from '../examples/rum/self-hosted/server.ts';
import { createPageLoad } from '../examples/rum/self-hosted/traffic.ts';
import { METRIC_NAMES, THRESHOLDS } from '../src/shared/thresholds.ts';
import { type Family, parsePrometheusText, sumOf } from './helpers/prometheus-text.ts';

const DIR = path.resolve(import.meta.dirname, '../examples/rum/self-hosted');
const read = (file: string): string => fs.readFileSync(path.join(DIR, file), 'utf8');

interface Panel {
    id: number;
    type: string;
    title: string;
    gridPos: { x: number; y: number; w: number; h: number };
    targets?: { expr: string; refId: string }[];
    fieldConfig?: {
        defaults: { unit?: string; thresholds?: { steps: { value: number | null }[] } };
    };
}

interface Variable {
    name: string;
    type: string;
    query: string | { query: string };
    options?: { value: string }[];
}

const dashboard: { panels: Panel[]; templating: { list: Variable[] } } = JSON.parse(
    read('grafana/dashboards/webview-lens-rum.json'),
);
const queries = dashboard.panels.flatMap(({ title, targets = [] }) =>
    targets.map(({ expr }) => ({ title, expr })),
);
const optionsOf = (name: string): string[] =>
    dashboard.templating.list
        .find((variable) => variable.name === name)
        ?.options?.map(({ value }) => value) ?? [];

/** A query as Grafana sends it, for one choice of the lists. */
const fill = (expr: string, namespace: string, metric = 'LCP'): string =>
    expr
        .replaceAll('${namespace}', namespace)
        .replaceAll('$metric', metric)
        .replaceAll(/"\$(?:env|release|path)"/g, '".*"')
        .replaceAll('$__range', '1d')
        .replaceAll('$window', '1h')
        .replaceAll('$min_events', '100');

describe('examples/rum/self-hosted', () => {
    let pages = '';
    let scraped = '';
    let families: Family[] = [];
    const listen = async (target: http.Server) => {
        await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));

        return `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
    };
    const post = async (endpoint: string, body: unknown) =>
        (await fetch(pages + endpoint, { method: 'POST', body: JSON.stringify(body) })).status;

    before(async () => {
        pages = await listen(server);
        scraped = await listen(metricsServer);

        const loads = Array.from({ length: 150 }, createPageLoad);
        const statuses = new Set<number>();

        // Page by page: Windows refuses connections when hundreds of new ones come at the same moment.
        for (const load of loads) {
            const answers = load.map(({ endpoint, body }) => post(endpoint, body));

            for (const status of await Promise.all(answers)) statuses.add(status);
        }
        assert.deepEqual(statuses, new Set([204]));

        const [first] = loads.flat();
        const error = { ...first?.body, message: 'made up' };
        const lost = [
            { schema: 'webview-lens/batch-1', batchId: 'c'.repeat(32), dropped: { overflow: 1 } },
            { ...first?.body, eventId: 'd'.repeat(32) },
        ];

        assert.equal(await post('/api/client-log', { ...error, eventId: 'e'.repeat(32) }), 204);
        assert.equal(await post('/api/vitals', lost), 204);
        // Not collected: it shows up only as skipped.
        assert.equal(
            await post('/api/vitals', { name: 'LCP', value: 1, rating: 'good', path: '/' }),
            204,
        );
        families = parsePrometheusText(await (await fetch(scraped)).text());
    });
    after(async () => {
        server.close();
        metricsServer.close();
        await metrics.stop();
    });

    it('made-up traffic is counted as synthetic, never as real users', () => {
        assert.equal(sumOf(families, 'webview_lens_synthetic_vital_count', { name: 'LCP' }), 151);
        assert.equal(sumOf(families, 'webview_lens_vital_count'), 0);
    });

    it('the metrics are not on the port of the pages', async () => {
        assert.equal((await fetch(`${pages}/metrics`)).status, 404);
    });

    it('every metric and label of the dashboard is one the collector exposes', () => {
        const labelsOf = new Map<string, Set<string>>();

        for (const { name, labels } of families.flatMap(({ samples }) => samples)) {
            const known = labelsOf.get(name) ?? new Set<string>();

            labelsOf.set(name, new Set([...known, ...Object.keys(labels)]));
        }

        const variables = dashboard.templating.list.flatMap(({ name, type, query }) =>
            type === 'query' && typeof query === 'object'
                ? [{ title: `the list ${name}`, expr: query.query }]
                : [],
        );

        assert.ok(queries.length >= 15 && variables.length === 3);
        for (const { title, expr } of [...queries, ...variables]) {
            const filled = fill(expr, 'webview_lens_synthetic');
            const names = [...filled.matchAll(/\bwebview_lens_\w+/g)].map(([name]) => name);

            assert.doesNotMatch(filled, /\$/, `${title}: a variable that is not known`);
            assert.ok(names.length > 0, title);
            for (const name of names) assert.ok(labelsOf.has(name), `${title}: no metric ${name}`);

            const grouped = [...filled.matchAll(/\b(?:by|on) \(([^)]*)\)/g)].flatMap(([, list]) =>
                (list ?? '').split(/,\s*/),
            );
            const matched = [...filled.matchAll(/(\w+)(?:=~?|!=)"/g)].map(([, label]) => label);
            const listed = [...filled.matchAll(/label_values\(\w+, (\w+)\)/g)].map(
                ([, label]) => label,
            );

            for (const label of [...grouped, ...matched, ...listed].filter(Boolean)) {
                // `le`, `name` and the like belong to at least one metric of the query.
                assert.ok(
                    names.some((name) => labelsOf.get(name)?.has(label ?? '')),
                    `${title}: no label ${label}`,
                );
            }
        }
    });

    it('a p75 is found from buckets, never as an average of the p75 of servers', () => {
        for (const { title, expr } of queries) {
            assert.doesNotMatch(expr, /_quantile\{|_good_rate|\bavg\b/, title);
            if (/p75/.test(title)) assert.match(expr, /histogram_quantile\(0\.75, sum by \(le/);
        }
    });

    it('the lists offer what exists: environments with names of their own, metrics in milliseconds', () => {
        assert.deepEqual(optionsOf('namespace'), [
            'webview_lens',
            'webview_lens_lab',
            'webview_lens_synthetic',
        ]);
        assert.deepEqual(
            [...optionsOf('metric')].sort(),
            METRIC_NAMES.filter((name) => name !== 'CLS').sort(),
        );
    });

    it('green and red are the thresholds of web.dev, and CLS has no unit', () => {
        for (const name of METRIC_NAMES) {
            const panel = dashboard.panels.find(({ title }) => title === `${name}, p75`);
            const { unit, thresholds } = panel?.fieldConfig?.defaults ?? {};

            assert.deepEqual(
                thresholds?.steps.map(({ value }) => value),
                [null, ...THRESHOLDS[name]],
                name,
            );
            // `ms` alone would be rounded to whole seconds: 2510 and 3490 would both be 3 s.
            assert.equal(unit, name === 'CLS' ? 'none' : 'suffix: ms');
        }
    });

    it('the example has room for all it tells apart', () => {
        const [, paths, releases, series] =
            /maxPaths: (\d+), maxReleases: (\d+), maxSeries: (\d+)/.exec(read('server.ts')) ?? [];
        const needed = (Number(paths) + 1) * (Number(releases) + 1) * METRIC_NAMES.length * 3;

        assert.ok(needed <= Number(series), `${needed} series, room for ${series}`);
    });

    it('panels have ids of their own and do not lie on each other', () => {
        const { panels } = dashboard;

        assert.equal(new Set(panels.map(({ id }) => id)).size, panels.length);
        for (const [index, { title, gridPos: a }] of panels.entries()) {
            assert.ok(a.x + a.w <= 24, title);
            for (const { title: other, gridPos: b } of panels.slice(index + 1)) {
                const isApart =
                    a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;

                assert.ok(isApart, `${title} and ${other}`);
            }
        }
    });

    it('the files name each other right, and every port is open to this computer only', () => {
        const compose = read('compose.yaml');
        const ports = [...compose.matchAll(/^ +- (\S*\d+:\d+)$/gm)].map(([, port]) => port);

        assert.equal(ports.length, 3);
        for (const port of ports) assert.match(port ?? '', /^127\.0\.0\.1:/);
        assert.match(read('prometheus.yml'), /targets: \['rum:9464'\]/);
        assert.match(read('server.ts'), /METRICS_PORT \?\? 9464/);
        assert.match(
            read('grafana/provisioning/datasources/prometheus.yml'),
            /url: http:\/\/prometheus:9090/,
        );

        const folder = /path: (\S+)/.exec(
            read('grafana/provisioning/dashboards/webview-lens.yml'),
        )?.[1];

        assert.ok(folder && compose.includes(`./grafana/dashboards:${folder}:ro`));
        for (const [, file] of compose.matchAll(/examples\/rum\/self-hosted\/(\w+\.ts)/g)) {
            assert.ok(fs.existsSync(path.join(DIR, file ?? '')), file);
        }
        for (const [, mounted] of compose.matchAll(/- (\.\/[\w/.]+):\//g)) {
            assert.ok(fs.existsSync(path.join(DIR, mounted ?? '')), mounted);
        }
    });
});
