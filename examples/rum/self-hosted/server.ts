import http from 'node:http';

import {
    createClientLogHandler,
    createMetricsPipeline,
    createPrometheusSink,
    createTimingsHandler,
    createVitalsHandler,
    toNodeHandler,
} from '../../../src/rum/server.ts';
// #region demo-only
import { isMainModule } from '../assets.ts';
// #endregion

// Room for 10 pages, 2 releases and an `other` of each, 5 metrics, 3 containers: 11 * 3 * 5 * 3 = 495.
const prometheus = createPrometheusSink({ maxPaths: 10, maxReleases: 2, maxSeries: 500 });

export const metrics = createMetricsPipeline({
    sinks: [prometheus],
    onError: ({ sink, error }) => console.error(`metrics: ${sink} failed`, error),
});

// `batch` takes the queue of the pages (`createDelivery`) too.
const batches = { batch: true, onDropped: metrics.recordDropped };

const routes: Record<string, ReturnType<typeof toNodeHandler>> = {
    '/api/vitals': toNodeHandler(
        createVitalsHandler({ ...batches, onMetric: metrics.recordVital }),
    ),
    '/api/timings': toNodeHandler(
        createTimingsHandler({ ...batches, onTiming: metrics.recordTiming }),
    ),
    // Write `entry` to your log here as well: the sinks count errors and get no text.
    '/api/client-log': toNodeHandler(
        createClientLogHandler({ ...batches, onLog: metrics.recordError }),
    ),
};

/** For the pages. */
export const server = http.createServer((req, res) => {
    const route = routes[new URL(req.url ?? '/', 'http://localhost').pathname];

    if (route) return void route(req, res);
    res.writeHead(404).end();
});

const scrape = toNodeHandler(prometheus.handler);

/** For Prometheus, on a port of its own that the internet does not reach. */
export const metricsServer = http.createServer((req, res) => void scrape(req, res));
// #region demo-only

if (isMainModule(import.meta.url)) {
    const host = process.env.HOST ?? '127.0.0.1';
    const port = Number(process.env.PORT ?? 3000);
    const metricsPort = Number(process.env.METRICS_PORT ?? 9464);

    server.listen(port, host, () => console.log(`pages: http://${host}:${port}/api/vitals`));
    metricsServer.listen(metricsPort, host, () =>
        console.log(`Prometheus: http://${host}:${metricsPort}/metrics`),
    );
    process.once('SIGTERM', () => {
        server.close();
        metricsServer.close();
        void metrics.stop().then(() => process.exit(0));
    });
}
// #endregion
