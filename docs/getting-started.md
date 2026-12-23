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

## 4. iOS (macOS and Windows)

1. Computer: `ios_webkit_debug_proxy` (`brew install ios-webkit-debug-proxy`, or Scoop on Windows) and, on
   Windows, Apple Devices or iTunes. webview-lens starts the proxy itself.
2. iPhone: **Settings → Safari → Advanced → Web Inspector** on. Connect the cable, tap **Trust**.
3. Check and use:

```bash
npx webview-lens doctor --platform ios
npx webview-lens devtools --platform ios --logs                   # Chrome DevTools for the WKWebView
npx webview-lens vitals / --platform ios
```

4. Local dev server inside the iOS app goes through a Wi-Fi proxy on your computer:
   `npx webview-lens dev http://localhost:5173 --platform ios --remote https://stand.example.com`, then
   follow the eight steps in [iOS setup](ios.md#how-the-proxy-flow-works-step-by-step) (the proxy checks
   itself: **Proxy: OK**, **Interception: OK**).

With several devices at once, run one `webview-lens` per device: see the README.

## 5. Environment variables

| Variable                           | What it sets                                                   | Default                                |
| ---------------------------------- | -------------------------------------------------------------- | -------------------------------------- |
| `ADB`                              | path to `adb`                                                  | found in the Android SDK, PATH…        |
| `ANDROID_HOME`, `ANDROID_SDK_ROOT` | Android SDK location (for `adb`)                               | `~/Library/Android/sdk` and others     |
| `ANDROID_SERIAL`                   | which Android phone, when several are connected (`--serial`)   | the only one                           |
| `DEVTOOLS_PORT`                    | local port forwarded to the WebView DevTools socket (`--port`) | `9223`                                 |
| `DEVTOOLS_LINK_PORT`               | fixed DevTools address (`--link-port`)                         | `3300`                                 |
| `LOCAL_URL`                        | local dev server for `dev`                                     | `http://localhost:3000`                |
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

## 7. When something does not work

1. `npx webview-lens doctor` (add `--platform ios` for iOS): the first ✗ line is the problem.
   For scripts and coding agents: `doctor --json` and `vitals --json` print one JSON document on stdout
   (progress goes to stderr); `ok` says whether every check or budget passed. `doctor` exits with 0 even
   when a check fails, so read `ok`. Page addresses come without the query string.
2. Add `--verbose` to any command: every adb call, port forward, socket and proxy decision on stderr.
   `--log-file run.jsonl` keeps it as a file for a bug report.
3. iOS proxy: the [symptom → cause → fix table](ios.md#when-it-does-not-work).

## 8. Coding agents (MCP)

`webview-lens mcp` lets an agent check the phone itself. Add it to the agent's MCP configuration:

```json
{
    "mcpServers": {
        "webview-lens": {
            "command": "npx",
            "args": ["webview-lens", "mcp", "--platform", "android"]
        }
    }
}
```

Six tools; all but `reload` only read. `doctor` says what blocks the connection, `list_pages` lists the app's WebView
pages (addresses without the query string), `read_logs` gives the console, uncaught exceptions and
failed requests of the page on screen. Its first call returns what the console still holds, each next
call what came since the previous one. Tokens, cookies, `Authorization` values and address queries
(of relative addresses too: `/login?ticket=…`, `#access_token=…`) are replaced by `[redacted]` before
they reach the agent, also in JSON kept as a string inside other JSON; an object under such a name
(`"tokens":{…}`) goes as a whole. So do PINs, one-time codes, passphrases and card numbers with their CVV under
names such as `userPin`, `otp_code`, `cvc2` or `cardNumber`, in the square brackets of a form body too
(`user[password]=…`). Secrets are found by their names and shape, so one without a telling name
(`/reset/…`, `code: 1234`) stays: use a test account.

`read_dom` gives the elements of the page on screen as indented HTML: attributes, visible text and open
shadow roots. On a long page the agent asks for one part with a CSS `selector`. Form values, text in
`contenteditable` editors, inline scripts and event handlers never reach the agent (an empty field reads
`value=""`), nor do comments and the content of an `<iframe>`; values that look like keys are cut too.
The rest of the text on the screen is sent as it is: names, balances and one-time codes included, and a
short code or key with no name next to it cannot be told from a word. Use test accounts.

`screenshot` gives a picture of the visible part of the page, without the native parts of the app and the
keyboard. **A picture cannot be redacted:** whatever the page shows is in it, names, balances and one-time
codes included, so here a test account matters most. What was typed stays private: for the moment of the
picture, text in fields and `contenteditable` editors turns into dots and every `<iframe>` (a payment form,
for example) is left blank; the phone may flicker once. The same text repeated elsewhere on the page (a card
preview, a summary) stays readable. The answer says how many were covered
(`coveredFields`, `hiddenFrames`). If the page changed meanwhile and a field could be readable, the agent
gets no picture and is asked to try again. A page behind another screen or on a locked phone is not
pictured.

`reload` loads the page again without its cache and answers when it has loaded, so the agent can check a
fix: `reload`, then `read_logs` or `screenshot`. What was typed on the page is lost. A page that was opened
by sending a form may send it again, so do not let an agent reload in the middle of a payment or a sign-in.
MCP clients that ask before a tool changes something can ask before this one.

### Letting the agent run JavaScript

`run_js` runs the agent's own code on the page. It is off: without `--allow-js` at the start the server does
not list it and refuses the call. `webview-lens.config.json` cannot turn it on, only the command line can, so
the `args` of your MCP configuration show whether it is on:

```json
"args": ["webview-lens", "mcp", "--platform", "android", "--allow-js"]
```

**What you allow.** The code runs as the signed-in user of the app. It can read cookies that scripts can see,
`localStorage` and what is typed in fields, send requests in the user's name, press buttons, pay, and call
the app's native bridge. A text on the page, in a log or in a file may talk the agent into doing that. Turn
the flag on for a stand and a test account, and leave it out when you do not need it. The tool is marked as
one that changes the page, so keep your MCP client asking before each call.

The agent passes an expression (promises are awaited) or statements that end with `return`, and gets the
value as JSON, or the error the code threw. The code runs once. The answer waits 10 seconds at most; code
that takes longer goes on running on the page, and an endless loop freezes the page until the app opens it
again. A value longer than 40,000 characters is cut, one over a million is refused. Elements are only named
(`<input#card>`).

The value goes through the same cut as `read_logs` and `read_dom`: tokens, cookies and address queries become
`[redacted]`, also in JSON kept inside a string, and so does one word from code that names a secret
(`localStorage.getItem('token')`). **This stops accidents, not intent:** code can return a secret under
another name or in pieces, send it elsewhere itself, and what the user typed is not recognised as such.

On iOS a page takes one inspector at a time: once any tool but `doctor` and `list_pages` has used it, Safari
Web Inspector cannot attach until the agent stops the server. `--serial`, `--app` and `--match` work as in
the other commands. `read_logs`, `read_dom`, `screenshot`, `reload` and `run_js` are covered by tests only,
not yet checked on a phone.

Next: [Recipes](recipes.md) for keyboards, safe areas, signing the WebView in, the native bridge and
scripting webview-lens from your own code.
