# Changelog

All notable changes to `webview-lens` are documented in this file.

## [Unreleased]

### Added

- `doctor --json` and `vitals --json`: the result as one JSON document on stdout for scripts, CI and coding agents (`schemaVersion: 1`), with progress on stderr. Page addresses in `doctor --json` have no query, fragment or credentials.
- `webview-lens mcp`: a Model Context Protocol server for coding agents over stdio, with two read-only tools: `doctor` and `list_pages`. Speaks protocol 2026-07-28 and the earlier versions with a handshake (2024-11-05 to 2025-11-25). Page addresses have no query, fragment or credentials.
- `webview-lens mcp`: the `read_logs` tool gives the agent the page console, uncaught exceptions and failed requests of the page on screen: on the first call what the console still holds, then what came since the previous call. Tokens, cookies, `Authorization` values and address queries are replaced by `[redacted]` before they leave the process. Covered by tests only (synthetic secrets, a fake page); not yet checked on a phone.
- `webview-lens mcp`: the `read_dom` tool gives the agent the elements of the page on screen as indented HTML (attributes, visible text, open shadow roots), or one part of it by a CSS selector. What the user typed, inline scripts, tokens and address queries are replaced by `[redacted]` or left out before they leave the process, with the same rules as `read_logs` and stricter ones for markup. It shares one connection with `read_logs`. Covered by tests only (synthetic secrets, a fake page); not yet checked on a phone.
- `webview-lens mcp`: the `screenshot` tool gives the agent a picture of the visible part of the page on screen (JPEG on Android, PNG on iOS). A picture cannot be redacted: names, balances and one-time codes on the page are in it. What the user typed is not: for the moment of the picture, text in fields and editors is shown as dots and embedded frames are left blank, and a picture is not sent when that cover did not hold. Covered by tests only (a fake page and a stand-in for adb); not yet checked on a phone.
- `webview-lens mcp`: the `reload` tool loads the page on screen again without its cache and answers when the new document has loaded; if the reload cuts the connection, it connects again. It is the first tool that changes something on the phone, and it is marked so for clients that ask before such tools. Covered by tests only (a fake page and a stand-in for adb); not yet checked on a phone.
- `webview-lens mcp --allow-js`: the `run_js` tool runs the agent's own JavaScript on the page on screen and returns its value or the error it threw. Off by default: without the flag the tool is not listed and a call is refused, and `webview-lens.config.json` cannot turn it on. With it the agent acts as the signed-in user and can read cookies and storage, so use a test account. The code runs once, the answer waits 10 s at most, and a long value is cut. Secrets in the value are replaced by `[redacted]` with the rules of `read_dom`, also in JSON inside a string; that stops accidents, not code meant to get around it. Covered by tests only (a fake page, and by hand the JavaScript engine of Node.js over the DevTools protocol); not yet checked on a phone.
- Docs: [Coding agents](docs/agents.md), how to add `webview-lens mcp` to Claude Code, Cursor (now Grok Build) and Codex, the working loop and what to keep safe, in English and Russian. A test checks the settings shown there against the command line and the list of tools. Claude Code 2.1.357 connected to the server; the settings for Cursor and Codex follow their documentation and were not run.
- `webview-lens pair android`: connects an Android 11+ phone over Wi-Fi by the pairing code it shows, without a cable. It finds the phone on the network (or takes the address from the dialog: `pair android 192.168.1.86:37099`), asks for the code, pairs and connects. The code is not shown while typed, goes to adb through stdin and gets into no argument, message or log; given as an argument it is refused. Needs platform-tools 30+. Covered by tests with a stand-in for adb, and by hand with adb 34.0.4 for the failures; not checked on a phone.
- `webview-lens dev --transport wifi`: Android without a cable, also after the network drops. It takes the phone on Wi-Fi, notices when it stops answering (adb can go on listing a phone that is gone, and `dev` used to wait forever), connects the same phone again, also at a new address or port, and loads the page with the current code. Another phone that got the address is never used. Warns when the connection is not encrypted (`adb tcpip`). Cookies go where they went before: to your local server. Covered by tests with a stand-in for adb, and by hand with adb 34.0.4 and a stand-in for the phone behind a link that was taken down; not checked on a phone.
- `webview-lens devices`: every phone the computer sees, Android and iPhone, by cable or Wi-Fi, with what to do about one that cannot be used and the id for `--serial`; `--json` for scripts. Covered by tests only, not checked on a phone.
- Example apps for [Capacitor](examples/capacitor/README.md) and [React Native](examples/react-native/README.md): a page from Vite on the computer inside the app, with the native bridge, and instructions from an empty folder to the first edit, in English and Russian. Run with the real Vite and a stand-in for the phone; the Android apps were not built, and nothing was checked on a phone.
- Docs: why `dev` does not change the page of a Capacitor or Cordova app that serves its own files at `https://localhost`, and what to do in Capacitor (`npx cap run android --url https://localhost`).
- `webview-lens emulate ios [url]`: opens a page in a window of the WebKit that [Playwright](https://playwright.dev) brings, with the size, pixels, touch and user agent of an iPhone (`--device iphone-16-pro` and four others), for looking at it without a phone. It is not an iPhone and not the iOS Simulator, and the command says so each time, with what is only simulated. Every start is without the cookies and storage of your browsers. Playwright is an optional peer dependency: it is not installed with webview-lens, the other commands never load it, and without it or its browser `emulate` prints the command to run. Needs Playwright 1.50 or a newer 1.x. [Getting started](docs/getting-started.md#without-an-iphone-the-page-in-webkit). Run on a Mac with WebKit 27.2 of Playwright 1.66.1: the size, pixels and user agent, no cookies from the run before, and no process left behind; the number of touch points a page reads (5, not yet compared with an iPhone) is covered by tests with a stand-in only.
- `emulate ios --remote https://stand.example.com`: the window is at the origin of your stand and the local server answers, with hot reload, redirects and a test sign-in, as `dev` does on a phone. Without your sessions of the real stand, a proxy or a certificate. `emulate` also waits for the local server or starts it (`--cmd`), and says when the page takes the window to another site. Needs Playwright 1.60 or newer. [What does not work with it](docs/getting-started.md#the-page-at-the-address-of-your-stand). Covered by tests with a stand-in for Playwright, and by hand with the real servers of Vite 8 with React and Next.js 16; not yet run with a real WebKit.
- `webview-lens audit keyboard [url]`: what a keyboard would cover on a page, without a phone: the field in focus, fixed and sticky bars, the button at the bottom, the end of the page, and the field after a turn to landscape. The keyboard is simulated in the WebKit of Playwright, over the page as in a WKWebView or, with `--mode resize`, by a smaller page as on Android, and the report says each time what is simulated and that a pass is not a pass on an iPhone. `--mode native` runs the same checks with the real keyboard, for the field you tap on the phone. Exits 1 when something stays covered. [Recipes](docs/recipes.md#without-a-phone-webview-lens-audit-keyboard). Covered by tests with a stand-in for Playwright and a fake page; not yet run with a real WebKit or on a phone.
- `webview-lens audit` in CI: `--json` for one JSON document on stdout, and `--artifacts <dir>` for a folder with `report.json`, `junit.xml` and a picture of each field with a failed check, the part under the keyboard greyed out. An audit that could not run is an error in both, never an empty pass. Pictures show what was typed as dots and leave frames blank, as `screenshot` of `webview-lens mcp` does; everything else on the page is in them.
- `webview-lens audit screen [url]`: compares the page in the WebKit of Playwright with a picture kept in your repository, for each device, system and version of WebKit its own, whole or one element (`--element`). Exits 1 when it looks different, with the picture before, the one after and the difference in `--artifacts`, and when there is no kept picture yet; `--update-baseline` keeps one. [Recipes](docs/recipes.md#in-ci-reports-and-pictures). Covered by tests with a stand-in for Playwright; not yet run with a real WebKit.
- `webview-lens audit [url] --budget lcp=2500`: the Web Vitals of a page in the WebKit of Playwright against the budgets of `vitals`, for CI without a phone. Exits 1 over a budget. What this WebKit does not measure is `n/a`, never 0 or a pass, and when nothing was measured the audit fails. It is the speed of this computer, not of an iPhone. [Recipes](docs/recipes.md#in-ci-a-page-that-gets-slower). Covered by tests with a stand-in for Playwright; not yet run with a real WebKit.
- `audit keyboard` and `audit screen` can look at a page after a form (`--fill '#email=test@example.com'`, `--press '#next'`), without a network (`--offline`) and, as `audit --budget` too, on a slow one (`--throttle slow-4g`). Both networks are simulated. Passwords and one-time codes are refused, and what is typed is in no report. [Recipes](docs/recipes.md#in-ci-after-a-form-on-a-slow-network-without-one). Covered by tests with a stand-in for Playwright; not yet run with a real WebKit.
- `webview-lens/rum`: an optional `envelope: { environment, release }` on `createVitalsReporter`, `createTimingReporter` and `createErrorReporter`. Each event gets a schema version, a random id, its environment, runtime and release, and carries only the fields of the schema: queries, tokens, e-mails, long numbers, objects (a native bridge's answer) and tags that name the user are cut in the page and again on the server, and values in the path become `:id`. `preview` and `development` send nothing unless `collect` names them; numbers of `production`, `lab` and `synthetic` stay apart in the aggregator and in `/metrics`. A Web Vital the browser cannot measure is named in `unsupported` and counted in `webview_lens_vital_unsupported_total`; it is never 0. Without `envelope` nothing changes, and clients and servers of 0.4.2 work with this version. `scrubLegacy: true` on the handlers cleans events of clients without an envelope too. The browser part grows by about 3.5 KB gzipped, also for those who do not use it. [RUM guide](docs/rum.md#envelope-versioned-events-without-personal-data). Covered by tests with synthetic data and bodies recorded from 0.4.2; not checked on a phone.
- `AGENTS.md`: the rules coding agents follow in this repository.

### Changed

- `dev` on Android stays with the phone it found first. When that phone was unplugged and another one plugged in, `dev` went over to the other one, with the stand's cookies and your local server; now it leaves the other phone alone and says which one it waits for. The same phone is taken again on a cable or over Wi-Fi, also while another one is connected. To work with another phone, start `dev` again. Covered by tests only, not checked on a phone.
- `devtools` and `keyboard`, and the logs of `dev --platform ios`, stay with the phone of their first page as well, Android and iPhone. When it was unplugged and another one plugged in, they went over to the other one without a word; now they leave it alone and say which phone they wait for. The same phone is taken again on a cable or over Wi-Fi. To work with another phone, start the command again. `mcp` still takes the phone that is connected at each call, and `vitals` the one connected when it starts. Covered by tests only, not checked on a phone.
- `dev`, `devtools` and `keyboard`: when attaching to the page fails again and again, the pauses grow from 1–2 s to 4–8 s; it was every 2 s.
- `dev --platform ios`: the proxy passes answers on as they come instead of collecting each one in memory, and no faster than the phone takes them. Eight slow downloads of 200 MB held 4.9 GB before and hold 0.2 GB now. Server-Sent Events reach the page (before, the page waited for the end of the stream), and an answer that breaks off no longer waits to be complete: the page gets the part that came and an error.
- `dev --platform ios`: limits on what the proxy takes on at once: connections (1024), requests (256), request bodies (256 MiB each, 512 MiB together), time to connect (15 s), to the first request (60 s), idle connections (10 min) and tunnels (1 h). A silent hot reload socket stays. [The numbers](docs/ios.md#what-the-proxy-takes-on-at-once) are fixed, there is no setting. `devtools --platform ios` closes a tab that leaves 64 MiB unread. Covered by tests, a load test among them, and by runs with `curl`; not checked with an iPhone.
- **`dev --platform ios` and `cert` ask before a new device uses the proxy.** The terminal shows its address; `y` lets it in until the command ends, `n` refuses it. Before, any device on the same Wi-Fi could open your local server through the proxy. The setup page and the profile open without a question. **Without a terminal (input or output redirected, `concurrently`, an agent) every device is refused**: run the command in a terminal window of its own. `startIosMitmProxy` works as before, and names each device in its log once. [Who may use the proxy](docs/ios.md#who-may-use-the-proxy-and-what-it-opens). Covered by tests and a run in a terminal on Linux, not checked with an iPhone.
- `dev --platform ios`: one client gets at most 768 of the 1024 connections, 192 of the 256 requests and 1000 new connections in 10 s, so that it cannot take the proxy from the others; repeated refusals no longer fill the terminal. Covered by tests only, not checked with an iPhone.
- `dev` on Android: an answer over 64 MiB fails alone and names `--bypass`; Chromium closes the whole DevTools connection at a message over 100 MB (read in its source, not tried on a phone). A page holds at most 64 WebSockets through webview-lens, and one closes when 32 MiB wait for a page or a local server that does not read. Covered by tests only, not checked on a phone.
- Android: the port forwards a command creates are removed when it ends. A forward that was there before, or that another process has since changed, stays. New exports: `releaseForwards()` for your own scripts, and `PortTakenError`.
- iPhone from Linux: the README, the iOS guide, `--help` and `doctor` now say that it has not been checked with an iPhone, what was run on Linux without one, and what cannot work there ([iOS guide](docs/ios.md#linux-not-checked-with-an-iphone-yet)). `doctor` says so next to a passed check too. Without `usbmuxd` the advice was to reconnect the iPhone or check the service; it now says that `usbmuxd` starts when an iPhone is plugged in and how to install it. A command started before the iPhone says to start it again. Covered by tests and by runs on Ubuntu 24.04 with stand-ins, not checked with an iPhone.
- `doctor --platform ios` without `ios_webkit_debug_proxy` says how to install it on this system. On Linux it is also looked for where Homebrew puts it.
- `doctor` on Android forwards the port itself, so its page check works before `dev` or `devtools` has run.
- **`doctor` exits with 1 when something blocks the connection**, with and without `--json`; it was always 0, so a script could not tell. On an iPhone whose page was found the code stays 0 when only `dev` over Wi-Fi is affected (no network address, a page at another local address), and it is 1 while `ios_webkit_debug_proxy` is not running: `doctor` does not start it. Covered by tests only, not checked on a phone.
- `doctor` without `adb` says how to get it, as `dev` does. When it picked a connected iPhone by itself, it said nothing about `adb`; now it adds that Android was not checked, and why. That is not a failed check: an iPhone needs no `adb`. Covered by tests only.
- iPhone from Windows: the README, the iOS guide, `--help` and `doctor` promised or implied that it works. It has not been checked with an iPhone, and they say so now, with what is known ([iOS guide](docs/ios.md#windows-not-checked-with-an-iphone-yet)). The command for `ios_webkit_debug_proxy` there lacked `scoop bucket add extras`, without which Scoop does not find it.

### Fixed

- `--serial` with an iPhone that is not connected: while another iPhone was, the commands took that one's page. They wait for the right one now, and `listTargets` gives an empty list. The UDID may be written with or without its hyphen. Covered by tests only, not checked with an iPhone.
- `dev`, `devtools --logs`, `keyboard`: a page that accepts the connection and never answers (an app frozen in the background, a phone that is gone) held the command forever. After 10–15 s it says to bring the app to the front, closes the connection and tries again. Loading the page still has no limit: a local server may compile first. Covered by tests only, not checked on a phone.
- `startOverride`, `connectInspector` on Android and the logs of an iPhone page left their connection open when attaching failed half way; an iPhone page takes one inspector at a time, so the next attempt could not get in. `close()` on a DevTools connection whose other side is silent never settled `closed`, and its calls waited forever: they end at once now, and `closed` settles within 2 s. Covered by tests only, not checked on a phone.
- `dev --cmd`: the server it had started stayed behind when `dev` was ended by a signal before that server answered; the same with `ios_webkit_debug_proxy`. A server that was ended by a signal is noticed too instead of being waited for. Covered by tests.
- `dev --platform ios` and `cert`: any device on the same Wi-Fi could reach through the proxy what listens on this computer's `localhost` only: a database, `adb`, DevTools of a phone. Such addresses now get `403` however they are written (`localhost`, `127.1`, `[::ffff:127.0.0.1]`, a name that points there, also one that changes its answer between the check and the connection), and so does the metadata address of a cloud machine. The `--local` server stays open at its own port, and programs of this computer reach everything as before. **If the app on the iPhone asks for another server on `localhost` through the proxy**, let that server listen on the network and use the computer's address. Covered by tests and by runs from the computer's network address, not checked with an iPhone.
- `devtools` and `dev`: any site open in the same browser could connect to the DevTools address (`localhost:3300`) and control the page on the phone, cookies included. Only the tab opened there, `chrome://inspect` and programs that send no `Origin` may connect now, and only by a name of this computer. Covered by tests, not checked in Chrome.
- `dev --platform ios` and `cert`: one malformed request from the network (`CONNECT [::1]:99999`, a broken address or `Host`) ended the command. It gets `400` now, and so does one to the DevTools address (`localhost:3300`). Covered by tests.
- `startIosMitmProxy`: `close()` never ended while a tunnel or a hot reload socket was open, so a script did not exit. It closes them and cancels the requests under way; the DevTools servers close an open tab the same way. Requests to the local server and to other hosts are cancelled as well when the phone leaves. Covered by tests, not checked with an iPhone.
- `dev --cmd`: the server it had started stayed behind when `dev` for iPhone could not start (its proxy port was taken), and on Linux also after `dev` was ended by a signal, because only the shell around the server was stopped. Covered by tests.
- `dev` on Android: hot reload sockets of a page that was loaded again stayed open, and their updates reached the new page a second time. Covered by tests only, not checked on a phone.
- `dev --platform ios`: an upload with `Expect: 100-continue` (`curl` sends it for large files) got `502`. Covered by tests and a run with `curl`.
- `webview-lens dev` on Android: Vite's hot reload did not connect when the stand's address has no port (`https://stand.example.com`), because Vite writes its socket as `wss://stand.example.com:/`. The page had to be reloaded by hand. Socket addresses are now read the way a browser reads them, relative ones included. Found with the Capacitor example; covered by tests and a run with the real Vite, not checked on a phone.
- `dev --platform ios` and `cert` on a computer with Docker, Podman or virtual machines could print the address of their network bridge (`docker0`, `virbr0`) for the iPhone, which no phone can reach. Such addresses now come last. Covered by tests only, not checked with an iPhone.
- `webview-lens mcp`: an error that names the page (an iPhone page that does not answer) reached the agent with the page's whole address, query included. Errors now go through the same rules as logs. Covered by tests only, not checked on a phone.
- `webview-lens mcp`: `read_logs` passed the query of a relative address when its name does not sound like a secret (`/login?ticket=…`). `read_logs` and `read_dom` now cut queries and fragments of relative addresses the same way: with or without a name, percent-encoded inside another address, after a bracket or an apostrophe in a value, in a long address that a logged object shows without its middle, and credentials in `//user:password@host`. Covered by tests only (synthetic secrets), not checked on a phone.
- `webview-lens mcp`: a long word in the page's log or markup (a base64url or hex dump, a long `key=value&…` body) held the server up while secrets were cut: 100,000 characters took 41 s. The time now grows with the length, not with its square (about 10 ms for the same word), nothing is shortened to get there, and the same secrets are cut. Covered by tests only (synthetic lines up to 1,000,000 characters), not checked on a phone.
- `webview-lens mcp`: `read_logs` and `read_dom` passed a token in JSON kept as a string inside other JSON (`{"body":"{\"refresh_token\":\"…\"}"}`), where the quotes are escaped; `run_js` passed it when other text stood before the JSON or its end was missing. Such values are now cut at any depth, also when the text was cut short, a value holds an escaped quote, or the string is a form body or headers instead of JSON. Covered by tests only (synthetic secrets), not checked on a phone.
- `webview-lens mcp`: `read_logs` and `read_dom` passed secrets that are not one plain string right after their name. Now cut as well: a whole object or list under a secret's name (`"tokens":{"access":"…"}`; the object went through, only its bracket was cut), a pair right after another name (`user: token=…`), JSON whose quotes are written as `\u0022` or percent-encoded (`%22token%22%3A…`), a name with its value next to it (`["accessToken","…"]`, `{"name":"sid","value":"…"}`), and a long key after a name and a space (`token 3f25…`, which `console.log('token', token)` prints). The line number after a file such as `session.ts:10:5` is no longer taken for a secret. The time still grows with the length of a line. Not cut: a secret in the path of an address (`/reset/…`), a short or wordlike value after a name and a space, what follows a space or a quote in a value without quotes, and a value whose name does not sound like a secret (`ticket`, `code`) outside an address. Covered by tests only (synthetic secrets), not checked on a phone.
- `webview-lens mcp`: `read_logs`, `read_dom` and `run_js` passed the values of sign-in and payment fields whose names they did not know. Now cut as well, in camel, snake and kebab case and in header names: PINs (`pin`, `userPin`, `pin_code`), CVV codes (`cvv`, `cvc2`, `csc`), passcodes and passphrases, one-time codes (`otpCode`, `one_time_code`, `smsCode`, `2fa`, `mfaCode`), `user_pwd` and card numbers (`cardNumber`, `cc-number`, `pan`), also when the digits are written in groups. Names that only contain such letters (`spinner`, `shipping`, `company`, `recvVideo`) or tell about a code (`pinLength`, `otpSent`) stay. A `pin` or `pan` that is not a secret (a map pin, a gesture) is cut too. Covered by tests only (synthetic values), not checked on a phone.
- `webview-lens mcp`: `read_logs`, `read_dom` and `run_js` passed secrets, passwords included, under names in square brackets, as forms nest them: `user[password]=…`, `card[cvc]=…`. Now cut at any depth, with the brackets percent-encoded or not, in a form body, JSON and a printed object; other names in brackets (`user[name]`, `filter[status]`, `items[0][id]`) stay. Two smaller cases are cut too: a code after a label of two words (`PIN code: 1234`, `Card number: …`; a message such as `PIN code: incorrect` stays) and 13 to 19 digits under `number` (`card: {number: …}`). Not cut: a bare number that `run_js` returns without a name (`store.pin`), and a card number in parts or under another neutral name. Covered by tests only (synthetic values), not checked on a phone.
- Android over Wi-Fi: a phone whose id holds a space (`adb-… (2)._adb-tls-connect._tcp`, which adb gives after a name conflict) was read wrong, so `--serial` could not find it. `parseDevices` now keeps the whole id, and a state of several words such as `no permissions`. Covered by tests only, not checked on a phone.
- `dev` on Android with `--hmr-port`: after the phone disconnected and came back, its port was not forwarded again. Covered by tests only, not checked on a phone.
- Android over Wi-Fi: an offline phone got the advice to reconnect the cable; it now says to turn Wireless debugging off and on. Covered by tests only, not checked on a phone.
- Two Android phones on one `--port`: the second command took the port over, and the first could show and debug the other phone's page. With `--serial` it now stops and names the ports to pass. Covered by tests with a stand-in for adb, not checked on two phones.
- A stuck adb server or phone no longer hangs webview-lens forever: an adb call that gives no answer in 15 s is stopped, with a message that says what to do. Covered by tests only, not checked on a phone.
- Android: while adb waited for a phone that was gone, the whole command stood still for up to 15 seconds a call: the DevTools address did not open, the local server's output stopped and `kill` had no effect. adb now runs beside the command. A call that is no longer needed is cancelled: when the phone is lost over Wi-Fi, when the command ends, and when the `signal` passed to `waitForPage` or to a driver is aborted; no adb process is left behind. The synchronous functions (`runAdb`, `forwardWebView`, `diagnose`, …) and their types stay as they were. Covered by tests with a stand-in for adb, not checked on a phone.
- Port forwards belong to a phone and a port: two phones in one process that ask for the same port at the same moment no longer take it from each other (the second gets `PortTakenError`), and the port of a cancelled call is freed too. Covered by tests only, not checked on two phones.

## [0.4.2] - 2026-12-03

### Changed

- README (English and Russian) opens with the problem it solves, six feature lines and three commands to try; a 20-second demo clip under the title (DevTools, logs and an app restart on a real Android phone), with how it was recorded in `.github/demo-script.md`.
- Website home: "Where it helps", what webview-lens does for e-commerce and marketplace apps, fintech and banking apps, and super-apps.
- The documentation site sets only the Google Search Console verification tag (`GOOGLE_SITE_VERIFICATION`); the Yandex and Bing tags are gone, and the Search Console verification file is served from the site root.

### Fixed

- `webview-lens devtools` on Android: after an app restart, _Reconnect DevTools_ in the open tab failed, because it asked for the page id the restart had retired. The link server now sends a reconnect for a page that is gone to the current page. The docs said the tab reconnects by itself; they now say it takes that one click (or a reload).
- `--logs` printed a failed request that started before the attach with its request id where the URL goes (`[network] FAIL 20765.10 (net::ERR_CACHE_MISS)`); such a request (on Android, a cache lookup ending in `net::ERR_CACHE_MISS`) is no longer printed.

### Removed

- The author's e-mail address from the README and `package.json`.

## [0.4.1] - 2026-11-27

### Fixed

- The published type declarations pointed at the sources (`from './aggregator.ts'`); they now point at the files the package ships (`./aggregator.js`). `scripts/dts-specifiers.ts` rewrites them after `tsc` (TypeScript keeps `.ts` in declarations even with `rewriteRelativeImportExtensions`), and `--check` runs in the build.

### Added

- `webview-lens --version` (`-v`) prints the installed version.
- README and Getting started: the package is ES modules only, with its own types (no `@types/webview-lens`); `require()` from CommonJS on Node 22.12+, TypeScript 5.8+ in a CommonJS project. An invariant keeps top-level `await` out of the package modules, so `require()` keeps working.

## [0.4.0] - 2026-11-27

Found by end-to-end runs on real phones: Redmi Note 8 Pro (Android 11, WebView 157) with a Kotlin and a Flutter app, and iPhone 17 Pro (iOS 26.6.1).

### Added

- Documentation site: a plain look (system fonts, neutral colours, no hero), a problem-first introduction, "WebView problems and fixes" and "Alternatives" pages (the README FAQ and comparison moved there), FAQ structured data, IndexNow pings after each deploy, and search console verification tags from repository variables.
- **`webview-lens keyboard`:** live keyboard and viewport numbers of the WebView page on Android and iOS: keyboard height, how much of the page it covers, the visible height, whether the focused field is visible, partly hidden or hidden (and whether a fixed bar is the reason), and the `--wl-*` values. `--overlay` draws them on the phone, `--frames` prints every animation frame. It follows the app to the visible WebView when an earlier screen keeps its own.
- `docs/verification.md`: every claim with how it was checked on the phones, the measurements, what was found and fixed, and what is not verified.
- **`webview-lens/viewport`:** keyboard and viewport helpers for pages in Android WebView and iOS WKWebView. `watchViewport()` keeps `--wl-keyboard-inset` (how much of the page the keyboard covers: the keyboard height on iOS, 0 where the WebView resized), `--wl-keyboard-height`, `--wl-viewport-height` and `data-wl-keyboard` up to date; `keepFocusedInputVisible()` scrolls a field the keyboard covers into view. Zero dependencies, SSR-safe; checked on Android 11 with the keyboard open.
- **Library logger:** `--verbose` (or `WEBVIEW_LENS_DEBUG=1`) shows what webview-lens itself does — adb calls with timings, port forwards, CDP sockets, WebKit target switches, proxy decisions — on stderr; `--log-file` (or `WEBVIEW_LENS_LOG_FILE`) writes JSON Lines for bug reports. `configureLogging` / `createLogger` for your own sinks.
- **Docs:** Getting started (install, debuggable WebView per stack, Android and iOS step by step, environment variables, config), Recipes (keyboard, iOS input zoom, safe areas, native sign-in cookies, one JS bridge API, back button, Android file upload, debug CA), runnable recipes in `examples/recipes/` copied into the docs, `ARCHITECTURE.md` and `CONTRIBUTING.md`; all on the website.
- Public API: `pickPage`, `isPageOnScreen`, `connectWebKitInspector`, `createWebKitTargetRouter`, `TransportAdapter`.

### Changed

- iOS Chrome DevTools Console works: it had no execution context (WebKit's `Runtime.executionContextCreated` is now translated to CDP), so commands silently ran nowhere. Top-level `await` works (WebKit has no `replMode`: the bridge wraps the command and awaits its promise; the value is the last statement's), objects have previews, an error prints once. Checked in Chrome against the iPhone.
- `devtools`, `dev --logs` and `keyboard` on iOS pick the WebView on screen when the app keeps several (a hidden one has its JavaScript suspended: Elements answered, the Console did not). `findVisibleTarget`, `waitForVisibleTarget` and `pickVisibleTarget` are exported. On iOS `connectInspector` gives up after 5 s with the likely reasons (iPhone locked, WebView behind another screen) and closes the socket: such sockets used to stay open and jam `ios_webkit_debug_proxy`.
- The iOS DevTools bridge logs the protocol at debug level (`WEBVIEW_LENS_DEBUG=1`): commands, WebKit's errors and events.
- iOS `dev` says when the network is the problem: after 30 s without a single client, `No device has connected to the proxy at <ip>:8888` with what to check (same Wi-Fi, no client isolation, no VPN on the phone); when this computer's address changes, the new address to set in Configure Proxy. `doctor --platform ios` prints the computer's local address and flags app pages that point at a local IP which is not this computer. `detectLanAddresses` (now in `drivers/ios/network.ts`, still exported) prefers Wi-Fi / Ethernet over VPN tunnels and link-local addresses. Found on an iPhone whose computer moved to another network.
- `InspectorSession.evaluate(expression, { awaitPromise: true })` waits for a promise (Chrome and WebKit; WebKit marks promises only by `className`); without it a promise still comes back as `{}`.
- Docs: what goes over USB and what over Wi-Fi, and why iOS `dev` needs one network ([troubleshooting](docs/troubleshooting.md)); console history marked `(earlier)`; one inspector per iOS page.
- Console messages that were in the page before the attach are marked `(earlier)`. WebKit and V8 resend the console history on enable, so a second attach to the same page showed old lines as new (on an iPhone: 2, 3, 4 copies on each new run). `earlier: 'skip'` drops them. Told apart by the message timestamp with a 2 s margin (the test iPhone's clock was 0.2 s off).
- Every regular expression in `src` is tested as written there (read from the source with the TypeScript compiler): 286 positive, negative and edge cases for 43 regexes, a mutation check (anchors, flags, quantifiers and character classes changed) that every case set must catch, and a guard that a new or changed regex fails until it has cases. Repeated regexes became named helpers (`stripTrailingSlashes`, `isHttpUrl`, `toWebSocketUrl`, `unbracketHost`); `isHttpUrl` now accepts upper-case schemes.
- Stricter type checking: `exactOptionalPropertyTypes`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noUnusedLocals`, `noUnusedParameters`. JSON is parsed in one place (`readJson` / `parseJson` in `src/shared/decode.ts`, always `unknown`), options objects are destructured, and no helper is defined twice; tests on the TypeScript AST enforce all three.
- Output is centralised: the CLI prints only through `src/cli/output.ts`, and library functions (`measureVitals`, `startOverride`, `waitForPage`, `ensureServer`, the iOS proxy and DevTools links…) no longer print by themselves. **Breaking (programmatic API):** pass `log` / `logger` to see their progress, e.g. `measureVitals({ …, log: console.log })`, or run the script with `WEBVIEW_LENS_DEBUG=1`, which now works outside the CLI too (the logger reads it until `configureLogging` is called). The exception is `attachTelemetry` (and `session.attachTelemetry()` on iOS): the page's console is what it is called for, so without `log` / `error` it prints to stdout / stderr (checked on an iPhone app: before this, a script that passed nothing saw no line at all). A listener that throws inside the CDP client becomes a Node warning. A test on the TypeScript AST keeps `console` out of the rest of `src`.
- Type checking is split by runtime: Node code against Node's types without the DOM, the browser modules (`webview-lens/rum`, `webview-lens/viewport`, `src/shared`) against the DOM without Node types. `npm run check` is `tsc -b`, and the package builds in two passes. The pure part of the RUM client moved to `src/rum/context.ts`; `webview-lens/rum` re-exports it unchanged.
- The CDP client takes a `TransportAdapter` instead of knowing about iOS; WebKit target routing is one adapter.
- The CLI is split into one module per command over a validated `CliContext`; the WebSocket bridge shim and the proxy's pages have their own modules. No behaviour change.
- Harmless failures go through an explicit `bestEffort()` with the reason in a comment; iOS domain enables ignore only "method not found" (`enableIfSupported`).
- Benchmarks for WebKit target routing and on-screen page picking.

### Changed

- **Breaking (programmatic API):** `Cdp.send()`, `Cdp.on()`, `Cdp.once()` and `InspectorSession.evaluate()` return `unknown` instead of taking a type parameter that only claimed the shape. Decode results with the exported `sendDecoded`, `subscribe` and decoders (`decodeCookies`, `decodeEvaluateResult`, `rec`, `str`, `num`, …); see the recipe "Reading protocol results without casts".
- The library source has no type assertions (`as T`, `<T>x`, non-null `!`), checked by a test on the TypeScript AST. Protocol frames, the bridge shim's messages, lab vitals and CLI flags are decoded field by field; a frame of another shape is skipped instead of failing later on `undefined`.

### Fixed

- `webview-lens/viewport` on iOS, all found with `webview-lens keyboard` in a Flutter app on an iPhone and checked there with screenshots: `keepFocusedInputVisible` now detects whether client coordinates follow the visual viewport (they do in WKWebView in an app, so a hidden field looked visible), scrolls by a computed distance into the band above the keyboard and any fixed bar instead of `scrollIntoView` (which centres in the layout viewport), and re-checks once iOS stops panning; the layout height comes from the root `clientHeight` (`innerHeight` shrank 34 px while a fixed bar's field was focused); `--wl-keyboard-height` no longer drops while the visual viewport pans. New `--wl-scroll-room`: room to add at the end of the page so its last fields can scroll above the keyboard. The Flutter recipe now turns off the resize and the automatic content insets on iOS.
- `webview-lens/viewport`, found with `webview-lens keyboard` on an iPhone (Flutter): `--wl-keyboard-height` stayed 17 px too high after the WebView got shorter (the baseline now resets while no field is focused); iOS overscroll added its negative `offsetTop` to the keyboard height; `keepFocusedInputVisible` counted a field as visible while a fixed bar on the keyboard (a composer) covered it, and now keeps it above fixed and sticky bars.
- The iOS waiting hint names the usual cause first (the app is not on the WebView screen) before Web Inspector settings.
- `vitals` with a URL instead of a path (`vitals https://…`) fails with a clear message. On Android it failed with "Cannot navigate to invalid URL", and on iOS it printed a row of dashes.
- `--platform`, `--preset`, `--sse` and `--throttle` are narrowed where they are checked; before, the flag object was cast to the config type after a separate check.
- The `angular` preset bridges the HMR WebSocket of Angular 17+ (`@angular/build` on Vite, `wss://host/?token=…`). It pointed at `/ng-cli-ws`, the webpack dev server's path, so `ng serve` edits never reached the WebView.
- `dev` on Android follows the app when it recreates its WebView (rotation, a new screen): the old page stays alive but hidden, and the override now moves to the WebView on screen instead of serving the hidden one.
- **`dev` HMR for Vite-based stacks (Vite, Nuxt, SvelteKit, Angular):** the WebSocket bridge dropped the subprotocol the page asked for, and Vite only upgrades `vite-hmr` / `vite-ping` sockets, so HMR never connected. The subprotocols are now forwarded and the negotiated one is reported back to the page.
- `--logs`: an uncaught exception prints as `Error: message` with its stack instead of the object preview `{stack: …, message: …}`.
- `devtools` / `dev` / `vitals` print the `adb` path again (it was skipped when driver detection had already found adb).
- **iOS DevTools, `--logs` and `vitals` on iOS 12.2+ (every supported iOS):** WebKit page sockets only accept commands routed through its targets, so every command failed with "'Runtime' domain was not found". Commands now go through `Target.sendMessageToTarget` (the page target, followed across navigations) and replies are unwrapped from `Target.dispatchMessageFromTarget`, with a fallback to direct messages on older iOS.
- **iOS DevTools UI did not load:** the pinned Chrome DevTools frontend revision did not exist on appspot (404). It is now a verified revision and can be overridden with `WEBVIEW_LENS_DEVTOOLS_REVISION`.
- **`ios_webkit_debug_proxy` auto-start:** it was started with `-f`, which is `--frontend URL` and needs an argument, so the proxy exited at once. It now starts with its default ports; the hints in `doctor` say the same.
- **iOS `vitals` hung:** WebKit has no `Page.navigate`; navigation is now done in the page (`location.assign`). The CLI also passed the Android forward port (9223) to the iOS driver, which then looked for pages on the wrong port; `vitals` and `dev --logs` now start `ios_webkit_debug_proxy` like `devtools` does.
- **iOS CLS reported 🟢 0.000:** WebKit has no layout-shift entries, so CLS stayed at its initial 0. It is now `n/a` where layout shifts cannot be observed. The docs now say what iOS 26.6 measures: LCP and Event Timing yes, CLS no.
- An iPhone connected over USB and Wi-Fi at once is listed once.
- **iOS `dev` proxy setup is checkable:** the setup page (`http://<mac-ip>:8888/`) links two self-checks: `http://webview-lens.check/` answers **Proxy: OK** only through the proxy, and `https://<remote>/__webview-lens/ok` answers **Interception: OK** only when the CA is trusted. Both also log a line in the terminal. `docs/ios.md` has the flow step by step and a symptom → cause → fix table.
- **Android: the WebView on screen is the one used.** An app keeps the WebViews of screens below the current one alive, all on the same URL; `dev`, `devtools` and `vitals` took the first one listed, often a hidden one. They now prefer the page DevTools reports as attached (on screen).
- README: running several devices at once (checked with an Android phone and an iPhone sharing one dev server and HMR).
- Bypassed requests that fail show the cause (`fetch failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE)`) and, for a stand with a private CA, the fix: `NODE_EXTRA_CA_CERTS`.
- Chromium-only DevTools calls WebKit lacks (`Page.startScreencast`, `CSS.getEnvironmentVariables`, `CSS.getLonghandProperties`, computed-style tracking) are answered with empty results instead of errors.

## [0.3.4] - 2026-11-25

### Added

- Documentation website on GitHub Pages: <https://damilurg.github.io/webview-lens/> (English and Russian, search, Mermaid diagrams, sitemap, per-page canonical and Open Graph tags). Built with VitePress from `README.md`, `docs/` and this changelog by `site/build-content.ts`, deployed by `.github/workflows/pages.yml`.
- `homepage` points to the website.
- Website SEO: `hreflang` links between English and Russian pages, Open Graph image (1200×630, `summary_large_image`), `og:locale`, schema.org `SoftwareApplication` JSON-LD on the home pages, and "Last updated" dates from git history that also feed `lastmod` in `sitemap.xml`.

## [0.3.3] - 2026-11-25

### Fixed

- The npm package page shows the English README again. npm 11 (used since releases moved to Node.js 26) picked `README.ru.md` from the package root, so the Russian README moved to [`docs/ru/README.md`](docs/ru/README.md).

## [0.3.2] - 2026-11-25

### Added

- Requirements table in the README: minimum Node.js, `adb`, Android, Android System WebView, iOS, host OS and browser versions.
- FAQ and comparison with `chrome://inspect`, Safari Web Inspector, `ios_webkit_debug_proxy`, Eruda/vConsole and HTTP proxies; `llms.txt` for AI assistants; search-focused npm description and keywords.

### Changed

- CI tests Node.js 22, 24 and 26; releases are built on Node.js 26. Type definitions follow the minimum supported Node.js (`@types/node` 22), so APIs newer than Node 22 fail the type check.
- `devEngines` requires Node.js 22.18+ for contributing (native `.ts` tests); `.nvmrc` pins 26.

### Fixed

- Android 5–7: the toolbox `ps` (no `-A -o`) is parsed by its header, with a fallback to plain `ps`, so the WebView of the app on screen is found on old phones too.

## [0.3.1] - 2026-11-25

### Added

- Releases are mirrored to GitHub Packages as `@damilurg/webview-lens`; npmjs.com stays the canonical registry.

## [0.3.0] - 2026-11-25

### Added

- **SSR & SSG guide** ([docs/ssr.md](docs/ssr.md), [RU](docs/ru/ssr.md)): request flow, dev / production / static modes and RUM wiring for Next.js, Nuxt, SvelteKit and Angular.
- `dev --forwarded` (config `"forwarded": true`): reverse-proxy mode for SSR servers with `X-Forwarded-Host/Proto/Port`, `Forwarded` and `X-Forwarded-Prefix`, keeping the stand's Origin/Referer (Android and iOS).
- `sveltekit` preset, detected from `@sveltejs/kit`.
- RUM handlers: `allowOrigin` for cross-origin reporting from SSG sites (CORS headers and `OPTIONS` preflight); `corsHeaders` helper.
- RUM client: `isServerRuntime` and `isCrossOriginEndpoint`.

### Changed

- RUM client is SSR-safe: `beaconTransport` and the reporters are no-ops on the server, and `captureGlobalErrors` without a target returns a no-op instead of throwing `ReferenceError: window`.
- Cross-origin beacons are sent as `text/plain` (CORS-safelisted, no preflight).

## [0.2.1] - 2026-11-25

### Changed

- README: npm, CI, release, provenance, Node, types, dependencies, platform and license badges, plus quick links to the docs, npm, changelog and issue tracker.
- CI: `actions/checkout` and `actions/setup-node` updated to v7 (Node 24 runtime); the release workflow publishes without a dependency cache and without persisted git credentials.

## [0.2.0] - 2026-11-25

### Added

- **Framework-agnostic `dev` override:** bundler presets (`--preset auto|next|vite|webpack|nuxt|angular|generic`), subpath mapping (`--remote-base` / `--local-base`), separate HMR port bridging (`--hmr-port` + auto `adb reverse`), `--quiet`, `--bypass`, and SSE non-blocking guard (`--sse fail|continue`).
- **Live device telemetry & multi-device:** `--logs` terminal streaming (`console.*`, uncaught exceptions with 1-based locations, 4xx/5xx & failed network requests), `--serial` / `ANDROID_SERIAL` selection, and `--app` package pinning.
- **Cross-platform iOS WKWebView support (macOS & Windows):** zero-dependency `usbmuxd` discovery, `ios_webkit_debug_proxy` lookup & auto-start (`ensureIwdp`), bidirectional WIP ↔ CDP translator, fixed-address Chrome DevTools UI (`http://localhost:3300`) with RFC 6455 WebSocket bridge, zero-dependency X.509 v3 Root CA / SAN leaf cert generator, `webview-lens cert` with UTF-8 terminal QR code, and selective HTTPS MITM `dev` proxy.
- **Project onboarding:** `webview-lens init` and `webview-lens.config.json` loader (`--config`) with CLI override precedence.
- **Performance & Production RUM:** CI budgets (`--budget`), Android network/CPU throttling (`--throttle`, `--cpu`), `JSHeapUsedSize`, Long Tasks & `performance.mark`, WebKit `n/a` reporting, RUM `:param` route templates, `toNodeHandler`, `detectWebViewEnv`, validated `context` tags, `createTimingReporter` / `createTimingsHandler`, bounded `createRumAggregator` (`p50`/`p75`/`p95`) and Prometheus `/metrics` (`toPrometheusText`, `createMetricsHandler`).
- **Quality & Standards:** zero-dependency hot-path benchmark suite (`npm run bench`), RFC 5280/5480/5758 / RFC 6455 / ISO/IEC 18004 / RFC 9110 conformance tests, and automated architectural invariants (`0 runtime deps`, early-return `0 else` in `src/`, Edge-safe `rum/`).

### Security & robustness

- The iOS MITM proxy serves only loopback, private, link-local and CGNAT clients by default (`allowClient` option), so it is no longer an open proxy on a public interface.
- CLI flags go through the same validation as `webview-lens.config.json`; invalid flags, `--runs`, `--interact` and `--remote` fail with a one-line error instead of a stack trace.
- iOS MITM proxy: plain `http://` requests from the iPhone are forwarded instead of answered with the CA landing page; `close()` no longer hangs on keep-alive sockets; WebSocket HMR works with an `https://` local dev server.
- iOS DevTools bridge: the reply to the bridge's own `Console.enable` no longer reaches Chrome DevTools; client buffering is capped; console events carry CDP `timestamp` and the main-world `executionContextId`.
- `dev` WebSocket bridge: malformed binding payloads are ignored, and the page can only open sockets to the stand origin and configured HMR ports.
- CDP client: malformed frames or a throwing listener no longer crash the process; `/json/*` probes and the local server probe time out after 5 s.
- `toNodeHandler` answers 500 instead of an unhandled rejection when the callback throws or the `Host` header is malformed.

## [0.1.0] - Initial release

- Android WebView CDP override, fixed DevTools link, lab Web Vitals, and minimal RUM client/server handlers.
