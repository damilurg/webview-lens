# Architecture

How webview-lens is built and the rules new code follows. Short version: **a functional core with an
imperative shell**. Protocols, parsing and formatting are pure functions; side effects live in factory
functions that return a handle; dependencies come in as parameters. No classes, no reactive framework,
no runtime dependencies.

## Module map

```
src/
  cli.ts                 entry: parse argv → CliContext → one command
  cli/                   context.ts (flags + config, validated once), runtime.ts (cleanup, loops),
                         ask.ts (a hidden answer), approve.ts + ios-proxy.ts (is this your phone?),
                         providers.ts (what each provider is made of), app-overrides.ts (how each one shows the
                         local page under `dev`), commands/ (dev, devtools, vitals, devices,
                         pair, keyboard, emulate, audit, rum, reproduce, bridge, mcp, doctor/cert/init);
                         lab-page.ts (which page emulate and audit open), audit-lab.ts (that page without a
                         window), audit-report.ts (JSON, JUnit XML and files for CI), audit-screen.ts,
                         audit-budget.ts, lab-setup.ts (the flags for a page in a certain state); phone-lab.ts (a page
                         measured on a phone, for vitals and reproduce), rum-reports.ts (files with reports)
  application/           what a person wants done, whatever phone it is; no platform, no printing
    develop.ts           `dev`: the local server, the override of a provider (injected), page after page; tells its
                         caller by events, and releases all of it together
  core/                  no platform, no CLI: what the rest is run by
    session.ts           the states of a session with a page, as a table; createSession runs the steps
    device.ts            what is said about a phone: which one, how it is reached, its capabilities;
                         UnsupportedError for what a provider cannot do
    device-profile.ts    iPhones for a browser on this computer: versioned numbers, and a report that says
                         what is simulated; `emulate` uses it
    keyboard-audit.ts    what a keyboard covers, told from numbers, and whether they are simulated or real
    picture.ts           what differs between two pictures, told from pixels; check-report.ts writes JUnit XML
    scope.ts             who closes what: sockets, timers, processes and ports, released together
  node/                  the Node library (`webview-lens`)
    adb.ts device.ts     Android: adb, socket discovery, port forwards, waiting for a page
    adb-async.ts         adb without blocking: timeout, cancel by AbortSignal; the commands use this one
    adb-pair.ts          pair android: mDNS search, pairing by code (stdin only), connection
    adb-identity.ts      which phone it is, whatever adb calls it now
    adb-cable.ts         without --transport wifi: stays with the phone the first page was on
    adb-wifi.ts          dev --transport wifi: which phone, whether it still answers, connecting again
    device-list.ts       devices: Android and iPhone in one list
    cdp.ts               CDP client + TransportAdapter + page picking; protocol.ts decodes frames
    override.ts          `dev` on Android: CDP Fetch interception; bridge-shim.ts is the page side
    credentials.ts       which local server gets the stand's cookies and tokens, on both platforms
    devtools-link.ts     fixed DevTools address (Android); devtools-frontend.ts serves the UI
    vitals-lab.ts        lab Web Vitals; telemetry.ts page logs; logger.ts the library's own log
    mcp.ts redact.ts     MCP protocol for coding agents; secrets cut from what reaches them
    keyboard-audit.ts    `audit keyboard`: opens a simulated keyboard at each field, or waits for a real one;
                         keyboard-audit-page.ts is the page side
    screen-audit.ts      `audit screen`: waits until the page is like the kept picture or has stopped changing;
                         lab-picture.ts covers what was typed, png.ts reads and writes PNG
    budget-audit.ts      `audit --budget`: first visits measured with the collector of vitals-lab.ts
    mark-budgets.ts      budgets for the page's own marks (`mark:<name>=<ms>`), for `vitals` and `audit --budget`
    lab-setup.ts         before an audit looks: fills in fields, takes the network away, presses a button
    dom-snapshot.ts      read_dom: the page side lists nodes, this side cuts secrets and prints
    run-js.ts            run_js: wraps the agent's code so that the page answers with JSON
    screenshot.ts        screenshot: the picture by platform; covers what the user typed meanwhile
    drivers/             DeviceDriver strategy: android.ts, ios/ (usbmux, iwdp, webkit-targets,
                         wip-cdp-bridge, devtools-bridge, mitm-proxy, certs), registry.ts;
                         ports.ts: what a command needs from a platform, in four small parts;
                         android-provider.ts and ios/provider.ts have them, made of the drivers;
                         phone-report.ts: `doctor` of the one phone a command stays with, at once (`mcp`);
                         android-app-override.ts and ios/app-override.ts: `develop` for their pages;
                         playwright/: a page in the WebKit of Playwright, which is not a phone;
                         origin.ts shows it at a stand's origin (`emulate --remote`), cookies.ts its cookies;
                         network.ts holds answers back (`--throttle`): WebKit has no slow network
  rum/                   index.ts browser RUM client, context.ts its pure part, server.ts +
                         aggregator.ts Fetch API handlers (Edge-safe); envelope.ts the versioned fields of an
                         event, scrub.ts what is cut from its texts, both run in the page and on the server;
                         delivery.ts the queue of the page (states and pauses; the page itself is a parameter),
                         batch.ts what it sends, beacon.ts sendBeacon and fetch;
                         guard.ts what a handler asks before it reads a body (origin, rate, the app's check);
                         report.ts counts and sums that add up over servers, used by the aggregator too;
                         histogram.ts the buckets and the quantile found from them; compare.ts whether a release
                         is worse than another, for `rum compare` (not exported); reproduce.ts where one phone stands
                         among the visits, for `reproduce` (not exported);
                         releases.ts which releases have numbers of their own;
                         sinks.ts the queues between the handlers and the storages, prometheus.ts the storage that
                         is scraped; backoff.ts the pauses, for the queue of the page too
  bridge/                index.ts the contract between the page and the app (`webview-lens/bridge`, Edge-safe): contract.ts reads
                         it and says every problem, value.ts the schemas of its values, compat.ts what a new version breaks
  viewport/              browser keyboard/viewport helpers (Edge-safe)
  shared/                code both sides use: decoders, thresholds, utils (Edge-safe)
```

`src/rum`, `src/viewport`, `src/bridge` and `src/shared` never import `node:*`: they run in browsers, Edge workers,
Bun and Deno. `src/core` imports only itself and `src/shared`; `src/application` takes those two and the types of
`node/drivers/ports.ts`. A test enforces all three. `rum/server.ts` also takes the
rules of `node/redact.ts`, which imports nothing of Node. They have lookbehind, which iOS before 16.4 cannot parse, so
`rum/index.ts` and what it imports do without them (enforced by a test).

Type checking is split by runtime, so each file sees only the globals it really has (`npm run check`
is `tsc -b` over the projects listed in `tsconfig.json`):

| Project                  | Files                                                                         | Globals      |
| ------------------------ | ----------------------------------------------------------------------------- | ------------ |
| `tsconfig.node.json`     | everything in `src`, `test`, `examples`, `scripts` below                      | Node, no DOM |
| `tsconfig.web.json`      | `src/rum` without the server part, `src/viewport`, `src/shared`, `src/bridge` | DOM, no Node |
| `tsconfig.web-test.json` | `test/web`, `examples/recipes/keyboard.ts` and the modules they test          | DOM and Node |

So `document` in Node code, or `Buffer` / `process` in code that runs in the page, is a type error,
and Node APIs keep their own signatures (Node's `WebSocket` takes `headers`, the DOM one does not).
Tests of the browser modules live in `test/web/`. The package is built in two passes into `dist/`
(`tsconfig.build.json`, `tsconfig.build.web.json`).

## Rules

1. **Pure where possible.** Parsing (`parseDevices`, `parseListDevicesPlist`), protocol translation
   (`translateCdpToWip`), formatting (`formatConsoleEvent`), validation (`validateProjectConfig`) and
   decisions (`pickPage`, `computeViewport`) take data and return data. They carry most of the logic and
   most of the tests.
2. **Side effects in factories.** `create*`, `start*`, `connect*` and `ensure*` open sockets, servers or
   processes and return a handle (`{ send, on, close, closed }`, `{ url, close }`, a stop function).
   State lives in the closure; nothing is exported mutable. The one module-level state is the logging
   configuration (`configureLogging`), set by the entry point.
   What a command keeps open while it follows a page belongs to the scope of that round: `own(close)` right after
   opening it, and every wait takes the scope's `signal`. Then stopping needs no list of what to close.
3. **Dependencies as parameters.** Anything that touches the outside world can be replaced: `runAdb`,
   `fetchImpl`, `connect`, `listPages`, `win` (viewport), driver `deps`. Tests run without a phone.
   A sequence of adb calls is a generator (`AdbSteps`): `runSteps` runs it for the synchronous public
   API, `runStepsAsync` for the commands.
4. **Options objects with defaults**, destructured in the signature (in the first line when the object is also passed on; enforced by a test). Optional fields are spread only
   when set (`...(serial ? { serial } : {})`).
5. **Early return, no `else`** (enforced by a test). Guard clauses first, the main path last.
6. **Errors.** Throw `Error` with a message a person can act on (what failed and what to do). User
   errors reach the CLI as one line, no stack trace. A failure that is expected and harmless goes
   through `bestEffort()` with a comment saying why; anything else surfaces.
7. **Logging and output.** Only `src/cli/output.ts` writes to the terminal (enforced by a test). Library
   code reports what the caller asked to see through callbacks (`log`, `logger`), which the CLI sets
   to that output, and its own diagnostics through `createLogger(scope)`: silent by default,
   `--verbose` / `--log-file` to see it. The page's console belongs to DevTools and `--logs`.
8. **Zero runtime dependencies** (enforced by a test). Dev tooling only: TypeScript, Prettier.
   Playwright is an optional peer dependency (ADR-05): only `drivers/playwright/load.ts` looks for it, at the moment
   `emulate` or `audit` runs, and no module imports it or its types (enforced by a test). The peer range is `*`, because npm
   refuses to install webview-lens next to a version outside the range; the supported versions are checked at run time.
9. **Decode, don't cast** (enforced by a test that walks the TypeScript AST of `src`). Data from
   outside (protocol frames, page scripts, JSON files, CLI flags) arrives as `unknown` and goes through
   a decoder (`src/shared/decode.ts`, `src/node/protocol.ts`) that returns the value or `undefined`.
   No `as T` (only `as const`), no `<T>x`, no non-null `!`; indexed reads use bounds-checked helpers
   (`buffer.readUInt8`, `itemAt`). Where Node's types are wider than what arrives (an upgrade socket
   typed as `Duplex`), narrow with a runtime check such as `instanceof net.Socket`.

## Patterns, and where

| Pattern        | Where                                                                                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Strategy       | `DeviceDriver` with Android and iOS implementations; `resolveDriver` picks one                                                           |
| Adapter        | `wip-cdp-bridge` (WebKit ↔ CDP), `TransportAdapter` / `createWebKitTargetRouter` (WebKit targets), `toNodeHandler` (Fetch ↔ `node:http`) |
| Observer       | `cdp.on` / `once` for protocol events, `watchViewport({ onChange })`                                                                     |
| State machine  | `nextSession`: discovered → pairing → connected → active → reconnecting → closed / failed, and no other moves                            |
| Resource scope | `createScope`: a step hands over how to release what it opens, and closing twice or half way is the same close                           |
| Ports          | `DiscoveryPort`, `PairingPort`, `InspectorPort`, `OverridePort` of a `DeviceProvider`; a command takes the part it needs                 |
| Use case       | `develop` with `CreateAppOverride` as a parameter: the command turns flags into a request and events into lines                          |
| Facade         | `InspectorSession`: the same `evaluate`, `navigate`, `attachTelemetry` over CDP and WebKit                                               |

Not used on purpose: class hierarchies (factories already give encapsulation, and plain objects test
better) and reactive streams (a handful of event streams do not pay for RxJS or a hand-made Observable).

## Tests

| Kind          | Where                                                  | What it guards                                                                           |
| ------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Unit          | `test/<module>.test.ts`, `test/web/` (browser modules) | pure functions and factories with injected doubles, one file per module                  |
| BDD scenarios | `test/bdd/`                                            | features end to end with fake devices                                                    |
| Contract      | `test/providers.test.ts`                               | every provider of phones does the same behind the ports, and refuses what it cannot do   |
| Contract      | `test/webkit-targets.test.ts`, cases marked "found on" | protocol behaviour as **recorded from real devices** (iOS 26 targets, Vite's `vite-hmr`) |
| Conformance   | `test/rfc-conformance.test.ts`                         | RFC 6455, RFC 5280, ISO/IEC 18004 details                                                |
| Invariants    | `test/invariants.test.ts`                              | zero deps, no `else`, no type assertions, Edge-safe browser modules, package metadata    |
| Benchmarks    | `test/bench/`                                          | hot paths with time budgets (`npm run bench`)                                            |

**A fake must replay what a device does, not what we expect it to do.** Every bug found on real phones
(Vite subprotocols, WebKit target routing, `Page.navigate` missing in WebKit, a 404 DevTools revision,
`ios_webkit_debug_proxy -f`, a hidden WebView picked first) passed tests whose doubles followed our
assumptions. New protocol code starts from a capture on a device (`--log-file` helps) turned into a test.

## Adding things

- **A command:** a module in `src/cli/commands/` taking `CliContext`; register it in `src/cli.ts`, add
  flags to `cli/context.ts` and `cli/help.ts`.
- **A platform:** implement `DeviceDriver` in `src/node/drivers/<platform>/`, add it to
  `createDefaultDrivers`, write its contract tests from device captures. Then a `DeviceProvider` around it, added
  to `src/cli/providers.ts`; `test/providers.test.ts` runs the contract of all providers
  (`test/helpers/provider-contract.ts`) on it. What it cannot do is `false` in its capabilities and rejects with
  `UnsupportedError`. The ports are internal: the public contract is `DeviceDriver` and `InspectorSession`.
  For `dev` it also needs a `CreateAppOverride` with an entry in `src/cli/app-overrides.ts`, which binds its flags and its own
  words; `develop.ts` and `commands/dev.ts` stay as they are (`test/bdd/new-provider.bdd.test.ts` runs `dev` on such a one).
- **What is not a phone** (WebKit of Playwright) is no `DeviceProvider`: `devices`, `vitals` and the others must never
  take it in place of a phone that is not there. It has its own factory (`startWebKitLab`) and its own command.
  `--remote` there is routing inside the browser, without a listener or a certificate. Cookies are denied by default: the
  local server gets those of the stand's host and the wide ones it set itself, and nothing is passed through to the stand.
- **A device profile:** numbers copied from a source that is named next to them, never from memory; the source's
  part goes to `test/fixtures/`. A version that is in `DEVICE_PROFILES` does not change: new numbers are the next
  version, added next to it.
- **To the queue of RUM** (`rum/delivery.ts`): `rum/index.ts` re-exports it and never imports it, so a page without it
  does not pay for it (enforced by a test). A batch does not change between attempts, because the server knows it by
  its id; a header an older server would misread is a new `webview-lens/batch-N`.
- **To what the handlers of RUM turn away** (`rum/guard.ts`): off by default, asked before the body is read, and a request that
  is turned away reaches no callback and no memory of events. A new reason goes to `onRefused`: `RejectReason` of `onReject`
  is public, and an app may list all its values.
- **To the numbers of RUM** (`rum/report.ts`): only what can be added goes into a report, so no quantile and no rate.
  An event is added by the same code as a report, so that several servers give what one would. A change after which
  reports of two versions must not be added is a new `webview-lens/report-N`; other bounds of the histogram
  (`rum/histogram.ts`) are such a change.
- **To what `rum compare` tells** (`rum/compare.ts`): chance is judged by counts of events, never by a p75 estimated from
  buckets, and too few events or no histogram is a status of its own. `test/rum-compare.test.ts` compares equal releases
  hundreds of times: a new rule must raise no alarm there.
- **To what `reproduce` tells** (`rum/reproduce.ts`): only what the reports hold. They have no model, system or network, so
  no phone is called like that of the users, and a slowdown is `simulated`. A path of a report is never opened by itself:
  anyone can post one.
- **A sink of RUM** (`MetricsSink`, `rum/sinks.ts`): a factory `create…Sink` that returns the contract, with `fetch` as a
  parameter where it sends. It keeps the environments apart, throws for what may pass later, returns `refused` for what
  never will, and stops at the signal; queues, pauses and counts belong to the pipeline. `test/helpers/sink-contract.ts` runs
  on every one. No client library: `rum/server.ts` stays without dependencies and Edge-safe (`test/rum-edge.test.ts`).
- **To the contract of a bridge** (`bridge/contract.ts`): it is data, and nothing of it is run as code. A key that is not
  understood is an error, never ignored. A rule for a platform needs a source for what its WebView does. No method of a real
  app goes into this repository. Another form of the file is a new `webview-lens/bridge-N`.
- **A browser module:** a folder under `src/`, an entry in `package.json` `exports`, the Edge-safe
  invariant extended to it.
