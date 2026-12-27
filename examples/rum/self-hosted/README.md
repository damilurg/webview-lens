# RUM on your own computer or server: Prometheus and Grafana

**English** | [Русский](README.ru.md)

A small server takes Web Vitals, timings and errors of your pages, Prometheus keeps the numbers and
Grafana shows them. Nothing leaves your computers, and there is no database to look after.

| File                                                                | What it is                                                                                                                      |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [`server.ts`](server.ts)                                            | The collector, about 50 lines, explained in the [guide](../../../docs/rum.md#sinks-prometheus-grafana-and-storages-of-your-own) |
| [`compose.yaml`](compose.yaml), [`prometheus.yml`](prometheus.yml)  | The three of them together, open to this computer only                                                                          |
| [`webview-lens-rum.json`](grafana/dashboards/webview-lens-rum.json) | The dashboard, also for a Grafana you already have                                                                              |
| [`traffic.ts`](traffic.ts)                                          | Made-up page loads, to see the dashboard before real ones come                                                                  |

## Look at it

You need Docker with Compose, and this repository:

```bash
git clone https://github.com/damilurg/webview-lens.git
cd webview-lens/examples/rum/self-hosted
GRAFANA_PASSWORD=choose-one docker compose --profile demo up
```

Open http://localhost:3001, sign in as `admin` with that password, and open **Dashboards → WebView Lens: real
users**. Choose **Synthetic** in **Numbers of**: made-up page loads are never shown as real users. Release 1.5.0 is
made slower than 1.4.0 on purpose. The first p75 appears after about two minutes, once there are 100 values.

Without `--profile demo` there is no made-up traffic. `docker compose --profile demo down` stops everything and
keeps the numbers; `down --volumes` deletes them.

## Your own pages

Give the reporters the address of the collector and an [envelope](../../../docs/rum.md#envelope-versioned-events-without-personal-data):

```js
const report = createVitalsReporter({
    endpoint: 'https://rum.example.com/api/vitals',
    envelope: { environment: 'production', release: '1.5.0' },
});
```

- On another origin than the pages the handlers need `onlyFrom`, and `allowOrigin` for the queue of the page
  ([guide](../../../docs/rum.md#ingestion-what-the-server-turns-away)).
- Put your own proxy with HTTPS in front of port 3000. Leave 9464 (metrics), 9090 and 3001 closed to the internet.
- `server.ts` imports from `src/` here. In your project it is `webview-lens/rum/server`.

## A Grafana you already have

**Dashboards → New → Import**, then the JSON file. It asks for nothing: choose your Prometheus in the list at the
top. With another `prefix` than `webview_lens`, replace that word in the file.

## Reading it

- **Too few events** in place of a number: fewer than **At least events** came in that time. A p75 of a few
  dozen jumps by itself.
- The first event of each new series is not counted by `rate` and `increase` of Prometheus: it sees a counter that
  was not there before. With little traffic the counts are a bit lower than the real ones.
- **Left out** above zero: the counters had no room for some pages, containers or releases, and their events are in
  no number. Raise `maxSeries` in `server.ts` ([how much](../../../docs/rum.md#with-prometheus)).
- A release under `other` has too few events to be shown by its name ([rule](../../../docs/rum.md#several-servers-releases-and-windows-of-time)).
- Look at **What is missing from these numbers** before you trust a sudden change.

## What was checked

With Prometheus 3.17.0 and Grafana 13.4.1 on Linux, by the commands above and with a second server: 20 000 known
values gave the counts exactly and every p75 within 0.5%, and all panels drew what was sent. The rest by tests. Not
checked: weeks of numbers, separate machines, production load, Docker Desktop on macOS and Windows.
