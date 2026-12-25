# Production RUM Integration Guide

`webview-lens/rum` and `webview-lens/rum/server` provide a lightweight, zero-dependency transport and validation layer for Web Vitals, custom timings (e.g. native bridge init), and global JS errors.

## Client Setup (Any Frontend Framework)

<!-- example: examples/rum/client.js -->

```js
import {
    captureGlobalErrors,
    createErrorReporter,
    createTimingReporter,
    createVitalsReporter,
    detectWebViewEnv,
} from 'webview-lens/rum';
import { onCLS, onFCP, onINP, onLCP, onTTFB } from 'web-vitals';

// Versioned events without personal data; `preview` and `development` send nothing.
const envelope = { environment: 'production', release: '1.4.0' };
const context = () => ({ env: detectWebViewEnv() });
const report = createVitalsReporter({
    endpoint: '/api/vitals',
    path: () => '/event/:id', // supports both :param and [param]
    sampleRate: 1, // lower it in production, e.g. 0.5
    context,
    envelope,
});
[onCLS, onINP, onLCP, onFCP, onTTFB].forEach((on) => on(report));

export const reportTiming = createTimingReporter({
    endpoint: '/api/timings',
    context,
    envelope,
});
captureGlobalErrors(createErrorReporter({ endpoint: '/api/client-log', context, envelope }));
```

<!-- /example -->

## Server Setup

### Next.js App Router / Hono / Bun / Deno (Fetch API)

```ts
import { createTimingsHandler, createVitalsHandler } from 'webview-lens/rum/server';

export const POST = createVitalsHandler({
    onMetric: ({ name, value, rating, path, context }) => {
        // Forward to Prometheus, ClickHouse, OpenTelemetry, or structured logs
        prometheusHistogram.observe({ name, rating, path, env: context?.env ?? 'unknown' }, value);
    },
});
```

### Express / NestJS / `node:http`

```ts
import express from 'express';
import {
    createClientLogHandler,
    createTimingsHandler,
    createVitalsHandler,
    toNodeHandler,
} from 'webview-lens/rum/server';

const app = express();

app.post('/api/vitals', toNodeHandler(createVitalsHandler({ onMetric: (m) => console.info(m) })));
app.post('/api/timings', toNodeHandler(createTimingsHandler({ onTiming: (t) => console.info(t) })));
app.post(
    '/api/client-log',
    toNodeHandler(createClientLogHandler({ onLog: (e) => console.error(e) })),
);
```

### Built-in Bounded Aggregator & Prometheus `/metrics` Endpoint

<!-- example: examples/rum/server.ts -->

```ts
import http from 'node:http';

import {
    createClientLogHandler,
    createMetricsHandler,
    createRumAggregator,
    createTimingsHandler,
    createVitalsHandler,
    toNodeHandler,
} from 'webview-lens/rum/server';

const rum = createRumAggregator({ maxSamplesPerSeries: 1000, maxSeries: 200 });

const routes: Record<string, ReturnType<typeof toNodeHandler>> = {
    '/api/vitals': toNodeHandler(createVitalsHandler({ onMetric: (m) => rum.recordVital(m) })),
    '/api/timings': toNodeHandler(createTimingsHandler({ onTiming: (t) => rum.recordTiming(t) })),
    '/api/client-log': toNodeHandler(createClientLogHandler({ onLog: (e) => rum.recordError(e) })),
    '/metrics': toNodeHandler(createMetricsHandler(rum)), // Prometheus 0.0.4
};

export const server = http.createServer((req, res) => {
    const route = routes[new URL(req.url ?? '/', 'http://localhost').pathname];

    if (route) return void route(req, res);
    res.writeHead(404).end();
});
```

<!-- /example -->

Exported series (default prefix `webview_lens`): `webview_lens_vital_samples_total` (counter), `webview_lens_vital_good_rate`, `webview_lens_vital_quantile` and `webview_lens_timing_quantile` (gauges with a `quantile` label), `webview_lens_client_errors_total` (counter). Events with an [envelope](#envelope-versioned-events-without-personal-data) add an `environment` label and `webview_lens_vital_unsupported_total` (counter).

## Envelope: versioned events without personal data

`envelope` is optional. Without it a reporter sends exactly what it always did. With it every event says where it comes from, and carries only the fields of its schema.

| Field         | Value                                                                                                                                                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`      | `webview-lens/1`. A server refuses a version it does not know with `400`                                                                                                                                                                                  |
| `eventId`     | 32 random hex digits, new for each event; nothing about the user or the page load                                                                                                                                                                         |
| `environment` | Required: `production`, `preview`, `development`, `lab` or `synthetic`. By default `preview` and `development` send nothing; `collect: ['production', 'preview']` changes that. An unknown value sends nothing                                            |
| `release`     | The version you give: letters, digits and `._+-`, up to 64; other characters become `_`                                                                                                                                                                   |
| `runtime`     | `android-webview`, `ios-wkwebview` or `browser`, found by the user agent. It is the `env` label when `context` has no `env`                                                                                                                               |
| `fidelity`    | `native` or `simulated`, only if you set it: a page cannot tell an emulated phone                                                                                                                                                                         |
| `unsupported` | In the first Web Vital of a page load: the metrics this browser cannot measure. They are counted in `webview_lens_vital_unsupported_total` and in `snapshot().unsupported`, and a `0` a source gives for them is not sent. No number is not a good number |

The aggregator keeps the numbers of each `environment` apart, and `/metrics` gets an `environment` label for them.

### What is cut

In the page before sending, and again on the server, because anyone can post to the endpoint:

- **Path:** the query and hash; parts that look like values (numbers, keys, e-mails, encoded names) become `:id`. Your own template (`path: () => '/event/:id'`) stays as it is.
- **Errors:** only `source`, `message`, `stack`, `file`, `line` and `column` are sent. Other fields, a bridge's answer for one, are dropped: put tags into `context`.
- **Texts:** queries, credentials, tokens, values under names such as `password` or `pin`, e-mails, numbers of nine digits or more, UUIDs, and objects and lists, printed or as JSON. Words of the message, scripts, lines and columns stay.
- **Context:** tags whose name says who the user is (`userId`, `email`, `phone`, `firstName`) or names a secret are dropped, values are cleaned like texts.
- **Timings:** a name with a long number, an e-mail or a token in it is dropped as a whole.
- **`referer` and `user-agent`** in the log entry, on the server.

It cannot recognise a person's name or an address in plain words (`Bridge: Anna Smith, 12 Main St`), or a user's name in a path (`/u/anna`). Do not put a bridge's answer into an error's text, and give a route template.

### Old clients and servers

- A client without an envelope and a newer server: as before. `scrubLegacy: true` on `createVitalsHandler`, `createTimingsHandler` and `createClientLogHandler` cleans such bodies the same way; it is off by default, because it changes what you store.
- A client with an envelope and an older server: accepted, the vitals and timings without the new fields. Such a server does not know `environment`, so **update the server first** if you send `lab` or `synthetic`.
- An envelope adds about 150 bytes to an event. With ten long `context` tags the body may pass the default `maxBytes` of 2 KiB: raise it on the handler.

Covered by tests, with bodies recorded from version 0.4.2; not checked on a phone.

## Note on iOS WKWebView Metrics

Safari/WKWebView supports `TTFB`, `FCP`, Navigation/Resource Timing, custom timings (`createTimingReporter`), and global error capture (`captureGlobalErrors`), while `CLS` is never emitted (WebKit has no layout-shift entries) and `LCP` and `INP` need a recent iOS (LCP and Event Timing are exposed on iOS 26.6; older versions report neither). Always segment dashboards by `context.env` (`android-webview` vs `ios-wkwebview`).
