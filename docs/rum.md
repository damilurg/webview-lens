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

Exported series (default prefix `webview_lens`): `webview_lens_vital_samples_total` (counter), `webview_lens_vital_good_rate`, `webview_lens_vital_quantile` and `webview_lens_timing_quantile` (gauges with a `quantile` label), `webview_lens_client_errors_total` (counter), and the [counters that add up over servers](#with-prometheus). Events with an [envelope](#envelope-versioned-events-without-personal-data) add an `environment` label and `webview_lens_vital_unsupported_total` (counter). For several servers, releases and sums see [below](#several-servers-releases-and-windows-of-time).

## Envelope: versioned events without personal data

`envelope` is optional, because only you know your `environment` and `release`. Without it a reporter sends exactly what it always did. With it every event says where it comes from, and carries only the fields of its schema.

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

With an envelope in the page before sending, and always on the server, because anyone can post to the endpoint:

- **Path:** the query and hash; parts that look like values (numbers, keys, e-mails, encoded names) become `:id`. Your own template (`path: () => '/event/:id'`) stays as it is.
- **Errors:** only `source`, `message`, `stack`, `file`, `line` and `column` are sent. Other fields, a bridge's answer for one, are dropped: put tags into `context`.
- **Texts:** queries, credentials, tokens, values under names such as `password` or `pin`, e-mails, numbers of nine digits or more, UUIDs, and objects and lists, printed or as JSON. Words of the message, scripts, lines and columns stay.
- **Context:** tags whose name says who the user is (`userId`, `email`, `phone`, `firstName`) or names a secret are dropped, values are cleaned like texts.
- **Timings:** a name with a long number, an e-mail or a token in it is dropped as a whole.
- **`referer` and `user-agent`** in the log entry, on the server.

It cannot recognise a person's name or an address in plain words (`Bridge: Anna Smith, 12 Main St`), or a user's name in a path (`/u/anna`). Do not put a bridge's answer into an error's text, and give a route template.

### Old clients and servers

- A client without an envelope and a newer server: accepted, and cleaned on the server the same way. `scrubLegacy: false` on `createVitalsHandler`, `createTimingsHandler` and `createClientLogHandler` stores such bodies as they are, which 0.4.2 did; see [Moving from 0.4.2](#moving-from-042).
- A client with an envelope and an older server: accepted, the vitals and timings without the new fields. Such a server does not know `environment`, so **update the server first** if you send `lab` or `synthetic`.
- An envelope adds about 150 bytes to an event. With ten long `context` tags the body may pass the default `maxBytes` of 2 KiB: raise it on the handler.

Covered by tests, with bodies recorded from version 0.4.2; not checked on a phone.

## Delivery: a queue, batches and one sampling decision

Without it each event leaves on its own, once: what is reported while the network is gone is lost, and nobody knows how much. `createDelivery` is an optional queue between the reporters and the network. Create it once and give it to all of them:

```js
import { createDelivery, createErrorReporter, createVitalsReporter } from 'webview-lens/rum';

const { transport } = createDelivery({ sampleRate: 0.1 }); // one page load in ten reports

const report = createVitalsReporter({ transport, envelope });
const reportError = createErrorReporter({ transport, envelope });
```

And on the server, **first**, `batch: true` on the handlers:

```ts
const rum = createRumAggregator();
const batches = { batch: true, onDropped: (lost) => rum.recordDropped(lost) };

export const vitals = createVitalsHandler({ ...batches, onMetric: (m) => rum.recordVital(m) });
export const clientLog = createClientLogHandler({ ...batches, onLog: (e) => rum.recordError(e) });
```

### What it does

- **Sampling:** decided once for a page load and for everything that uses this delivery, errors too, so a page reports all or nothing. Leave the reporters' own `sampleRate` at 1. To get all errors from a sample of metrics, give the error reporter no `transport` or a delivery of its own.
- **Batches:** an event waits for others for 5 s, then they go in one request for each endpoint, one request at a time.
- **A server or a network that is down:** the same batch again after 5 s, 10 s, 20 s and so on, up to 5 minutes, half of each pause random. After eight attempts the batch is given up; attempts while the browser says it is offline do not count. `online` starts at once. When the server asks for a time (`Retry-After` in seconds, an hour at most), the pause comes on top of it, and `online` does not cut it short.
- **A full queue:** the oldest event gives way to the new one.
- **The page is hidden or closed:** what waits goes to `sendBeacon` at once, and so does what is reported after that (CLS and INP are). Offline it stays in the queue instead, for a page that comes back.
- **Nothing is stored** in the browser: with the page its queue is gone, and the next page load decides about sampling anew. [`rememberSampling`](#one-decision-for-a-whole-visit) changes the second, if you ask for it.
- **The app does not notice:** no error of the queue reaches it.

| Option             | Default | Meaning                                                                           |
| ------------------ | ------- | --------------------------------------------------------------------------------- |
| `sampleRate`       | 1       | Share of page loads that report                                                   |
| `rememberSampling` | `false` | Decides once for a session of the tab or WebView, with a mark in `sessionStorage` |
| `maxQueue`         | 100     | Events that may wait for one endpoint                                             |
| `maxBatch`         | 20      | Events in one batch                                                               |
| `maxBatchBytes`    | 16 KiB  | Size of one batch, at most 60 KiB; a bigger event is dropped                      |
| `flushInterval`    | 5000    | How long an event waits for others, ms                                            |

`flush()` gives everything to the browser now: call it when a native app is about to close the WebView, which may close it without any event in the page. `stop()` does the same and ends the queue. `isSampled` says whether this page load reports.

### One decision for a whole visit

By default each page load decides about sampling anew, so with a share of 0.1 a visit of five pages mostly reports one of them or none. If you look at whole visits, let the first page decide for all:

```js
const { transport } = createDelivery({ sampleRate: 0.1, rememberSampling: true });
```

It is off by default, because it **stores something on the user's device**: one mark in `sessionStorage`, `webview-lens-sampled-0.1` with `1` or `0`. There is no id in it and nothing about the user, but if your app asks for consent before it stores anything, turn it on after that. The mark is gone with the tab or the WebView. With a share of 0 or 1 there is nothing to decide, and nothing is stored.

- Another `sampleRate` decides anew, so a delivery of its own for errors keeps its own share.
- A WebView without DOM storage, or one that forbids it, decides for each page load.
- The share of page loads stays the one you gave, but whole visits are in it or not, so with few of them the numbers move more.

Covered by tests with a stand-in for the page; not checked in a real browser or on a phone.

### Delivered or not

`stats()` counts events and does not call them delivered when nobody knows:

- `delivered`: the server answered 2xx.
- `unconfirmed`: given to `sendBeacon`. The browser took them; whether they arrived it never says.
- `waiting`: in the queue or on the way.
- `dropped`: `overflow` (the queue was full), `oversize` (bigger than a batch), `refused` (the server said no), `undelivered` (no answer after the last attempt).

What was dropped is told to the server with the next batch: `onDropped` gets the counts, `recordDropped` puts them into `snapshot().dropped` and `webview_lens_events_dropped_total{reason,env,environment}`. Beacons that were lost and pages that never came back are not in it: nobody is left to count them.

### On the server

- `batch: true` takes up to 50 events and 64 KiB in one request; `batch: { maxEvents, maxBytes }` changes that. Each event is checked as a single one, with the same `maxBytes`. A broken one goes to `onReject`, the others are taken, and the answer is `204`.
- An event that arrives twice, because an answer was lost, runs the callback once. The handler remembers the last 10 000 events in its own memory. With several instances, or serverless, make `eventId` unique in your storage: that needs an [envelope](#envelope-versioned-events-without-personal-data).
- A callback that throws gives `500`, and the page sends the batch again; events the callback has already taken are not repeated.
- A server without `batch`, version 0.4.2 too, refuses the first batch with `400` or `413`. The page then sends the events one by one, once each, as without a queue. Until the first answer a closing page sends them one by one as well.
- On another origin the page can read the answer only with [`allowOrigin`](ssr.md) on the handler. Without it every request looks like a failed one.
- Limits on who may post and how often: [Ingestion](#ingestion-what-the-server-turns-away).

About 1.9 KB gzipped, only for a page that uses it. Covered by tests with a stand-in for the page, and by hand with the code of 0.4.2; not checked in a real browser or on a phone.

## Ingestion: what the server turns away

The endpoints are public: anyone can post to them. The handlers always check the method (`405`), the size (`413`) and every field (`400`). Vitals are rated by their value, not by what the body says. The options below are for the rest. The limits are off by default, and each works on its own, on `createVitalsHandler`, `createTimingsHandler` and `createClientLogHandler`:

```ts
import { createRateLimiter, createVitalsHandler } from 'webview-lens/rum/server';

const guard = {
    onlyFrom: ['https://shop.example.com'],
    // The header your proxy sets. One limiter for all handlers is one limit.
    rateLimit: createRateLimiter({ max: 600, key: (request) => request.headers.get('x-real-ip') }),
    timeout: 5000,
    onRefused: (reason) => refusals.inc({ reason }),
};

export const POST = createVitalsHandler({
    ...guard,
    onMetric: (metric) => store(metric, { signal: AbortSignal.timeout(4000) }),
});
```

| Option              | Answer                   | `onRefused`    | What it does                                                                                                              |
| ------------------- | ------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `onlyFrom`          | `403`                    | `origin`       | Takes events only from pages of these origins: one, a list, a predicate, or `*` for any that names itself                 |
| `rateLimit`         | `429` with `Retry-After` | `rate-limit`   | Limits requests of one sender                                                                                             |
| `authorize`         | `403`                    | `unauthorized` | Your own check of the request: anything but `true` is a no                                                                |
| `timeout`           | `503`                    | `timeout`      | Milliseconds one request may wait for your callbacks in all, a whole batch, `authorize` and `rateLimit` included          |
| `recalculateRating` |                          |                | Vitals only, on by default: the rating comes from the value and the web.dev thresholds. `false` keeps the one in the body |

The first three are asked in this order, before the body is read. A request that is turned away reaches no `onMetric`, `onTiming`, `onLog` or `onDropped`, and its events are not remembered as received. After a `503` the callback may already be at work; [see below](#a-slow-storage). `onReject` still gets the broken bodies.

### Whose pages

`onlyFrom` is not CORS. [`allowOrigin`](ssr.md#ssg-rum-without-your-own-server) says which other site may **read the answer**; a browser sends a beacon without asking, so it keeps nobody from posting. `onlyFrom` says whose events are **stored**. List your own origin too: the handler does not know it behind a proxy. A page on another origin needs both.

A request without `Origin` is refused. Pages opened from `file://` send the word `null`: add `'null'` to the list if your app has such pages, and know that a sandboxed frame on any site sends it too.

It stops other sites, not scripts: `curl` writes any `Origin` it likes.

### How often

`createRateLimiter({ max, windowMs, key, maxKeys })`: a sender may make `max` requests at once, and what was used comes back evenly over `windowMs` (a minute by default). Broken bodies count, a batch counts as one request.

- **Who is a sender** is up to `key`. Without it everyone shares one limit. Behind a proxy take the header that the proxy itself sets; a client can write `X-Forwarded-For` as it likes. Without a proxy, `toNodeHandler(handler, { addressHeader: 'x-client-address' })` puts the address of the connection under that name and replaces what the client sent.
- **Start high.** Phones of one mobile operator often share an address, which is why there is no limit by default. Look at `onRefused` before you lower the number.
- **It lives in the memory of one process** and remembers 10 000 senders. With several instances, or serverless, give your own function over a shared storage: `rateLimit: async (request) => secondsToWait`, 0 lets the request through.

`createDelivery` waits as long as `Retry-After` asks (an hour at most) and then a pause of its own, and sends the same batch again. Reporters without the queue send an event once, so with `429` it is lost.

### Whether to let in

`authorize: (request) => boolean | Promise<boolean>` looks at a session cookie or anything else in the request, but must not read the body. `sendBeacon` cannot set headers, so a token in `Authorization` never comes with it; cookies of the same origin do. An error in it is an error of the handler, `500` from `toNodeHandler`, and nothing is stored.

### A slow storage

Without `timeout` a request waits as long as the callback does. With it the page gets `503`, but the callback **is not stopped**: JavaScript cannot do that. Give the storage a shorter limit of its own, as in the example.

- With `batch: true` a page with a queue sends the batch again. Events already stored are not repeated, and one still on its way is waited for, not started a second time.
- The queue of the page waits 15 s for an answer, so keep `timeout` below that.

### Not covered

These options do not make numbers true: whoever may post can post plausible values. Nothing here limits how many different paths a stranger can send; the aggregator keeps to `maxSeries`, and [`maxPaths`](#several-servers-releases-and-windows-of-time) keeps such paths from taking the room of real ones. For real floods use the limits of your proxy or CDN: they answer before Node.js does.

Covered by tests: 8000 random and broken bodies, and 3000 requests over 50 connections to a local HTTP server. Not checked under production load, in a real browser or on a phone.

## Several servers, releases and windows of time

`webview_lens_vital_quantile` is the p75 of one process, over the last `maxSamplesPerSeries` values of a series. With several servers it cannot be put together: **the average of their p75 is not the p75 of all users**. What can be added up is counts, sums and histograms. Counts and sums are there by default, the rest is asked for:

```ts
const rum = createRumAggregator({
    histogram: true,
    maxPaths: 10,
    maxReleases: 2,
    maxSeries: 500, // 11 paths * 3 releases * 5 metrics * 3 containers
    windowMs: 3_600_000, // an hour
});
```

| Option        | Default  | What it does                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `totals`      | `true`   | `sum` of the values and the number of `good` ones for each series, and `overflow`: events that found no room under `maxSeries`                                                                                                                                                                                                                                                                                             |
| `histogram`   | `false`  | Counts values by [buckets](#the-p75-of-all-users) as well, for a p75 over several servers. Gives `sum` too                                                                                                                                                                                                                                                                                                                 |
| `maxPaths`    | no limit | Paths that keep their names. Events of any further path are counted under `path="other"`, so numbers for all pages stay whole                                                                                                                                                                                                                                                                                              |
| `maxReleases` | 0        | Tells releases apart, with a `release` label, for this many of them: those with the most events lately. The others are counted under `release="other"`, so totals stay whole. A new release takes the place of the quietest one once it has twice as many events, usually within ten minutes, and the numbers of that one are removed. Needs `release` in the [envelope](#envelope-versioned-events-without-personal-data) |
| `windowMs`    | none     | Also counts by windows of this length, for `windows()`                                                                                                                                                                                                                                                                                                                                                                     |
| `maxWindows`  | 24       | How many of the last windows are kept, the open one included                                                                                                                                                                                                                                                                                                                                                               |

### With Prometheus

By default there are counters: `webview_lens_vital_sum` and `_count`, `webview_lens_vital_good_total`, `webview_lens_timing_sum` and `_count`, `webview_lens_series_overflow_total{family}`. Prometheus adds them up over servers and cuts time itself, so `windowMs` is not needed for it. The share of good LCP over the last hour, for each release:

```text
  sum by (release) (rate(webview_lens_vital_good_total{name="LCP",environment="production"}[1h]))
/ sum by (release) (rate(webview_lens_vital_samples_total{name="LCP",environment="production"}[1h]))
```

**Give `maxSeries` enough room:** (`maxPaths` + 1) × (`maxReleases` + 1) × 5 metrics × the containers you have. The default of 200 is full with five pages, three containers and three releases, and then the events of further ones are left out of every number. If `webview_lens_series_overflow_total` grows, that is happening.

With `histogram: true` there is `webview_lens_vital_bucket` and `webview_lens_timing_bucket`, and the p75 of LCP over all servers, for each release, is

```text
histogram_quantile(0.75, sum by (le, release) (
  rate(webview_lens_vital_bucket{name="LCP",environment="production"}[1h])
))
```

Never `avg(webview_lens_vital_quantile)`. **Mind the size:** each series becomes 130 in Prometheus (98 for CLS). 200 of them are about 26 000 lines and 2 MB in each answer of `/metrics`, so set `maxPaths` to the pages you look at.

### Without Prometheus

Each server gives a report, plain JSON, and `mergeReports` adds them up:

```ts
import { mergeReports } from 'webview-lens/rum/server';

// On each server, on an address that only yours can reach:
export const GET = () => Response.json({ total: rum.report(), windows: rum.windows() });

// Where they are collected:
const all = mergeReports(answers.map(({ total }) => total));
const lcp = all.vitals.filter(
    ({ name, release, environment }) =>
        name === 'LCP' && release === '1.5.0' && environment === 'production',
);
```

- Series with the same labels become one: `count`, `sum`, `good`, `buckets`. `good / count` is then the exact share of good ones over all servers, `sum / count` the mean. Give all servers the same options, or the labels do not match.
- The order does not matter, and a merged report can be merged again. The same report given twice counts twice.
- `report()` counts from the first event after the start of the process, or after `reset()`. A restart begins again from nothing.
- `windows()` starts windows at multiples of `windowMs` since 1970, so the hours of all servers are the same hours. Pick the ones you need by `from` and `to`, then merge: `mergeReports(windows.filter(({ to }) => to <= Date.now()))` leaves out the one still open. To keep history, store each window once, when it is over.
- An event belongs to the window in which the server **received** it. The queue of a page may bring it minutes later.
- Each window has its own `maxSeries` and `maxPaths`, so what a flood of made-up paths filled is free again in the next one.

### The p75 of all users

With `histogram: true` on every server, `estimateQuantile` finds it from the reports, for any set of series of one metric: all pages of a release, one page, one container.

```ts
const p75 = estimateQuantile(lcp, 0.75);
// { value: 2330.05, low: 2233.36, high: 2435.5, count: 18250 }, undefined without values
```

- **How exact:** the p75 is between `low` and `high`, and `value` is at most **4.4%** away from it. That holds from 1 ms to 65.5 s, and from 0.001 to 4 for CLS. Below, `value` is 0 and `high` the end of the scale; above, `high` is `Infinity`.
- **In Prometheus** `histogram_quantile` draws a straight line inside a bucket, so the same buckets give **9.1%** at worst.
- Close to a web.dev threshold trust `good / count` more: it is exact, and the p75 is good when at least 75% are good.
- The buckets grow by 2^(1/8), as in `scale` 3 of OpenTelemetry's exponential histograms.
- A server without `histogram` makes `estimateQuantile` throw: the p75 of a part of the users would look like that of all.
- `production`, `lab` and `synthetic` are series of one metric too: filter by `environment` first.

### Is the new release slower? `rum compare`

`webview-lens rum compare` answers from the same reports, for a person or a CI job. The servers need `histogram: true` and `maxReleases`, the reporters `release` in the [envelope](#envelope-versioned-events-without-personal-data). Save the report of each server to a file, one report or a list from `windows()`:

```bash
curl -s https://metrics-1.internal/rum | jq .total > server-1.json
curl -s https://metrics-2.internal/rum | jq .total > server-2.json
npx webview-lens rum compare server-1.json server-2.json --baseline 1.4.0 --candidate 1.5.0
```

```text
android-webview, all pages
  ✗ LCP: worse, p75 2137 ms → 2541 ms, good 82.0% → 73.1%, 18000 → 5400 events
  – INP: insufficient data, 6000 → 120 events, 500 of each needed
  ✓ TTFB: no clear difference, p75 449 ms → 449 ms (at most 75 ms more), good 96.2% → 96.3%, 18000 → 5400 events
android-webview, by page
  ✗ /event/:id LCP: worse, p75 2137 ms → 3295 ms, good 81.9% → 56.6%, 6000 → 1800 events
  others: 5 no clear difference, 3 insufficient data
```

- **Worse** means that both hold: chance does not explain it (three standard deviations), and it is big enough. Either the p75 moved by more than a bucket of the histogram, at least 9% and 10 ms (0.01 for CLS), or the share of good ones fell by two points.
- **No clear difference** is not "the same": the line says how much higher the p75 may still be.
- **Insufficient data:** one of the two has fewer than 500 events there; `--min-events` changes that. It is never a pass.
- **Containers are never added together**, because Android and iOS measure differently. What the envelope and the tag `env` do not tell, such as the version of the system, is not compared.
- **Exit code** 1 when something is worse, and when nothing could be compared at all: too few events, or no histogram. 0 otherwise, so read the counts in the last line. `--json` lists every comparison.
- Only `production` counts. A release that is not in the reports is an error that names those that are.

How small a change it finds depends on the events. In a simulation with 2000 of each, a p75 30% longer was found every time, 20% longer in about nine of ten, 10% longer in one of four or less; two equal releases with 500 of each were called different in 2 of 6000.

It compares the visits, not the code: people who update late, another country or an ad campaign change the numbers too, and "all pages" also when more people open a slow page. Take reports of the same days for both releases. It does not compare errors, because a report does not know how many pages were opened. Numbers that are only in Prometheus are not read: compare them on the dashboard.

Covered by tests and a simulation, not checked on numbers of real users. The names of the command, its flags and the fields of `--json` may change before 1.0.

### The slower page on your phone: `reproduce`

`webview-lens reproduce` opens a page that got slower in the app on your phone, and says how close the phone comes to real users. It takes the files of `rum compare`:

```bash
npx webview-lens reproduce server-1.json server-2.json --baseline 1.4.0 --candidate 1.5.0 --page /event/42 --throttle slow-4g
```

```text
Real users, release 1.5.0 against 1.4.0, android-webview:
  /event/:id LCP: worse, p75 1797 ms → 4273 ms
…
https://stand.example.com, 3 runs, cache normal, network slow-4g (simulated), processor as it is
  LCP (worse) 3000 ms, similar to the p75: as fast or faster were 100% of the visits of 1.4.0, 15–27% of 1.5.0
  INP: insufficient data
Result: about as slow as at the p75 of real users, so the change can be looked for here
```

- **`--page`** is an address that exists: the reports have only `/event/:id`. Without it the pages that got slower are listed, and none is opened: anyone can post a path to your servers.
- **The phone** is the one the reports ask for: Android for `android-webview`, an iPhone for `ios-wkwebview`, `--platform` when both got slower. A page that got slower only in browsers or under an `env` of your own is refused.
- **How close it is** comes from the visits. The reports know no model, no version of the system and no network, so the command names no "phone like that of your users". It says which share of the visits of each release took as long as here or less; a range, because a histogram knows the bucket and not the value.
- **`similar`**: as slow as the p75 of one of the two releases or between them. **`easier`**: faster, so what the slowest quarter meets may not be seen; make it harder with `--throttle` and `--cpu` (Android only). **`harder`**: slower than both, as with a development server.
- **There is no profile for a weak phone.** `--cpu` slows down the phone at hand, and what that comes to depends on it: [Lighthouse](https://github.com/GoogleChrome/lighthouse/blob/main/docs/throttling.md) gives 5 (3 to 10) from a high-end phone to a low-end one, 2 (1 to 5) from a mid-tier one. Memory, storage and graphics stay those of your phone.
- **Exit code** 0 when a metric that got worse is `similar`, 1 when none is or nothing was measured. `--json` has the numbers, and what was simulated in `conditions`; the address you gave is not in it.

One phone does not prove a change. It opens the build that the app has now, and webview-lens does not know which release that is: run it with the other release too, with the same flags, and compare. CLS and INP of real users cover the whole visit, here the first seconds (`--interact 20` for INP). Timings of your own are not measured: a [budget for a mark](recipes.md#in-ci-a-budget-for-a-mark-of-your-page) is for those.

Covered by tests with synthetic visits and stand-ins for adb and the page; not run on a phone, and not checked on numbers of real users. The names of the command, its flags and the fields of `--json` may change before 1.0.

### What the numbers cannot say

- A p75 of a few dozen events jumps by itself. Look at `count` before you compare releases, or let [`rum compare`](#is-the-new-release-slower-rum-compare) do it.
- `good` is by the web.dev thresholds, from the value. With `recalculateRating: false` on `createVitalsHandler` it is what the page said.
- One absurd value from a stranger spoils a sum and the mean, but moves the share of good ones and the p75 by one event.

Covered by tests: events spread at random over three aggregators give the same numbers as one that got them all, and every quantile is within the error above, with the rule of `histogram_quantile` written out in the test. Checked by hand with Prometheus 3.17.0 and two servers on one computer; not on separate machines or under production load.

## Sinks: Prometheus, Grafana and storages of your own

`createMetricsPipeline` stands between the handlers and the places where numbers are kept, the sinks. Each sink has a queue of its own in memory, so a storage that is slow or down keeps neither the pages nor the other sinks waiting. Prometheus is a sink that comes with the package. No database and no Kafka is needed, and `createRumAggregator` with `/metrics` works without a pipeline as before.

<!-- example: examples/rum/self-hosted/server.ts -->

```ts
import http from 'node:http';

import {
    createClientLogHandler,
    createMetricsPipeline,
    createPrometheusSink,
    createTimingsHandler,
    createVitalsHandler,
    toNodeHandler,
} from 'webview-lens/rum/server';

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
```

<!-- /example -->

[examples/rum/self-hosted](../examples/rum/self-hosted/README.md) runs this server with Prometheus and a Grafana dashboard. [The dashboard](../examples/rum/self-hosted/grafana/dashboards/webview-lens-rum.json) can also be imported into a Grafana you already have.

### Whose numbers are kept

- Only `production`, `lab` and `synthetic` by default. Events of `preview` and `development` are left out even when a page sends them; `collect: ['production', 'preview']` changes that.
- An event without an [envelope](#envelope-versioned-events-without-personal-data) does not say where it was measured, so it is left out too. `defaultEnvironment: 'production'` takes such events as real users.
- What was left out is counted: `stats().skipped`, `webview_lens_events_skipped_total{environment}`. If nothing arrives, look there first.
- In Prometheus each environment has metric names and `maxSeries` of its own: `webview_lens_vital_bucket` for real users, `webview_lens_lab_vital_bucket`, `webview_lens_synthetic_vital_bucket`. A query that forgets the environment cannot mix them.

### Prometheus

`createPrometheusSink` takes `prefix` and the [options of the aggregator](#several-servers-releases-and-windows-of-time) without the windows; `histogram` is on. Set `maxPaths` and [`maxSeries`](#with-prometheus): each series is about 130 in Prometheus. The numbers of the example, 500 series, are up to 65 000 in Prometheus for each server. `handler` answers `GET /metrics`, `text()` gives the same as text.

- **Keep `/metrics` to yourself.** Your pages and traffic are in it. The example has it on a port of its own.
- **It needs a process that stays.** Where each request may get a new one (serverless, edge), the counters begin from nothing every time: use a sink that is pushed to.
- Several servers: let Prometheus scrape each one by itself, not through a balancer.

### A storage of your own

A sink is an object with a name and `write`:

```ts
import type { MetricsSink } from 'webview-lens/rum/server';

const storage: MetricsSink = {
    name: 'storage',
    write: async ({ id, events }, { signal }) => {
        const answer = await fetch('https://metrics.internal/insert', {
            method: 'POST',
            headers: { 'x-batch-id': id },
            body: JSON.stringify(events),
            signal,
        });

        if (!answer.ok) throw new Error(`the storage answered ${answer.status}`);
    },
};
```

- An event has `kind` (`vital`, `timing`, `error` or `dropped`), `environment`, `receivedAt` and `data`, what the handler checked. An error has only its place: the text and the stack are for your log. All sinks get the same objects, so do not change them.
- **Throw, and the same batch comes again** with the same `id`, after 5 s, 10 s, 20 s and so on, half of each pause random. After eight attempts it is given up. An answer can be lost, so a storage may get a batch twice: let it tell by the `id`.
- Return `{ refused: 3 }` for events the storage will never take. They are counted and do not come again.
- Give `signal` to `fetch`. There is one write at a time for each sink, and one that does not stop holds up its queue.

| Option          | Default | Meaning                                                        |
| --------------- | ------- | -------------------------------------------------------------- |
| `maxQueue`      | 10 000  | Events that may wait for one sink; the oldest gives way        |
| `maxBatch`      | 500     | Events in one batch                                            |
| `flushInterval` | 5000    | How long an event waits for others, ms. A sink may set its own |
| `timeout`       | 10 000  | How long one write may take, ms                                |
| `maxAttempts`   | 8       | Attempts before a batch is given up                            |
| `onError`       | none    | `({ sink, error, events, willRetry })` for your log            |

### What was lost

`stats()` counts for each sink `waiting`, `written` and `dropped`: `overflow` (the queue was full), `undelivered` (the last attempt failed, or the server stopped), `refused` (the storage said no). The Prometheus sink shows the counts of all sinks as `webview_lens_sink_events_total{sink,outcome}` and `webview_lens_sink_waiting{sink}`.

- **The queue is in memory.** What waits when a process crashes is gone. Call `stop()` when it is asked to end: it writes what waits, for `timeout` at most.
- **Pages get `204` before the storage has the event**, so a page does not send it again when the storage is down. If an event must not be lost, write it in `onMetric` yourself and wait for the write.
- Where a process sleeps between requests, give `flush()` to `waitUntil`.

Covered by tests: pages, two servers, a storage and the scrape over local HTTP, with the storage down, silent and losing its answers; 20 000 events while a storage is silent; the text of `/metrics` against the rules of the format; the module with nothing but the globals of the web; and that every metric and label of the dashboard is in `/metrics`. Checked by hand with Prometheus 3.17.0 and Grafana 13.4.1: 20 000 known values over two servers gave the counts exactly and every p75 within 0.5%, and all panels of the dashboard drew what was sent. Not checked: a real edge runtime, production load.

## Moving from 0.4.2

Pages need no change: what the reporters of 0.4.2 send is taken as before. On the server three things are now on by default. Each has a switch, and with all three set as below the server stores and shows what 0.4.2 did:

```ts
const rum = createRumAggregator({ totals: false });

const vitals = createVitalsHandler({ scrubLegacy: false, recalculateRating: false, onMetric });
const timings = createTimingsHandler({ scrubLegacy: false, onTiming });
const clientLog = createClientLogHandler({ scrubLegacy: false, onLog });
```

**Personal data is cut** from every event, also from pages without an [envelope](#envelope-versioned-events-without-personal-data) (`scrubLegacy`). [What is cut](#what-is-cut) has the rules. Look at these before you update:

- **The error log** keeps `message`, `source`, `stack`, `file`, `line`, `column`, `path` and `context`. Other fields of your own are gone: put the short ones into `context`. A message is cut at 1000 characters and a stack at 4000, also with a higher `maxValueLength`.
- **Paths:** `/event/12345` becomes `/event/:id`, in your callback and in the `path` label of `/metrics`. If your pages report real paths and not a template, a dashboard gets new series and the old ones end.
- **Tags** such as `userId`, `email` or `phone` are left out of `context`. If you need to tell users apart, that is a decision to make with `scrubLegacy: false`, not a default.
- **A timing** with a long number, an e-mail or a token in its name is answered `400` and goes to `onReject`.

**The rating comes from the value** (`recalculateRating`). Pages with `web-vitals` or the reporters rate by the same thresholds, so for them nothing changes; a rating that does not fit its value is replaced.

**`/metrics` and `snapshot()` have more in them** (`totals`), and what was there stays as it was: three more lines for each Web Vital of a page, two for each timing, and five of `webview_lens_series_overflow_total`, which are there from the start. A test of your own that compares a whole `snapshot()` or an empty `/metrics` will notice.

`parseVital` and `parseTiming` have the same defaults and switches as the handlers.

Off as before, because only you can choose them: the [limits](#ingestion-what-the-server-turns-away) on who may post and how often, histograms, and `environment` and `release` of the envelope.

Covered by tests with bodies, answers and `/metrics` recorded from 0.4.2; not tried on a server with real users.

## Note on iOS WKWebView Metrics

Safari/WKWebView supports `TTFB`, `FCP`, Navigation/Resource Timing, custom timings (`createTimingReporter`), and global error capture (`captureGlobalErrors`), while `CLS` is never emitted (WebKit has no layout-shift entries) and `LCP` and `INP` need a recent iOS (LCP and Event Timing are exposed on iOS 26.6; older versions report neither). Always segment dashboards by `context.env` (`android-webview` vs `ios-wkwebview`).
