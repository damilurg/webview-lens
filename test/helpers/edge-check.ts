// Runs `webview-lens/rum/server` where only the globals of the web exist, as in an edge runtime: no
// `process`, no `Buffer`, and an import of a Node module fails. Started by test/rum-edge.test.ts with
// `--experimental-vm-modules`; prints what a scrape of Prometheus answers. It is not a real edge runtime.

import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const ENTRY = new URL('../../src/rum/server.ts', import.meta.url).href;

/** What the workers of the usual providers have; anything else is a ReferenceError. */
const globals = {
    AbortController,
    AbortSignal,
    clearTimeout,
    crypto,
    fetch,
    Headers,
    ReadableStream,
    Request,
    Response,
    setTimeout,
    TextDecoder,
    TextEncoder,
    URL,
    URLSearchParams,
};

const context = vm.createContext({ ...globals });
const modules = new Map<string, vm.SourceTextModule>();

const load = (url: string): vm.SourceTextModule => {
    const known = modules.get(url);

    if (known) return known;

    const source = stripTypeScriptTypes(fs.readFileSync(fileURLToPath(url), 'utf8'));
    const created = new vm.SourceTextModule(source, { context, identifier: url });

    modules.set(url, created);

    return created;
};

const link = (specifier: string, { identifier }: vm.Module): vm.Module => {
    if (!specifier.startsWith('.')) throw new Error(`not in an edge runtime: ${specifier}`);

    return load(new URL(specifier, identifier).href);
};

const probe = `
import { createMetricsPipeline, createPrometheusSink, createVitalsHandler } from '${ENTRY}';

const stored = [];
const prometheus = createPrometheusSink();
const metrics = createMetricsPipeline({
    sinks: [prometheus, { name: 'other', write: async ({ events }) => void stored.push(...events) }],
});
const handler = createVitalsHandler({ batch: true, timeout: 1000, onMetric: metrics.recordVital });
const event = {
    schema: 'webview-lens/1', eventId: 'a'.repeat(32), environment: 'production', runtime: 'browser',
    name: 'LCP', value: 1200, rating: 'good', path: '/',
};
const answer = await handler(
    new Request('https://edge.test/api/vitals', { method: 'POST', body: JSON.stringify(event) }),
);

await metrics.stop();
export const result = {
    status: answer.status,
    stored: stored.length,
    metrics: await (await prometheus.handler(new Request('https://edge.test/metrics'))).text(),
};
`;

const main = async () => {
    const module = new vm.SourceTextModule(probe, {
        context,
        identifier: pathToFileURL('/probe.ts').href,
    });

    // An absolute address in the probe, relative ones in the sources.
    await module.link((specifier, from) =>
        specifier === ENTRY ? load(ENTRY) : link(specifier, from),
    );
    await module.evaluate();
    console.log(JSON.stringify(Reflect.get(module.namespace, 'result')));
};

await main();
