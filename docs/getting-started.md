# Getting Started

From `npm install` to DevTools, your local dev server and Web Vitals inside a real app, on Android
and iOS. Each step says what you should see, so you know where you are.

## 1. Install

```bash
npm i -D webview-lens     # Node.js 22.4+; nothing else is installed with it
npx webview-lens init     # writes webview-lens.config.json for your bundler (optional)
```

### ES modules and TypeScript

The package is ES modules only, with its own type declarations for every entry point (`webview-lens`,
`/rum`, `/rum/server`, `/viewport`); there is no `@types/webview-lens` to install.

| Your project                                       | What to use                                                                                                                      |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| ES modules (`"type": "module"`, `.mjs`, a bundler) | `import { … } from 'webview-lens'`                                                                                               |
| CommonJS on Node 22.12+                            | `require('webview-lens')` works (Node loads ES modules from `require`)                                                           |
| CommonJS on Node 22.4–22.11                        | `await import('webview-lens')`, or Node 22.12+                                                                                   |
| TypeScript                                         | `"module": "nodenext"` (or `"moduleResolution": "bundler"`); in a CommonJS project TypeScript 5.8+, older versions report TS1479 |

The browser entry points (`/rum`, `/viewport`) need only the DOM types; `/rum/server` needs no
`@types/node` either. Checked against the published 0.4.0 with `strict` and without `skipLibCheck`.

## 2. Make the app's WebView debuggable (test builds)

| Stack                     | Android                                                     | iOS (16.4+)                                                             |
| ------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| Native (Kotlin / Swift)   | `WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)` | `webView.isInspectable = true`                                          |
| Flutter `webview_flutter` | `AndroidWebViewController.enableDebugging(true)`            | `(controller.platform as WebKitWebViewController).setInspectable(true)` |
| React Native WebView      | `webviewDebuggingEnabled` prop                              | `webviewDebuggingEnabled` prop                                          |
| Capacitor / Cordova       | on in debug builds                                          | on in debug builds                                                      |

Without this, the WebView does not show up anywhere; `doctor` says so.

Whole apps to run and copy from: [Capacitor](../examples/capacitor/README.md) and
[React Native](../examples/react-native/README.md).

## 3. Android

1. Phone: **Settings → About → tap Build number 7 times**, then **Developer options → USB debugging** on.
   Xiaomi / MIUI also needs **Install via USB** and **USB debugging (Security settings)**.
2. Connect the cable, allow the computer on the phone, open the app's WebView screen.
3. Check:

```bash
npx webview-lens doctor
```

You should see `✓ phone connected`, `✓ app on screen: <your package>` and `✓ debuggable WebViews: …`.
`adb` is found on its own (Android SDK, `ANDROID_HOME`, `PATH`, `~/Downloads`); set `ADB` if it is elsewhere.

4. Use it:

```bash
npx webview-lens devtools --logs                                  # DevTools at http://localhost:3300
npx webview-lens dev http://localhost:5173 --remote https://stand.example.com
npx webview-lens vitals / /catalog --runs 3 --budget lcp=2500
```

`dev` keeps the WebView on the stand's HTTPS origin and answers its requests from your dev server:
the page shows your local code, with the stand's cookies and the real native bridge.

### The local server is on another computer

A server on this computer gets the stand's cookies and tokens, so the person in the app stays signed in. A server at an
address of another computer (`dev http://192.168.1.20:3000`, a virtual machine, WSL or a container by an address of its own)
gets the requests without them: no `Cookie`, `Authorization`, `X-Api-Key` and other headers with a token. Its pages open
as for a visitor who is not signed in, and the terminal says why. When you trust that computer and the network between:

```bash
npx webview-lens dev http://192.168.1.20:3000 --remote https://stand.example.com --allow-credentials
```

- This computer is `localhost`, `127.0.0.1`, `0.0.0.0`, any address it has on the network now, and a name that leads only to
  these. What is on another computer behind `localhost` (an SSH tunnel, a published port of a container) counts as this one.
- Over `http://` everybody on the way there can read a cookie. An SSH tunnel to `localhost` needs no flag and is encrypted.
- Only headers are held back. What the page itself puts into an address or a form goes to your server, as it always did.
- It is a flag and not a key of `webview-lens.config.json`: a config that came with a project must not decide this. In
  `startOverride` and `startIosMitmProxy` it is `allowCredentials: true`.
- `emulate`, `audit`, `vitals` and the reports never get them, and do not take the flag.

Covered by tests with stand-ins for the phone; not yet checked on a phone.

### Without a cable (Android 11+)

The phone and the computer must be on the same Wi-Fi. Pair a phone once:

1. On the phone: **Settings → Developer options → Wireless debugging** on, tap it, then **Pair device with
   pairing code**. Leave the dialog with the address and the code open.
2. On the computer:

```bash
npx webview-lens pair android                       # finds the phone, asks for the code
npx webview-lens pair android 192.168.1.86:37099    # the address from the dialog, when it is not found
```

You should see `✓ Connected over Wi-Fi: <model>`. The other commands then work as over a cable. The code is typed
when asked and is not shown; as an argument it is refused, because it would stay in the shell history. It is not
written to `--log-file` either. Needs platform-tools 30 or newer.

`npx webview-lens devices` lists every phone the computer sees, Android and iPhone, by cable or Wi-Fi, with what to
do about one that cannot be used, and the id for `--serial`. A phone on a cable and on Wi-Fi at once counts as two:
unplug the cable or pass `--serial`. When something fails: [Wi-Fi pairing](troubleshooting.md#pair-android-does-not-connect-over-wi-fi).

Your code without a cable, also after the network drops:

```bash
npx webview-lens dev http://localhost:5173 --remote https://stand.example.com --transport wifi
```

`--transport wifi` takes the phone on Wi-Fi even when it hangs on a cable too, and notices when the network drops:
adb itself can go on listing a phone that is gone. It then connects the same phone again, also when its address or
port has changed, and loads the page anew, so the edits made meanwhile are there. What was typed into the page is
lost with that. A drop of a few seconds changes nothing. More: [the Wi-Fi connection drops](troubleshooting.md#the-wi-fi-connection-to-the-phone-drops-during-dev).

All of this is covered by tests with a stand-in for adb; not yet checked on a phone.

## 4. iOS (macOS and Windows)

1. Computer: `ios_webkit_debug_proxy` (`brew install ios-webkit-debug-proxy`, or Scoop on Windows) and, on
   Windows, Apple Devices or iTunes. webview-lens starts the proxy itself. [Windows](ios.md#windows-not-checked-with-an-iphone-yet) and
   [Linux](ios.md#linux-not-checked-with-an-iphone-yet) are not checked with an iPhone yet.
2. iPhone: **Settings → Safari → Advanced → Web Inspector** on. Connect the cable, tap **Trust**.
3. Check and use:

```bash
npx webview-lens doctor --platform ios
npx webview-lens devtools --platform ios --logs                   # Chrome DevTools for the WKWebView
npx webview-lens vitals / --platform ios
```

4. Local dev server inside the iOS app goes through a Wi-Fi proxy on your computer:
   `npx webview-lens dev http://localhost:5173 --platform ios --remote https://stand.example.com`, then
   press `y` when the terminal asks about the phone, and follow the eight steps in [iOS setup](ios.md#how-the-proxy-flow-works-step-by-step) (the proxy checks
   itself: **Proxy: OK**, **Interception: OK**).

With several devices at once, run one `webview-lens` per device: see the README.

### Without an iPhone: the page in WebKit

For a first look at a page there is `emulate`, on macOS, Windows and Linux. It opens a window with the WebKit that
[Playwright](https://playwright.dev) brings. Playwright is not installed with webview-lens, and only `audit`
needs it as well. Once, in the project folder:

```bash
npm install --save-dev playwright     # 1.50 or a newer 1.x
npx playwright install webkit         # downloads the browser
```

```bash
npx webview-lens emulate ios http://localhost:5173
npx webview-lens emulate ios http://localhost:5173 --device iphone-17-pro-max
```

The page gets the size, pixels, touch and user agent of the iPhone: `iphone-16e`, `iphone-16`, `iphone-16-pro` (the
default), `iphone-17` or `iphone-17-pro-max`. Each start is without the cookies and storage of your browsers. The
window closed or Ctrl+C ends the command.

The command waits for a local server that is not up yet, or starts it (`--cmd "npm run dev"`). Hot reload, redirects
and a test sign-in work as in any browser. When the page takes the window to another site, the terminal says which.

#### The page at the address of your stand

Some code asks where it is: the API address, the sign-in, `Secure` cookies. With `--remote` the window shows the
stand's address and the local server answers, as with `dev` on a phone. Needs Playwright 1.60 or newer:

```bash
npx webview-lens emulate ios http://localhost:5173 --remote https://stand.example.com
```

- Every request to that origin goes to the local server, hot reload included. No proxy, certificate or port is
  opened, and the stand is not asked. Other addresses (a CDN, an API on another host) are asked as usual.
- The window starts without cookies, so your sessions on the real stand are not in it. The local server gets the
  cookies of the stand's host, which only it and its page can set. One of the whole domain (`Domain=example.com`) is
  passed on only as the local server set it, since another site opened in this window can set one too.
- `remote`, `remoteBase`, `localBase`, `hmrPorts`, `quiet` and `forwarded` of the config count here too. `--bypass` does
  not: nothing goes to the stand.

What does not work with `--remote`, and does at the local address without it:

- `text/event-stream` and answers that come in parts: an event stream is refused, the rest arrives whole.
- Service workers are off. A WebSocket that a worker opens is not routed and goes to the real stand, without your
  sessions: Vite does this while it waits for a server that was started again.
- A fetch or an image that is redirected to another origin is refused, and so is a form answered with 307 or 308. After a
  redirect, `response.url` of a fetch is the first address.
- A sign-in on another site that comes back by a redirect reaches the real stand, not the local server: Playwright
  cannot route it. The terminal says so.

Each refusal is a line in the terminal.

**This is not an iPhone and not the iOS Simulator.** The size and the user agent are those of Mobile Safari, not of a
WKWebView in an app. There is no app, no native bridge, no iOS keyboard, no safe areas, and WebKit built for a
computer has other bugs than the one in iOS. A layout that is broken here is worth fixing; one that looks right here
still has to be checked on a phone. DevTools, `--logs`, `vitals` and `keyboard` do not work with this window.
What a keyboard would cover, `audit keyboard` checks with a simulated one: [Recipes](recipes.md#without-a-phone-webview-lens-audit-keyboard).

Run on a Mac with WebKit 27.2 of Playwright 1.66.1, without `--remote`; on Windows and Linux covered by tests with a
stand-in only. `--remote` is covered by tests with a stand-in and by runs with the real Vite and Next.js servers, not yet
with a real WebKit.

## 5. Environment variables

| Variable                           | What it sets                                                   | Default                                |
| ---------------------------------- | -------------------------------------------------------------- | -------------------------------------- |
| `ADB`                              | path to `adb`                                                  | found in the Android SDK, PATH…        |
| `ANDROID_HOME`, `ANDROID_SDK_ROOT` | Android SDK location (for `adb`)                               | `~/Library/Android/sdk` and others     |
| `ANDROID_SERIAL`                   | which Android phone, when several are connected (`--serial`)   | the only one                           |
| `DEVTOOLS_PORT`                    | local port forwarded to the WebView DevTools socket (`--port`) | `9223`                                 |
| `DEVTOOLS_LINK_PORT`               | fixed DevTools address (`--link-port`)                         | `3300`                                 |
| `LOCAL_URL`                        | local dev server for `dev`, `emulate` and `audit`              | `http://localhost:3000`                |
| `IWDP`, `IOS_WEBKIT_DEBUG_PROXY`   | path to `ios_webkit_debug_proxy`                               | PATH, Homebrew, Scoop                  |
| `DEVTOOLS_FRONTEND_ORIGIN`         | mirror of the Chrome DevTools frontend (corporate networks)    | `chrome-devtools-frontend.appspot.com` |
| `WEBVIEW_LENS_DEVTOOLS_REVISION`   | DevTools frontend revision for iOS                             | a verified revision                    |
| `WEBVIEW_LENS_DEBUG=1`             | what webview-lens itself does, on stderr (`--verbose`)         | off                                    |
| `WEBVIEW_LENS_LOG_FILE`            | the same as JSON Lines in a file (`--log-file`)                | off                                    |
| `NODE_EXTRA_CA_CERTS`              | trust a stand with a private CA for `--bypass` requests (Node) | system CAs                             |

## 6. Project config (`webview-lens.config.json`)

Flags override it. Every key is optional and validated on start.

```json
{
    "platform": "auto",
    "preset": "vite",
    "local": "http://localhost:5173",
    "remote": "https://stand.example.com",
    "cmd": "npm run dev",
    "bypass": ["/api"],
    "logs": true,
    "app": "com.example.app.debug",
    "budget": "lcp=2500,cls=0.1"
}
```

This budget has CLS, which an iPhone does not measure, and neither does the WebKit of `audit`. Neither command takes that for a pass, so give another one there:
`npx webview-lens vitals --platform ios --budget lcp=2500`.

## 7. When something does not work

1. `npx webview-lens doctor` (add `--platform ios` for iOS): the first ✗ line is the problem.
   For scripts and coding agents: `doctor --json`, `vitals --json` and `devices --json` print one JSON document on
   stdout (progress goes to stderr); `ok` says whether every check or budget passed, or a phone can be used.
   `doctor` exits with 1 when something blocks the connection, with and without `--json`. On an iPhone whose page was
   found, what can still fail concerns `dev` over Wi-Fi only: `ok` is `false` then, and the code is 0.
   `doctor` does not start `ios_webkit_debug_proxy`, and without it no iPhone page is found: start it first.
   Page addresses come without the query string.
2. Add `--verbose` to any command: every adb call, port forward, socket and proxy decision on stderr.
   `--log-file run.jsonl` keeps it as a file for a bug report.
3. iOS proxy: the [symptom → cause → fix table](ios.md#when-it-does-not-work).

## 8. Coding agents (MCP)

`webview-lens mcp` lets a coding agent work with the page on the phone itself: read its console and
elements, take a picture, reload it after a fix. For Claude Code, in the project folder:

```bash
claude mcp add webview-lens -- npx webview-lens mcp
```

Settings for Cursor and Codex, how to work with it, what each tool gives and what to keep safe:
[Coding agents](agents.md).

Next: [Recipes](recipes.md) for keyboards, safe areas, signing the WebView in, the native bridge and
scripting webview-lens from your own code.
