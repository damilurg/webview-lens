# WebView problems and fixes

What goes wrong with a web page inside an Android WebView or an iOS WKWebView, why, and how to fix
it, with or without webview-lens. Each fix was checked on a real phone unless it says otherwise
([how](verification.md)).

## The WebView does not show up in `chrome://inspect`

Android lists only WebViews whose app turned debugging on. In the debug build:

| App                  | Switch                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------- |
| Android (Kotlin)     | `WebView.setWebContentsDebuggingEnabled(true)`                                          |
| Capacitor            | `webContentsDebuggingEnabled: true` in `capacitor.config`                               |
| React Native WebView | `webviewDebuggingEnabled` prop                                                          |
| Flutter              | `AndroidWebViewController.enableDebugging(true)`                                        |
| iOS 16.4+ (any)      | `webView.isInspectable = true`; Flutter: `WebKitWebViewController.setInspectable(true)` |

Then the phone needs USB debugging on, the screen unlocked and the app on the screen with the
WebView. `npx webview-lens doctor` checks each of these and prints the first one that fails.

## Before sharing a bug report

In terminal output, `doctor` keeps the origin and path of HTTP(S) pages, including in checks
that quote a page address. Other addresses appear as `(URL hidden)`. The iOS `devtools`
readiness message omits the page title and address.

In `--log-file`, CDP socket open and close messages omit credentials, queries and fragments.
Paths can still identify a user. Review the whole file, `--verbose`, custom log destinations
and the page console (`--logs`) separately. These output changes are covered by tests only.

## The server launched by `dev --cmd` exits before it is ready

Check the `[server]` lines for the exit code or signal. The readiness check stops on startup
failure. Ctrl+C also requests shutdown of the child during startup. A server that was already
running remains untouched. The startup message omits the command, but the child's own output
is passed through. Covered by tests only.

## DevTools disconnects every time the app restarts

The `chrome://inspect` link points at one WebView instance; a restart creates a new one and the old
tab goes dead. `npx webview-lens devtools` serves Chrome DevTools at `http://localhost:3300`, an address that does
not change. When the app restarts, the tab says the debugging connection was closed: click
**Reconnect DevTools** and the same tab attaches to the new page (reloading the tab works too). When the app keeps
several WebViews alive (an earlier screen in the stack), it follows the one on the screen.

## Debug an iOS WKWebView on Windows

Safari's Web Inspector runs only on a Mac. `npx webview-lens devtools --platform ios` is written for Windows
as well as macOS, but on Windows [nobody has checked it with an iPhone yet](ios.md#windows-not-checked-with-an-iphone-yet): it finds the iPhone over USB (`usbmuxd`, from Apple Devices or iTunes on Windows), starts
`ios_webkit_debug_proxy` and translates the WebKit Inspector Protocol to Chrome DevTools, which opens
at `http://localhost:3300`. The app must set `webView.isInspectable = true` (iOS 16.4+), and Settings
→ Safari → Advanced → Web Inspector must be on. Step by step: [iOS on macOS and Windows](ios.md).

Linux has not been checked with an iPhone either: [what is known, and how to try](ios.md#linux-not-checked-with-an-iphone-yet).

## Load your localhost dev server inside the app

Pointing the app at `http://10.0.2.2:3000` or your Mac's IP breaks what you want to test: cleartext
is blocked (`ERR_CLEARTEXT_NOT_PERMITTED`), the session cookie belongs to the real domain, and CSP,
OAuth callbacks and the native bridge expect the real HTTPS origin.

`npx webview-lens dev http://localhost:3000` keeps the app on its real HTTPS address and answers its
requests from your dev server, with hot reload. On Android it uses the DevTools protocol, no app
changes; on iOS a proxy that intercepts only your host (the iPhone trusts a local CA once). Requests
you list with `--bypass /api` still go to the real backend. Server-rendered apps (Next.js, Nuxt,
SvelteKit, Angular) need `--forwarded` and a setting or two: [SSR and SSG](ssr.md).

## `dev` does not change the page of a Capacitor or Cordova app

`dev` says `Override on`, but no `200 GET /` follows and the app shows its own page. Such an app answers
`https://localhost` itself, from the files packed into it, before the request can reach webview-lens.

Capacitor: install the development build with the same address left to the network, then run `dev`:

```bash
npx cap run android --url https://localhost
npx webview-lens dev http://localhost:5173 --remote https://localhost
```

The [Capacitor example](../examples/capacitor/README.md) has all of it, Capacitor 8 and older included. Cordova has no
such switch that we know of; `devtools`, `--logs` and `vitals` work with its own files. This follows the source code of
Capacitor, Cordova and Chromium, not yet checked on a phone.

## See the WebView's `console.log` in the terminal

Add `--logs` to `dev` or `devtools`: console messages with their source location, uncaught
exceptions and requests that failed or returned 4xx/5xx are printed as they happen. To feed them to
your own tooling as JSON lines, see [Recipes](recipes.md#page-logs-as-json-lines-for-your-tooling-checked-on-android).

## The phone cannot reach your computer: keep them on one network

What goes over the cable and what over Wi-Fi:

| What                                                                                    | Android                                                                                | iPhone                                                                                      |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `devtools`, `--logs`, `vitals`, `keyboard`, `doctor`                                    | USB, or Wi-Fi after `pair android` (`adb`)                                             | USB (`usbmuxd`)                                                                             |
| `dev`: the page from your local server                                                  | The same: the requests are answered over CDP, the phone needs no route to the computer | **Wi-Fi**: the iPhone sends its traffic to the proxy on the computer (`<computer-ip>:8888`) |
| A server on the computer that the app opens by its address (`https://192.168.x.x:8443`) | Wi-Fi (or `adb reverse` and `localhost`)                                               | Wi-Fi                                                                                       |

So for iOS `dev`, and for any app that opens your computer by its IP, the phone and the computer must
be on the same network, and that network must let devices reach each other. When they cannot, the
WebView stays blank or "loading" and the app's own requests time out or fail (`SocketException` in
Flutter), while debugging over USB keeps working, which makes it look like the page is broken.

| Cause                                                              | How it shows                                                                                                          | Fix                                                                                                                     |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| The phone is on another Wi-Fi or on cellular                       | `dev` prints "No device has connected to the proxy at … in 30 s"                                                      | Settings → Wi-Fi: the computer's network                                                                                |
| A guest, office or hotspot network that isolates devices           | the same network name, still no connection; Safari on the phone cannot open `http://<computer-ip>:8888/`              | a network without client isolation (a home router), or ask for it to be turned off                                      |
| The computer's address changed (another network, a new DHCP lease) | `dev` prints "This computer's network address changed: A → B"; `doctor --platform ios` flags a page that still uses A | Configure Proxy → Server B; the new address in the app; a server certificate of your stand issued for A needs a new one |
| A VPN on the phone                                                 | the traffic goes into the tunnel                                                                                      | turn it off while testing                                                                                               |
| A firewall on the computer                                         | Safari on the phone cannot open `http://<computer-ip>:8888/`                                                          | allow incoming connections for Node                                                                                     |

`npx webview-lens doctor --platform ios` prints the computer's local address and every app page that
points at a local IP which is not this computer. Met on the test iPhone: the computer moved from
192.168.94.216 to 192.168.86.130 while the app kept the old address; the WebView hung on "loading" and
the native sign-in failed with `SocketException`, with USB debugging working all along.

## `pair android` does not connect over Wi-Fi

`npx webview-lens pair android` pairs an Android 11+ phone by the code it shows
([Getting started](getting-started.md#without-a-cable-android-11)).

| It says                                          | Why                                                                                                            | Fix                                                                                                                                                               |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "No phone with an open pairing dialog …"         | the network blocks the search (mDNS), common in offices, or the dialog is closed                               | pass the address from the dialog: `pair android 192.168.1.86:37099`                                                                                               |
| "No answer at …"                                 | another Wi-Fi, a network that isolates devices, a VPN, or the port is old: the dialog gets a new one each time | the same network without client isolation; the address the dialog shows now. On macOS, allow the terminal in System Settings → Privacy & Security → Local Network |
| "The pairing code did not match …"               | a typing mistake, or the dialog was closed                                                                     | open the dialog again: the code and the port are new                                                                                                              |
| "Not paired: a wrong pairing code, or no answer" | platform-tools 34.0.5 and newer do not say which of the two it was                                             | check both rows above                                                                                                                                             |
| "Paired, but the phone did not connect"          | the phone did not announce its connection address, which is not the pairing one                                | `adb connect` with "IP address & Port" from the Wireless debugging screen                                                                                         |
| "This adb cannot pair over Wi-Fi"                | platform-tools older than 30                                                                                   | update platform-tools, then `adb kill-server`                                                                                                                     |

The phone can turn Wireless debugging off when it changes networks or restarts, and the port changes when it is
turned on again. Pairing stays: turn Wireless debugging on again, and `npx webview-lens devices` shows when the phone is back.

## The Wi-Fi connection to the phone drops during `dev`

Start `dev` with `--transport wifi` (Android). Without it nothing may happen at all: adb goes on listing a phone
that left the network, and the page waits for answers that do not come.

| It says                                          | What happens                                                                      | What to do                                                                                                                                                                                                                                                                 |
| ------------------------------------------------ | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "The Wi-Fi connection to the phone is lost …"    | the phone gave no answer for about 12 seconds; `dev` looks for it every 2 seconds | nothing: when it is back, the page loads again with the current code                                                                                                                                                                                                       |
| "The phone does not answer yet …"                | 15 seconds without the phone                                                      | wake the phone, check its Wi-Fi and Wireless debugging. If Wireless debugging was off and on, the port is new; where the network blocks the search (mDNS), run `adb connect` with "IP address & Port" from the Wireless debugging screen: `dev` takes the phone from there |
| "Several phones over Wi-Fi …"                    | `dev` does not guess                                                              | `--serial` with the address, or with the id the phone has on a cable                                                                                                                                                                                                       |
| "This connection is not encrypted (adb tcpip) …" | the phone was connected with `adb tcpip`, not with Wireless debugging             | `npx webview-lens pair android`: that connection is encrypted                                                                                                                                                                                                              |

While the phone is away its page is not served by your computer: what it asks for then may go to the stand.

## A command waits for a phone while another one is connected

"Waiting for phone "R5CR30ABCDE", which this command started with …": `dev` on Android, `devtools`, `keyboard` and `mcp`
stay with the phone they found first, so that the stand's cookies and your local page do not go to another one by accident.
Connect that phone again, by cable or over Wi-Fi, and the command goes on by itself. To work with the other phone, stop
the command and start it again; for both at once, see [several devices](../README.md#several-devices-at-once).

For `mcp`, stopping the command means restarting the server in your agent
([more](agents.md#flags-and-several-phones)).

`vitals` takes the phone that is connected when it starts, or the one in `--serial`. Covered by tests only, not yet
checked on a phone.

## A command says that the page or the phone did not answer

"The page did not answer in …" or "DevTools of the page did not answer in …": the connection is there and the page is
silent. Usually the app is in the background, where Android freezes it, or the phone is locked. Bring the app to the
front: the command tries again by itself, every few seconds.

In every command, an adb call that gets no answer is stopped after 15 seconds at most (pairing: 30), with
"adb did not answer in …". Meanwhile the command goes on working: the DevTools address opens, and Ctrl+C does not wait
for that call.

## The same console lines again, marked `(earlier)`

When an inspector attaches, WebKit and Chrome resend the messages already in the page's console.
webview-lens prints them with `(earlier)`, so a second session, or a script run twice, does not look
as if the page logged them again. `earlier: 'skip'` in `attachTelemetry` drops them.

## Only one debugger at a time on an iOS page

WebKit lets one inspector attach to a WKWebView page. A second one (Safari Web Inspector, another
`webview-lens devtools`, a script with `connectInspector`) takes the page over, and the first one stops
getting events without an error. Close the other one; run one webview-lens command per page.

When an app keeps an earlier screen with its own WebView alive, the hidden one has its JavaScript
suspended (the DOM still answers, scripts do not); so does every page while the iPhone is locked.
`devtools`, `dev --logs` and `keyboard` pick the WebView on screen; a page that does not answer in 5 s
is reported ("did not answer in 5 s: the iPhone locked, a WebView behind another screen…"). Turn
Auto-Lock off while debugging.

In the Chrome DevTools Console for an iOS page, top-level `await` works (`await fetch('/')`), and a
command's value is its last statement's. A statement block last (`for (…) { … } x`) gives
`undefined`; end it with `; x`.

## The keyboard covers the input in a WebView

Android with `adjustResize` shrinks the WebView; iOS WKWebView keeps its size and only the visible
area shrinks, so a `position: fixed; bottom: 0` bar and the last fields end up under the keyboard.
`100vh` follows neither.

`webview-lens/viewport` measures it and sets CSS variables: `bottom: var(--wl-keyboard-inset)` for
fixed bars, `padding-bottom: var(--wl-scroll-room)` so the last fields can scroll above the keyboard,
and `keepFocusedInputVisible()` scrolls the focused field above the keyboard and any fixed bar. In
Flutter on iOS, also let WKWebView handle the keyboard. Code for the web side, Kotlin, Flutter and
Swift: [Recipes](recipes.md#keyboard-covers-the-input-or-the-bottom-bar). To see what the keyboard
does on your phone: `npx webview-lens keyboard --overlay`.

## `100vh` is wrong inside a WebView

`100vh` is the largest viewport, not the one the user sees, and it does not change with the keyboard.
Use `100dvh` where supported, or `var(--wl-viewport-height)` from `webview-lens/viewport`, which
follows the visible area on Android and iOS.

## iOS zooms in when an input gets focus

WKWebView and Safari zoom into fields with a font smaller than 16px. Keep inputs at 16px or more
([Recipes](recipes.md#ios-zooms-in-when-an-input-gets-focus)).

## Measure Core Web Vitals inside the app

Lighthouse on desktop Chrome measures a different browser on a different machine. `npx webview-lens
vitals / /catalog --runs 5` opens each screen in the app's WebView on the phone and reports the
median LCP, FCP, CLS, INP and TTFB, long tasks and JS heap, in a Markdown report. `--budget
lcp=2500,cls=0.1` exits with code 1 when a budget is exceeded, for CI. On Android, `--throttle` and
`--cpu` emulate a slow network and device. On iOS, CLS is `n/a`: WebKit reports no layout shifts.

When a metric of the budget has no value on this phone, `vitals` says `not measured` and exits with code 1. For a job on an
iPhone leave CLS out: `--platform ios --budget lcp=2500`. The flag wins over `"budget"` of the config. INP needs
`--interact`.

Markdown numbers screens in input order (`Screen 1`, `Screen 2`, …). It shows only common LCP
tags from a fixed list and counts of custom marks. The site origin and device description remain.
The terminal can show paths. `vitals --json` and the Node result retain the paths, LCP labels and
mark details. Review these before sharing. The Markdown changes are covered by tests only.

## Web Vitals of real users of a WebView app

Analytics usually cannot tell a WebView from a browser. `webview-lens/rum` reports Web Vitals,
custom timings and JS errors with `env: android-webview | ios-wkwebview | browser`, and
`webview-lens/rum/server` aggregates them into p50/p75/p95 with a Prometheus `/metrics` endpoint, in
any runtime with the Fetch API (Node, Edge, Bun, Deno, Workers). [RUM and Prometheus](rum.md).

## The server-rendered page builds URLs for localhost

Under `webview-lens dev` the request reaches your SSR server from `localhost`. With `--forwarded`
it also gets `X-Forwarded-Host`, `X-Forwarded-Proto` and `Forwarded` for the real address, so
absolute URLs, canonical links and OAuth callbacks point at the right place. Next.js, Nuxt, SvelteKit
and Angular each read them differently: [SSR and SSG](ssr.md).

## The app shows old HTML after a deploy

A prerendered page served without `Cache-Control` but with `Last-Modified` is cached by the WebView
heuristically, so the app can keep showing the previous build. Send `Cache-Control: no-cache` for
HTML ([SSR and SSG](ssr.md)).

## Does it work with Capacitor, Cordova, Ionic, React Native or Flutter?

Yes. They all render in Android WebView and iOS WKWebView; the debug build has to allow WebView
debugging (see the first section). It was checked with a Kotlin app and a Flutter app. For
[Capacitor](../examples/capacitor/README.md) and [React Native](../examples/react-native/README.md) there are example
apps, not yet checked on a phone. `dev` needs one more step where the app serves its page itself:
[Capacitor and Cordova](#dev-does-not-change-the-page-of-a-capacitor-or-cordova-app).
