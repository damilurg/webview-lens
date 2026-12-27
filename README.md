<div align="center">

# webview-lens

[![npm version](https://img.shields.io/npm/v/webview-lens?logo=npm&color=cb3837)](https://www.npmjs.com/package/webview-lens)
[![npm downloads](https://img.shields.io/npm/dm/webview-lens?logo=npm)](https://www.npmjs.com/package/webview-lens)
[![CI](https://github.com/damilurg/webview-lens/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/damilurg/webview-lens/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/damilurg/webview-lens?logo=github)](https://github.com/damilurg/webview-lens/releases/latest)
[![npm provenance](https://img.shields.io/badge/npm-provenance-2ea44f?logo=sigstore&logoColor=white)](https://www.npmjs.com/package/webview-lens#provenance)
<br>
[![node](https://img.shields.io/node/v/webview-lens?logo=nodedotjs&logoColor=white)](https://www.npmjs.com/package/webview-lens)
[![types](https://img.shields.io/npm/types/webview-lens?logo=typescript&logoColor=white)](https://www.npmjs.com/package/webview-lens)
[![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](https://www.npmjs.com/package/webview-lens?activeTab=dependencies)
[![platforms](https://img.shields.io/badge/WebView-Android%20%7C%20iOS-6f42c1)](https://github.com/damilurg/webview-lens/blob/main/docs/ios.md)
[![license](https://img.shields.io/npm/l/webview-lens)](https://github.com/damilurg/webview-lens/blob/main/LICENSE)

**[Website](https://damilurg.github.io/webview-lens/)** · [Getting started](docs/getting-started.md) · [Recipes](docs/recipes.md) · [iOS setup](docs/ios.md) · [SSR & SSG](docs/ssr.md) · [RUM guide](docs/rum.md) · [npm](https://www.npmjs.com/package/webview-lens) · [Changelog](CHANGELOG.md) · [Report a bug](https://github.com/damilurg/webview-lens/issues/new)

**English** | [Русский](docs/ru/README.md)

</div>

<p align="center"><img src="https://raw.githubusercontent.com/damilurg/webview-lens/main/.github/assets/demo.gif" alt="webview-lens devtools --logs: Chrome DevTools and terminal logs for the WebView page of an app on a phone" width="900"></p>

**The web page inside your mobile app is the hardest one to debug.** `chrome://inspect` loses it
every time the app restarts, Safari's inspector needs a Mac, the app cannot load your `localhost`,
and the logs stay on the phone.

`webview-lens` is a command-line tool (and three small browser modules) for that page in **Android
WebView and iOS WKWebView**, from **macOS, Windows or Linux** (an iPhone
from [Windows](docs/ios.md#windows-not-checked-with-an-iphone-yet) or [Linux](docs/ios.md#linux-not-checked-with-an-iphone-yet) is not checked yet):

- **Chrome DevTools at a fixed `http://localhost:3300`**: after an app restart, one click on
  _Reconnect DevTools_ brings the same tab back on the new page. iPhone included.
- **Your localhost dev server inside the app** under its real HTTPS address, with hot reload, the
  session cookie and the JS bridge intact. No changes to the app or the frontend.
- **The page's `console.log`, errors and failed requests in your terminal.**
- **Core Web Vitals measured on the phone**, with budgets that fail CI.
- **Keyboard fixes:** see what the on-screen keyboard covers, keep fields and fixed bars above it.
- **RUM for production:** Web Vitals of real users by container, with a Prometheus endpoint.
  **Zero runtime dependencies.**

```bash
npm i -D webview-lens
npx webview-lens doctor            # what is missing on the computer and on the phone
npx webview-lens devtools --logs   # then open http://localhost:3300 in Chrome
```

**Works with any app that embeds a WebView:** native Android (Kotlin/Java) and iOS (Swift/Objective-C),
Capacitor, Cordova / Ionic, React Native WebView, Flutter `webview_flutter`, and in-app browsers of
super-apps, as long as the test build enables WebView debugging. Dev servers: Vite, Next.js, Nuxt,
SvelteKit, Angular, Webpack or any HTTP server.

## What's in the package

| Piece                       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webview-lens init`         | Detects your bundler (`next`, `nuxt`, `sveltekit`, `angular`, `vite`, `webpack`) and creates `webview-lens.config.json`                                                                                                                                                                                                                                                                                                                                                                                                             |
| `webview-lens dev`          | Serves the stand's HTTPS origin from your local dev server (Android: CDP `Fetch`; iOS: selective HTTPS MITM) with HMR and `--logs`; `--transport wifi` keeps an Android phone without a cable, also after the network drops (covered by tests only so far)                                                                                                                                                                                                                                                                          |
| `webview-lens devtools`     | Full Chrome DevTools at a **fixed** `http://localhost:3300` (same address after app restarts; bridges iOS WIP ↔ CDP)                                                                                                                                                                                                                                                                                                                                                                                                                |
| `webview-lens cert`         | Makes a certificate for one stand (a year, that host only) and prints a terminal QR code to install `.mobileconfig` on a test iPhone; `cert remove` deletes it                                                                                                                                                                                                                                                                                                                                                                      |
| `webview-lens vitals`       | Lab LCP, FCP, CLS, INP, TTFB, Long Tasks, JS Heap and marks from a real phone + `--throttle`, `--cpu`, and CI `--budget`                                                                                                                                                                                                                                                                                                                                                                                                            |
| `webview-lens doctor`       | Diagnoses everything blocking the connection (`adb`, `usbmuxd`, `ios_webkit_debug_proxy`, screen lock, debuggable WebViews)                                                                                                                                                                                                                                                                                                                                                                                                         |
| `webview-lens devices`      | Every phone the computer sees, Android and iPhone, by cable or Wi-Fi, what to do about one that cannot be used, and the id for `--serial`                                                                                                                                                                                                                                                                                                                                                                                           |
| `webview-lens pair android` | Connects an Android 11+ phone over Wi-Fi by the code it shows, without a cable; covered by tests only so far: [Getting started](docs/getting-started.md#without-a-cable-android-11)                                                                                                                                                                                                                                                                                                                                                 |
| `webview-lens keyboard`     | Live keyboard numbers of the WebView page (height, how much of the page it covers, the focused field hidden or not, `--wl-*` values) and `--overlay` on the phone                                                                                                                                                                                                                                                                                                                                                                   |
| `webview-lens emulate ios`  | A page in WebKit from Playwright (optional, installed separately) with an iPhone's size and touch. Not an iPhone: [Getting started](docs/getting-started.md#without-an-iphone-the-page-in-webkit)                                                                                                                                                                                                                                                                                                                                   |
| `webview-lens audit`        | `audit keyboard`: what a keyboard would cover on a page, simulated in that WebKit or real on a phone. `audit screen`: whether a page still looks as in a kept picture. `audit --budget`: whether it shows itself in time. Also after a form, on a slow network or without one (simulated). Reports and pictures for CI: [Recipes](docs/recipes.md#in-ci-reports-and-pictures)                                                                                                                                                       |
| `webview-lens bridge check` | The contract between the page and the native app in one JSON file: whether it is right, and what a new version of it breaks. See [The contract between the page and the app](docs/bridge.md)                                                                                                                                                                                                                                                                                                                                        |
| `webview-lens rum compare`  | Whether a new release is slower for real users, by metric, container and page, from the reports of `webview-lens/rum/server`; few events are insufficient data, not a pass. Covered by tests only so far: [RUM guide](docs/rum.md#is-the-new-release-slower-rum-compare)                                                                                                                                                                                                                                                            |
| `webview-lens reproduce`    | Opens a page that got slower for real users on your phone and says which share of their visits was as fast, so you see how close the phone comes to them. Covered by tests only so far: [RUM guide](docs/rum.md#the-slower-page-on-your-phone-reproduce)                                                                                                                                                                                                                                                                            |
| `webview-lens mcp`          | MCP server for coding agents (Claude Code, Cursor, Codex): the page's console, elements, picture and reload, secrets cut from text; covered by tests only so far: [Coding agents](docs/agents.md)                                                                                                                                                                                                                                                                                                                                   |
| `webview-lens/rum`          | Browser client (0 `node:*` imports): Web Vitals, custom timings, global errors, `detectWebViewEnv`, context tags; an optional queue with batches and one sampling decision ([RUM guide](docs/rum.md#delivery-a-queue-batches-and-one-sampling-decision))                                                                                                                                                                                                                                                                            |
| `webview-lens/rum/server`   | Edge-safe Fetch API handlers (`Request → Response`), Express/Node `toNodeHandler`, bounded `createRumAggregator` (`p50`/`p75`/`p95`) and Prometheus `/metrics`; optional limits on who may post and how often ([RUM guide](docs/rum.md#ingestion-what-the-server-turns-away)); numbers by release and by hour, and a p75, over several servers ([RUM guide](docs/rum.md#several-servers-releases-and-windows-of-time)); queues to storages of your own ([RUM guide](docs/rum.md#sinks-prometheus-grafana-and-storages-of-your-own)) |
| `webview-lens/viewport`     | Browser helpers for the on-screen keyboard: `--wl-keyboard-inset`, `--wl-viewport-height`, `--wl-scroll-room` CSS variables and the focused field kept above the keyboard and fixed bars, Android and iOS                                                                                                                                                                                                                                                                                                                           |
| `--verbose`, `--log-file`   | What webview-lens itself does (adb calls, forwards, sockets, proxy decisions), on stderr or as JSON Lines; the page's own console stays in DevTools                                                                                                                                                                                                                                                                                                                                                                                 |

**How it was verified:** every claim with the phones, apps, commands, measurements and the test that guards it: [docs/verification.md](docs/verification.md).

## Requirements

| Component                        | Minimum                                                                                        | Notes                                                                                                                                                                                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node.js for the CLI              | **22.4**                                                                                       | Tested in CI on **22, 24 and 26** (Linux, macOS, Windows). Node 20 is not supported: no global `WebSocket`, EOL.                                                                                                                                 |
| Node.js for contributing         | **22.18**                                                                                      | Tests run `.ts` files natively; `.nvmrc` pins 26.                                                                                                                                                                                                |
| `webview-lens/rum` (in the page) | **Chrome / Android WebView 80**, **Safari / iOS 13.4**                                         | ES2020 syntax; your bundler can transpile it lower.                                                                                                                                                                                              |
| `webview-lens/rum/server`        | any Fetch API runtime                                                                          | Node 18.17+, Edge, Bun, Deno, Cloudflare Workers.                                                                                                                                                                                                |
| Module format                    | **ES modules** (`import`)                                                                      | Types ship with the package (no `@types/webview-lens`). CommonJS `require()` works on Node 22.12+; TypeScript in a CommonJS project needs 5.8+ (TS1479 before). Details in [Getting started](docs/getting-started.md#es-modules-and-typescript). |
| `adb`                            | Android platform-tools with `adb reverse`                                                      | Auto-detected from `ADB`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, the Android SDK, `PATH` or `~/Downloads`.                                                                                                                                          |
| Android                          | **5.0** (API 21)                                                                               | `adb reverse` (for `--hmr-port`) needs 5.0; the old `ps` of Android 5–7 is supported.                                                                                                                                                            |
| Android System WebView / Chrome  | `devtools`: any debuggable WebView · `dev`: **80** · `vitals`: **77** (LCP, CLS), **96** (INP) | CDP `Fetch` (74+) and the injected WebSocket bridge (80+). Android 7+ gets WebView updates from Google Play.                                                                                                                                     |
| iOS                              | **16.4** with `webView.isInspectable = true`                                                   | Older iOS: only development builds run from Xcode are inspectable. `dev` (MITM) works on any iOS that trusts a user CA.                                                                                                                          |
| Computer                         | macOS, Windows 10/11, Linux                                                                    | iOS: macOS (`ios_webkit_debug_proxy`). [Windows](docs/ios.md#windows-not-checked-with-an-iphone-yet) and [Linux](docs/ios.md#linux-not-checked-with-an-iphone-yet) are not checked with an iPhone yet.                                           |
| Frontend                         | any framework or plain HTML                                                                    | Presets for Next.js, Nuxt, SvelteKit, Angular, Vite, Webpack.                                                                                                                                                                                    |

Node.js versions are tested in CI. The phone-side minimums follow from the protocol features and
browser APIs `webview-lens` uses.

**Setup on the phone:**

- **Android:** USB debugging enabled (or Wireless debugging and `webview-lens pair android`, Android 11+) and a test build calling `WebView.setWebContentsDebuggingEnabled(true)`.
- **iOS (macOS; Windows and Linux not checked with an iPhone yet):** a test build with `webView.isInspectable = true`, _Settings → Safari → Advanced → Web Inspector_ enabled. For `devtools`/`vitals`/`--logs`: `ios_webkit_debug_proxy` (auto-started) and Apple Devices / iTunes on Windows. See [docs/ios.md](docs/ios.md).

## Quick Start

```bash
npm i -D webview-lens
npx webview-lens init --remote https://stand.example.com
npx webview-lens doctor
npx webview-lens dev
```

Also mirrored to [GitHub Packages](https://github.com/damilurg/webview-lens/pkgs/npm/webview-lens) as `@damilurg/webview-lens` (needs `@damilurg:registry=https://npm.pkg.github.com` in `.npmrc` and a GitHub token with `read:packages`).

## Local Dev Server Inside the App

```bash
# Android (auto-detects Vite / Next.js / Webpack / Nuxt / Angular)
npx webview-lens dev http://localhost:5173 --cmd "npm run dev" --logs

# iOS (once for each stand: `npx webview-lens cert --remote <url>` and its profile on the test iPhone)
npx webview-lens dev http://localhost:5173 --platform ios --remote https://stand.example.com --cmd "npm run dev" --logs
```

Key options (also configurable via `webview-lens.config.json` or `--config <file>`):

- `--platform auto|android|ios` selects the device driver (`auto` picks whichever phone is connected).
- `--preset auto|next|nuxt|sveltekit|angular|vite|webpack|generic` configures WebSocket HMR prefixes and quiet static logs.
- `--forwarded` sends `X-Forwarded-Host/Proto` for the stand to SSR servers, so absolute URLs, canonical tags and OAuth callbacks point at the stand. Works with SSR dev servers, production builds and static (SSG) output: see [docs/ssr.md](docs/ssr.md).
- `--allow-credentials` sends the stand's cookies and tokens to a local server on another computer too. Without it only a server on this computer gets them: see [Getting started](docs/getting-started.md#the-local-server-is-on-another-computer). A flag only, not a config key.
- `--remote <url>` sets the stand origin to override (default: the current WebView origin on Android; required on iOS).
- `--remote-base /shop` and `--local-base /` map a stand subpath to your local server root (rewriting URLs, `Referer`, and `Location`).
- `--ws <prefix>` bridges WebSockets under that prefix over CDP on Android (repeatable).
- `--hmr-port <n>` bridges separate local HMR ports (Vite/Webpack) over CDP and sets up `adb reverse` automatically.
- `--quiet <prefix>` hides noisy asset paths from logs; `--bypass <prefix>` forwards matching paths directly to the stand.
- `--sse fail|continue` prevents infinite `text/event-stream` responses from hanging CDP `Fetch`.
- `--logs` streams `console.*`, uncaught exceptions (1-based `path:line:col`), and 4xx/5xx or failed network requests to your terminal.
- `--serial <id>` (or `ANDROID_SERIAL`) selects a specific phone; `--app <package>` pins Android WebView discovery to a specific package.
- Press **Enter** to reload the page on Android. **Ctrl+C** exits and stops servers started with `--cmd`.

## Several Devices at Once

One `webview-lens` process serves one device; run one per device, on their own ports. The local dev
server is shared: every phone gets your code, and one edit reloads them all over HMR (checked with an
Android phone and an iPhone side by side).

| Devices            | Run                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Android + iPhone   | `dev --platform android --link-port 3300 …` and `dev --platform ios --serial <udid> …` in two terminals              |
| Two Android phones | `--serial A --port 9223 --link-port 3300` and `--serial B --port 9224 --link-port 3301`                              |
| Two iPhones        | `--serial A --link-port 3300` and `--serial B --link-port 3301`; for `dev`, both iPhones can use the same MITM proxy |

If two Android phones are given the same `--port`, the second command stops and says which ports to
pass, so it never attaches to the other phone's page. A command frees the ports it forwarded when it ends.

With two iPhones, start `ios_webkit_debug_proxy` yourself in a separate terminal: a proxy that
`webview-lens` started is stopped when that process exits, and the other one would lose its iPhone.

## DevTools at a Fixed Address

```bash
npx webview-lens devtools --logs
npx webview-lens devtools --platform ios --logs
```

Opens Chrome DevTools at `http://localhost:3300` without `devtools://` copy-pasting or broken page IDs after app restarts. On iOS, the built-in RFC 6455 WebSocket server translates WebKit Inspector Protocol (WIP) ↔ Chrome DevTools Protocol (CDP), so Chrome DevTools works with an iPhone page as well (checked on macOS). Set `DEVTOOLS_FRONTEND_ORIGIN` to use an internal mirror behind corporate VPNs.

## Lab Web Vitals & CI Budgets

```bash
npx webview-lens vitals / /events "/event/42" \
  --runs 3 --cold --throttle slow-4g --cpu 4 \
  --budget lcp=2500,cls=0.1 \
  --out reports/vitals.md
```

- Measures median **LCP** (with element), **FCP**, **CLS** (with shifts ≥ 0.01), **INP** (with `--interact <s>`), **TTFB**, **Long Tasks**, **JS Heap** (Android), and custom `performance.mark` entries.
- Exits with code `1` when any `--budget` threshold is exceeded — ready for CI and device farms.
- `--budget mark:bridge-ready=500` is for a mark that your page sets itself (`performance.mark('bridge-ready')`). A mark that never came is not measured, and the job fails. [Recipes](docs/recipes.md#in-ci-a-budget-for-a-mark-of-your-page)
- On iOS WKWebView, metrics unsupported by WebKit are honestly marked as `n/a`. A budget for one of them does not pass: the job exits with `1` and says `not measured`, so give the iPhone a budget without `cls`.
- Measure a production build (`npm run build && npm start`), not a dev server.

## Production RUM & Prometheus

### Browser (`webview-lens/rum`)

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

### Server (`webview-lens/rum/server`)

Works natively in Fetch API runtimes (Next.js App Router, Hono, Bun, Deno, Cloudflare Workers) and in Express / NestJS / `node:http` via `toNodeHandler`:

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

### Runnable demo

The two snippets above are [`examples/rum/client.js`](examples/rum/client.js) and [`examples/rum/server.ts`](examples/rum/server.ts), copied into this README by `npm run examples:sync` (CI fails when they drift). Run them end to end:

```bash
npm run demo:rum   # prints the URL (3000, or the next free port; PORT=… to pin it)
```

## Programmatic API & Benchmarks

All CLI building blocks are exported from `webview-lens` (`createAndroidDriver`, `createIosDriver`, `resolveDriver`, `startOverride`, `startIosMitmProxy`, `startDevtoolsLink`, `startIosDevtoolsLink`, `measureVitals`, `parseBudgets`, `checkBudgets`, `renderQrTerminal`, `loadProjectConfig`, and more).

Run unit/BDD/conformance tests and hot-path benchmarks:

```bash
npm run verify
npm run bench
```

## FAQ

Answers with the code for each case are on [WebView problems and fixes](docs/troubleshooting.md):

- [The WebView does not show up in `chrome://inspect`](docs/troubleshooting.md#the-webview-does-not-show-up-in-chrome-inspect)
- [DevTools disconnects every time the app restarts](docs/troubleshooting.md#devtools-disconnects-every-time-the-app-restarts)
- [Debug an iOS WKWebView on Windows](docs/troubleshooting.md#debug-an-ios-wkwebview-on-windows)
- [Load your localhost dev server inside the app](docs/troubleshooting.md#load-your-localhost-dev-server-inside-the-app)
- [See the WebView's `console.log` in the terminal](docs/troubleshooting.md#see-the-webview-s-console-log-in-the-terminal)
- [The keyboard covers the input in a WebView](docs/troubleshooting.md#the-keyboard-covers-the-input-in-a-webview)
- [Measure Core Web Vitals inside the app](docs/troubleshooting.md#measure-core-web-vitals-inside-the-app)
- [Web Vitals of real users of a WebView app](docs/troubleshooting.md#web-vitals-of-real-users-of-a-webview-app)
- [Capacitor, Cordova, Ionic, React Native, Flutter](docs/troubleshooting.md#does-it-work-with-capacitor-cordova-ionic-react-native-or-flutter)

## Alternatives

How it compares with `chrome://inspect`, Safari Web Inspector, `ios_webkit_debug_proxy`, Eruda /
vConsole and HTTP proxies, and when one of those is the better choice:
[docs/alternatives.md](docs/alternatives.md).

## Documentation

- Getting started (install, env vars, Android and iOS step by step): [docs/getting-started.md](docs/getting-started.md)
- WebView problems and fixes: [docs/troubleshooting.md](docs/troubleshooting.md) · alternatives: [docs/alternatives.md](docs/alternatives.md)
- How every claim was verified on real phones: [docs/verification.md](docs/verification.md)
- Recipes (keyboard, safe areas, signing the WebView in, JS bridge, file upload, scripting webview-lens): [docs/recipes.md](docs/recipes.md)
- Example apps to run and copy: [Capacitor](examples/capacitor/README.md), [React Native](examples/react-native/README.md) (no phone check yet)
- The contract of the native bridge, its form and how versions are compared: [docs/bridge.md](docs/bridge.md) ([RU](docs/ru/bridge.md))
- Coding agents (Claude Code, Cursor, Codex) with the page on the phone: [docs/agents.md](docs/agents.md)
- How it works: [docs/how-it-works.md](docs/how-it-works.md)
- Code architecture and rules: [ARCHITECTURE.md](ARCHITECTURE.md) · contributing: [CONTRIBUTING.md](CONTRIBUTING.md)
- iOS WKWebView setup (macOS & Windows): [docs/ios.md](docs/ios.md)
- SSR & SSG (Next.js, Nuxt, SvelteKit, Angular): [docs/ssr.md](docs/ssr.md)
- Production RUM & Prometheus guide: [docs/rum.md](docs/rum.md)
- RUM with Prometheus and a Grafana dashboard in Docker Compose: [examples/rum/self-hosted](examples/rum/self-hosted/README.md)
- ISO / RFC protocol conformance: [docs/standards.md](docs/standards.md)
- Release history: [CHANGELOG.md](CHANGELOG.md)

## Limitations

- Test builds must enable WebView debugging (`WebView.setWebContentsDebuggingEnabled(true)` on Android; `webView.isInspectable = true` on iOS 16.4+) and disable SSL Pinning for iOS MITM override.
- iOS `WKWebView`: WebKit has no layout-shift entries, so `CLS` is `n/a`. `LCP` and Event Timing (for `INP`) need a recent iOS: LCP measured on iOS 26.6, older versions show `n/a`. `--throttle`, `--cpu`, and `JS Heap` are Android CDP-only.
- `dev` on Android replaces what comes from the network. Files that the app gives its WebView itself (Capacitor and Cordova at `https://localhost`) answer first: [what to do](docs/troubleshooting.md#dev-does-not-change-the-page-of-a-capacitor-or-cordova-app).
- Lab INP counts only taps made during `--interact`.
- Production numbers come from RUM; lab numbers against a dev server are inflated.

## License

Copyright © 2026 [damilurg](https://github.com/damilurg). Distributed under the [MIT License](LICENSE).
