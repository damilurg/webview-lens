# Recipes

Fixes for what WebView developers hit again and again, with the web side and the native side
(Kotlin, Flutter, Swift), plus scripts that drive webview-lens from your own code. Snippets marked
**checked** were run in test apps (Kotlin and Flutter, with a native sign-in) on a real Android phone
and iPhone; the others follow the platform documentation.

## Keyboard covers the input or the bottom bar

The keyboard behaves differently in each container. Android with `adjustResize` shrinks the WebView;
iOS WKWebView keeps it and only shrinks the visual viewport; `100vh` follows neither. A bar with
`position: fixed; bottom: 0` ends up under the keyboard on iOS and is fine on Android.

**Web** (checked): `webview-lens/viewport` measures it and writes CSS variables on `<html>`.

<!-- example: examples/recipes/keyboard.ts -->

```ts
// Browser side: keep fixed bars and focused fields above the on-screen keyboard in Android WebView
// and iOS WKWebView. Call once at app start (client only; it does nothing during SSR).

import { keepFocusedInputVisible, watchViewport } from 'webview-lens/viewport';

export const setupKeyboard = () => {
    const stopViewport = watchViewport({
        onChange: ({ keyboardOpen, keyboardHeight }) => {
            document.body.classList.toggle('keyboard-open', keyboardOpen);
            console.debug(`keyboard ${keyboardOpen ? `open, ${keyboardHeight}px` : 'closed'}`);
        },
    });
    const stopFocus = keepFocusedInputVisible({ margin: 24 });

    return () => {
        stopViewport();
        stopFocus();
    };
};
```

<!-- /example -->

```css
.composer {
    position: fixed;
    bottom: var(--wl-keyboard-inset, 0px); /* iOS: keyboard height; Android adjustResize: 0 */
}
.screen {
    height: var(--wl-viewport-height, 100dvh); /* instead of 100vh */
}
body {
    /* Lets the last fields scroll above the keyboard: a WKWebView in an app adds no scroll room
       for it (measured), so without this they stay under it. 0 where the WebView resized. */
    padding-bottom: var(--wl-scroll-room, 0px);
}
```

| Variable / attribute   | Meaning                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| `--wl-keyboard-inset`  | part of the page under the keyboard: what fixed bars move up by (0 where the WebView resized) |
| `--wl-keyboard-height` | keyboard height (0 when closed)                                                               |
| `--wl-viewport-height` | visible height                                                                                |
| `--wl-scroll-room`     | room to add at the end of the page so its last fields can scroll above the keyboard           |
| `data-wl-keyboard`     | `open` / `closed` on `<html>`                                                                 |

**Android (Kotlin).** Keep `android:windowSoftInputMode="adjustResize"` on the activity. Apps that
target SDK 35+ run edge-to-edge on Android 15+, where `adjustResize` no longer resizes the window:
apply the keyboard and system bar insets yourself (API 30+; use AndroidX `ViewCompat` below 30).

```kotlin
webView.setOnApplyWindowInsetsListener { view, insets ->
    val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
    view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
    WindowInsets.CONSUMED
}
```

**Flutter.** On Android keep the default `Scaffold(resizeToAvoidBottomInset: true)`: the
`WebViewWidget` shrinks and `--wl-keyboard-inset` stays 0. On iOS turn it off and let WKWebView
handle the keyboard, and stop WKWebView adding the safe area to its insets (webview_flutter has no
Dart API for it, so it takes a few lines of Swift). Both measured on an iPhone: with the resize,
WKWebView scrolled a newly focused field by the old geometry; with the automatic insets, a focused
field in a fixed bar moved 33 px under the keyboard.

```dart
Scaffold(resizeToAvoidBottomInset: !Platform.isIOS, body: WebViewWidget(controller: controller))

// after the first page load (onPageFinished), iOS only:
const MethodChannel('app/webview_insets').invokeMethod<int>('neverAdjust');
```

```swift
// AppDelegate: on "neverAdjust", for every WKWebView in the app's windows
webView.scrollView.contentInsetAdjustmentBehavior = .never
```

**iOS (Swift).** WKWebView is not resized; leave it so and use `--wl-keyboard-inset` on the page.
With `viewport-fit=cover`, avoid double insets: `webView.scrollView.contentInsetAdjustmentBehavior = .never`.

### Seeing what the keyboard does: `webview-lens keyboard`

```bash
npx webview-lens keyboard --overlay            # Android; add --platform ios for an iPhone
```

One line per change: the keyboard height, how much of the page it covers, the visible height, the
focused field (`visible`, `partly hidden`, `HIDDEN`, and whether a fixed bar such as a composer is
the reason), and the `--wl-*` values when the page uses `webview-lens/viewport`. `--overlay` draws
the same on the phone: a panel, a red line at the visible bottom, and the focused field outlined
green (visible), orange (partly) or red (hidden). `--frames` prints every frame of the animation.
The numbers come from the same `measureViewport` the library uses.

Measured with it on the test apps (Redmi Note 8 Pro, Android 11, WebView 157; iPhone 17 Pro,
iOS 26.6.1; 2026-11-26):

| Container                          | What happens                                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Android, Kotlin, `adjustResize`    | The WebView shrinks 720 → 465 px; keyboard 255 px, covers 0 px. A field hidden behind the 72 px composer is scrolled up in 0.2 s.  |
| iOS, Flutter, WKWebView handles it | The visual viewport shrinks to 311 px and pans inside the 714 px layout; keyboard 369–403 px. Every field ends above the composer. |

What it found on the iPhone, all fixed in `webview-lens/viewport` and the Flutter recipe above: client
coordinates there follow the visual viewport, so a hidden field looked visible; `scrollIntoView`
centres in the layout viewport, part of which is under the keyboard; the page had no scroll room to
lift its last fields; `innerHeight` shrank by 34 px while a fixed bar's field was focused, and the bar
followed it under the keyboard.

### Without a phone: `webview-lens audit keyboard`

Checks a page before a phone is at hand. It needs [Playwright](getting-started.md#without-an-iphone-the-page-in-webkit),
as `emulate` does:

```bash
npx webview-lens audit keyboard http://localhost:5173/checkout
npx webview-lens audit keyboard http://localhost:5173/checkout --scenario numeric --button "#pay"
npx webview-lens audit keyboard http://localhost:5173/checkout --mode resize
```

It opens a keyboard at each field of the page, upright and then turned to landscape, waits until the page has
reacted, and checks:

| Check         | Question                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------- |
| `focus`       | Is the field in sight, and does it still have the focus?                                            |
| `sticky`      | Does a fixed or sticky bar cover the field? Is a bar itself under the keyboard?                     |
| `button`      | Can the button at the bottom and the one of the form be reached? `--button <css>` names another one |
| `scroll`      | Can the end of the page be scrolled above the keyboard?                                             |
| `orientation` | Is the field in sight after a turn to landscape?                                                    |

`✗` stays covered or lost, and the command exits with 1. `!` depends on what only a phone shows, such as a field that
the page left under the keyboard but that can be scrolled up. `–` is `n/a`: there was nothing to check. A page
without a field that opens a keyboard is an error, not a pass.

**The keyboard is simulated, and the report says so each time.**

- `--mode overlay` (the default) covers the page as in a WKWebView: the visual viewport shrinks, the layout stays.
  `--mode resize` makes the page smaller, as `adjustResize` on Android and Flutter do.
- Not imitated: the panning by which iOS itself brings a field into sight, the safe area (`env()` is 0), the bar above the
  keyboard, autofill. So `✗` may look better on an iPhone, and a pass here is not a pass there.
- The keyboard is 403 px high: the tallest measured below in an app on an iPhone 17 Pro. A number pad is lower, but its
  height was not measured, so it gets the same; `--keyboard-height` sets another one. In landscape it is 223 px, which
  [another project](https://github.com/hookr-dev/YapStack/pull/267) read off the iOS simulator for a native field.
- Fields in frames and shadow roots are not found, and at most 20 are checked.

The same checks with the real keyboard, for the page that the app has open:

```bash
npx webview-lens audit keyboard --mode native            # Android; add --platform ios for an iPhone
```

Tap a field on the phone. The report is about that field, and nothing on the page is scrolled or changed.

Covered by tests with a stand-in for Playwright, whose layout knows simple boxes only, and with a fake page for the
phone. Not yet run with a real WebKit or on a phone.

### In CI: reports and pictures

The audits run without a window, and need no phone (`--mode native` does):

```bash
npx webview-lens audit keyboard http://localhost:4173/checkout --cmd "npm run preview" --artifacts lab
npx webview-lens audit screen http://localhost:4173/checkout --cmd "npm run preview" --artifacts lab
```

| Exit code | Meaning                                                                                                     |
| --------- | ----------------------------------------------------------------------------------------------------------- |
| `0`       | Every check passed                                                                                          |
| `1`       | A check failed, or nothing could be checked: no Playwright, no page, no kept picture. The report says which |
| `130`     | It was stopped: there is no report                                                                          |

With `--artifacts lab` each audit gets a folder there, such as `lab/keyboard-overlay-checkout-iphone-16-pro`:

- `report.json`: the result with the device profile, the system, the versions of WebKit and Playwright and, for the
  keyboard, what is simulated. `ok` says whether it passed; `error` says why nothing was checked. `--json` prints the
  same document on stdout, with progress on stderr.
- `junit.xml`: a test for each check. A `!` of the keyboard is no failure there, only a text.
- Pictures of what failed: each field with its keyboard open, the part under the keyboard greyed out, or the page before,
  after and what differs in red.

The name comes from the path of the page. Pages that differ only in the query need `--name`.

**`audit screen` compares the page with a picture that you keep** in the repository, in `webview-lens-baseline`:

```bash
npx webview-lens audit screen http://localhost:4173/checkout --update-baseline   # look at it, then commit it
npx webview-lens audit screen http://localhost:4173/checkout --element "#total"  # one part of the page
```

- Fonts and versions of WebKit draw differently, so each device, system and version has a picture of its own, and the
  file is named after them. A Mac cannot make the picture for a Linux job. Without one the job fails and leaves it in its
  artifacts under the right name: look at it and copy it into the folder. Pin the version of Playwright, and take new
  pictures when it changes.
- Two Linux systems with other fonts share a name. Use the same image for every run.
- It is a pixel for each CSS px, of what is in the window. Animations stand still. `--max-diff 0.5` lets half a percent of
  the pixels differ; the default is none.
- A page that never stops changing, or that answers with an error, is not compared and does not pass. Take a part of it
  with `--element`.
- The same look here is not the same look on an iPhone.

**Whoever can open the artifacts of a job sees the page.** What was typed is shown as dots and frames are left blank; names,
balances and codes on the page are in the picture. Use a test account. Page addresses in the reports have no query.

A job for GitLab CI, as an example; it was not run. The image has to be of the Playwright version in your `package-lock.json`:

```yaml
webkit-lab:
    image: mcr.microsoft.com/playwright:v1.66.1-noble
    script:
        - npm ci
        - npm run build
        - npx webview-lens audit screen http://localhost:4173/checkout --cmd "npm run preview" --artifacts lab
    artifacts:
        when: always
        paths: [lab]
        reports:
            junit: lab/*/junit.xml
```

The names of the flags and the fields of the report may still change before 1.0.

Covered by tests with a stand-in for Playwright. Not yet run with a real WebKit.

### In CI: a page that gets slower

```bash
npx webview-lens audit http://localhost:4173/checkout --budget lcp=2500,fcp=1800 --cmd "npm run preview" --artifacts lab
npx webview-lens audit http://localhost:4173/checkout --budget lcp=4000 --throttle slow-4g --cmd "npm run preview"
```

The budgets are those of [`vitals`](#web-vitals-budgets-in-ci), and `"budget"` and `"throttle"` of
`webview-lens.config.json` count here too. Each of the `--runs` (3) is a first visit, without a cache; the median is compared.
Exits 1 when it is over a budget.

- **What was not measured has not passed.** The job fails and says `not measured` with the reason, in the terminal, in
  `report.json` (`value: null`) and in `junit.xml`. WebKit has no CLS, an older one has no LCP, and INP needs a person who
  taps: leave them out here. A budget that `webview-lens.config.json` has for the phone often has `cls`; `--budget lcp=2500`
  on the command line wins over it.
- It is the speed of the computer that runs it, not of an iPhone. It tells that a page got slower, on the same machine.
  For the numbers of a phone use `vitals`.
- Measure a production build: a dev server is slower.
- With `--throttle` or `--remote`, TTFB is not measured either, and a page that redirects is not measured: give the address it ends at.

### In CI: a budget for a mark of your page

LCP does not tell when the app can be used: when its bridge has answered, when the user is signed in, when the page
reacts to taps. Set a mark there, `performance.mark('bridge-ready')`, and give it a budget in ms:

```bash
npx webview-lens vitals / --budget lcp=2500,mark:bridge-ready=500
npx webview-lens audit http://localhost:4173/checkout --budget mark:hydrated=1500 --cmd "npm run preview"
```

- The number is the time from the start of the page to the first `performance.mark` with this name, whatever comes later.
  The name counts to the letter; it cannot have a comma. Without `mark:` a name is that of a Web Vital, so `lpc=2500` is an
  error at once.
- **A mark that never came is not measured**: `not measured` in the terminal, `value: null` in the JSON, exit code 1. Never 0
  and never a pass. The page is watched until 4 s after it has loaded, a little longer in `audit`.
- The median of the `--runs` is compared, and a run without the mark counts as the slowest. So a mark that came in one run
  of three is not measured either.
- `audit` opens the page in WebKit on this computer, without the app. A mark that waits for the native bridge does not come
  there: measure it with `vitals` on a phone.
- The names in the budget go into the log of the job, the JSON and `junit.xml`: no names or numbers of users in them.

`vitals --json` has them in `markChecks`, `audit` in `checks`, and `markTimes` in a row has the time of each run. The prefix
and these fields may still change before 1.0. `parseBudgets` and `checkBudgets` of the library know the Web Vitals only.

Covered by tests: the script of the page with the User Timing of Node.js, the commands with stand-ins for the phone and for
Playwright. Not yet run on a phone or in a real WebKit.

### In CI: after a form, on a slow network, without one

`audit keyboard` and `audit screen` can bring the page to a state before they look:

```bash
npx webview-lens audit screen http://localhost:4173/checkout \
  --fill '#email=test@example.com' --fill '#city=Osh' --fill '#agree=on' --press '#next' --artifacts lab
npx webview-lens audit screen http://localhost:4173/checkout --fill '#email=test@example.com' --offline --press '#next'
```

The order is always the same: the page loads, the fields are filled in, the network goes away (`--offline`), the button is
pressed (`--press`). So the second line shows what a person sees who lost the network and sends the form.

- `--fill '<css>=<value>'` types into a field, chooses in a list by value or by text, and sets a box with `on` or `off`. It can be
  repeated. A field that is not there, or stays empty, fails the job.
- **Not for passwords and one-time codes**: signing in before a check is not possible yet. What is typed is in no report and
  no log of webview-lens, but a command line is seen by others and by the log of the job. Use test data. What the next page
  shows of it is in the picture.
- `--press` really presses: a form is really sent to your server.
- The look of such a page is kept under a name of its own, such as `checkout-filled-offline`. Two different forms of one page
  need `--name`.
- A page that loads itself again after that has lost what was typed: that is an error, not a result.
- `--throttle fast-4g`, `slow-4g` or `3g`: everything the page loads comes later, with the numbers that `vitals` uses.

**Both networks are simulated.** WebKit has no slow network of its own, so webview-lens asks for each file itself and hands it over
when it would have come: whole, not bit by bit. WebSockets and streams (`text/event-stream`) are not slowed down, connecting takes no
time of its own, and a service worker is off with `--throttle`. `--offline` starts after the page has loaded; open WebSockets stay.

Covered by tests with a stand-in for Playwright. Not yet run with a real WebKit.

## iOS zooms in when an input gets focus

Safari and WKWebView zoom into fields whose font is smaller than 16px. Keep inputs at 16px or more
(checked in the playground CSS):

```css
input,
textarea,
select {
    font-size: 16px;
}
```

## Notch, home indicator and status bar

```html
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
```

```css
body {
    padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom)
        env(safe-area-inset-left);
}
```

## Sign the WebView in from the native app

Log in natively, then put the session on the stand's origin before loading the page. The web app
just sees a cookie, as in the browser (checked: Kotlin and Flutter).

```kotlin
// Kotlin: CookieManager needs a Looper thread for its callback, so do this on the UI thread.
runOnUiThread {
    val cookies = CookieManager.getInstance()
    cookies.setAcceptCookie(true)
    cookies.setCookie(standUrl, "session=$token; Path=/; Secure; HttpOnly; SameSite=Lax") {
        cookies.flush()
        webView.loadUrl("$standUrl/")
    }
}
```

```dart
// Flutter
await WebViewCookieManager().setCookie(
  WebViewCookie(name: 'session', value: token, domain: Uri.parse(standUrl).host, path: '/'),
);
await controller.loadRequest(Uri.parse('$standUrl/'));
```

```swift
// Swift
let cookie = HTTPCookie(properties: [
    .name: "session", .value: token, .domain: standHost, .path: "/", .secure: "TRUE",
])!
webView.configuration.websiteDataStore.httpCookieStore.setCookie(cookie) {
    webView.load(URLRequest(url: standURL))
}
```

Under `webview-lens dev` this cookie reaches your local dev server too, when it runs on the same computer
([on another one](getting-started.md#the-local-server-is-on-another-computer) it takes a flag).

## One JS bridge API on every platform

Give the page the same `window.NativeBridge.postMessage(json)` everywhere and answer through
`window.onNativeMessage(message)` (checked: Kotlin and Flutter).

```kotlin
// Kotlin
webView.addJavascriptInterface(object {
    @JavascriptInterface
    fun postMessage(json: String) { /* handle, then reply: */
        webView.post { webView.evaluateJavascript("window.onNativeMessage?.($reply)", null) }
    }
}, "NativeBridge")
```

```dart
// Flutter: a JavaScriptChannel named NativeBridge already has postMessage(string)
controller.addJavaScriptChannel('NativeBridge', onMessageReceived: (m) => handle(m.message));
controller.runJavaScript('window.onNativeMessage && window.onNativeMessage(${jsonEncode(reply)})');
```

```swift
// Swift: WKWebView exposes window.webkit.messageHandlers.<name>; add the same window.NativeBridge on top.
let shim = "window.NativeBridge = { postMessage: (m) => window.webkit.messageHandlers.NativeBridge.postMessage(m) };"
config.userContentController.addUserScript(
    WKUserScript(source: shim, injectionTime: .atDocumentStart, forMainFrameOnly: true))
config.userContentController.add(handler, name: "NativeBridge")
// reply: webView.evaluateJavaScript("window.onNativeMessage && window.onNativeMessage(\(json))")
```

To agree on the messages with the team of the app, write them down as a contract and check it:
[The contract between the page and the app](bridge.md).

## Back button walks the page history

```kotlin
// Kotlin (checked)
override fun onBackPressed() {
    if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
}
```

```dart
// Flutter (checked)
PopScope(
  canPop: false,
  onPopInvokedWithResult: (didPop, _) async {
    if (didPop) return;
    if (await controller.canGoBack()) return controller.goBack();
    if (context.mounted) Navigator.of(context).pop();
  },
  child: WebViewWidget(controller: controller),
)
```

## `<input type="file">` does nothing on Android

Android WebView only opens a picker when the app handles it:

```kotlin
private var fileCallback: ValueCallback<Array<Uri>>? = null

webView.webChromeClient = object : WebChromeClient() {
    override fun onShowFileChooser(
        view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams,
    ): Boolean {
        fileCallback?.onReceiveValue(null)
        fileCallback = callback
        startActivityForResult(params.createIntent(), FILE_REQUEST)
        return true
    }
}

override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    if (requestCode != FILE_REQUEST) return super.onActivityResult(requestCode, resultCode, data)
    fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
    fileCallback = null
}
```

## HTTPS stand with a company CA in debug builds

Keep cleartext off and trust the stand's CA only in debug builds (checked):
`app/src/debug/res/xml/network_security_config.xml`

```xml
<network-security-config>
    <base-config cleartextTrafficPermitted="false">
        <trust-anchors>
            <certificates src="system" />
            <certificates src="@raw/stand_ca" />
        </trust-anchors>
    </base-config>
</network-security-config>
```

## Scripting webview-lens from your code

### Web Vitals budgets in CI

<!-- example: examples/recipes/ci-vitals.ts -->

```ts
// Lab Web Vitals in CI from your own script: measure, save the report, fail the job on budgets.
// Run: node examples/recipes/ci-vitals.ts   (a phone with the app open, USB debugging on)

import fs from 'node:fs';

import { checkBudgets, measureVitals, parseBudgets, resolveDriver, toMarkdown } from 'webview-lens';

export const runVitals = async () => {
    // 'auto' picks the connected platform; pass 'android' or 'ios' to pin it.
    const driver = await resolveDriver(process.env.PLATFORM === 'ios' ? 'ios' : 'auto');
    const result = await measureVitals({
        driver,
        paths: ['/', '/orders'],
        runs: 3,
        cold: true,
        // Progress and what blocks it ("No phone found: …") in the job log; the library is silent otherwise.
        log: console.log,
        // A job must not hang forever when the phone is not there.
        wait: { signal: AbortSignal.timeout(5 * 60_000) },
    });

    fs.writeFileSync('webview-vitals.md', toMarkdown(result));

    const violations = checkBudgets(result, parseBudgets('lcp=2500,cls=0.1,ttfb=800'));

    for (const v of violations) console.error(`✗ ${v.path} ${v.metric}: ${v.actual} > ${v.limit}`);
    process.exitCode = violations.length > 0 ? 1 : 0;
};
```

<!-- /example -->

`checkBudgets` returns only what is over its limit. A metric that the phone did not measure is `null` in the row and is not
among them: look at `result.rows` too, or use the command, which fails on it.

### Page logs as JSON lines for your tooling (checked on Android)

<!-- example: examples/recipes/page-logs.ts -->

```ts
// The WebView page's console, exceptions and failed requests as JSON lines for your own tooling
// (log collector, test reporter), instead of `--logs` text in the terminal. Android shown here.
// Run: node examples/recipes/page-logs.ts

import { attachTelemetry, connectCdp, waitForPage } from 'webview-lens';

export const streamPageLogs = async (port = 9223) => {
    // Forwards the port to the app's WebView socket and waits until its page shows up.
    const page = await waitForPage(port, (p) => p.type === 'page' && p.url.startsWith('https://'));
    const cdp = await connectCdp(page.webSocketDebuggerUrl);
    const line = (kind: string) => (text: string) =>
        process.stdout.write(`${JSON.stringify({ kind, page: page.url, text })}\n`);

    attachTelemetry(cdp, {
        log: line('log'),
        error: line('error'),
        levels: ['log', 'warn', 'error'],
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.closed;
};
```

<!-- /example -->

### Reading protocol results without casts

`cdp.send()` and `cdp.on()` return `unknown`: the other end is a phone, a proxy or a page script, and a
type parameter would only claim a shape. Decode what you read. `sendDecoded` rejects with the method
name when the result has another shape; `subscribe` calls your listener only with params that decode.
The decoders webview-lens uses itself (`decodeCookies`, `decodeEvaluateResult`, …) and the building
blocks (`rec`, `str`, `num`, `list`, …) are exported.

<!-- example: examples/recipes/read-protocol.ts -->

```ts
// Reading DevTools protocol results without casts: `send` and `on` hand out `unknown`, decoders turn
// it into the fields you read (or `undefined`, if the page, the phone or a proxy sent another shape).
// Run: node examples/recipes/read-protocol.ts

import {
    connectCdp,
    decodeCookies,
    decodeEvaluateResult,
    type Decoder,
    num,
    rec,
    sendDecoded,
    str,
    subscribe,
    waitForPage,
} from 'webview-lens';

// Your own decoder for a command webview-lens does not cover.
const decodeLayout: Decoder<{ width: number; height: number }> = (input) => {
    const viewport = rec(rec(input)?.cssVisualViewport);
    const width = num(viewport?.clientWidth);
    const height = num(viewport?.clientHeight);

    return width !== undefined && height !== undefined ? { width, height } : undefined;
};

export const inspectPage = async (port = 9223) => {
    const page = await waitForPage(port, (p) => p.type === 'page' && p.url.startsWith('https://'));
    const cdp = await connectCdp(page.webSocketDebuggerUrl);

    // A result of another shape rejects with the method name instead of failing later on `undefined`.
    const cookies = await sendDecoded(
        cdp,
        'Network.getCookies',
        { urls: [page.url] },
        decodeCookies,
    );
    const layout = await sendDecoded(cdp, 'Page.getLayoutMetrics', {}, decodeLayout);
    const title = str(
        decodeEvaluateResult(
            await cdp.send('Runtime.evaluate', {
                expression: 'document.title',
                returnByValue: true,
            }),
        )?.value,
    );

    console.log({ title, cookies: cookies.map((c) => c.name), layout });

    // Events: the listener only sees params that decode.
    const off = subscribe(
        cdp,
        'Page.frameNavigated',
        (input) => str(rec(rec(input)?.frame)?.url),
        (url) => console.log('navigated to', url),
    );

    await cdp.send('Page.enable');
    await cdp.closed;
    off();
};
```

<!-- /example -->

### A value from a promise: `evaluate` with `awaitPromise`

`session.evaluate()` returns a value by value, and a promise has none: it comes back as `{}`. Ask for
it to be awaited:

```ts
const status = await session.evaluate("fetch('/api/health').then((r) => r.status)", {
    awaitPromise: true,
});
```

A rejected promise gives `undefined`, like a thrown error. Checked on the iPhone (WebKit) and covered
for Chrome's shape by `test/base-session.test.ts`.

### webview-lens' own logs in your logger

Library functions print nothing by themselves, except `attachTelemetry`, which prints the page's console to stdout / stderr unless you pass `log` / `error`; lines the page logged before the attach are marked `(earlier)` (`earlier: 'skip'` drops them). Pass `log` (or `logger` for `startOverride` and the iOS
proxy) to see their progress, for example `measureVitals({ …, log: console.log })`. To see everything
without code changes, run your script with `WEBVIEW_LENS_DEBUG=1` (stderr) or
`WEBVIEW_LENS_LOG_FILE=wvl.jsonl`. To send it to your own logger:

<!-- example: examples/recipes/library-logs.ts -->

```ts
// What webview-lens itself does (adb calls, forwards, sockets, proxy decisions) inside your own app or
// test runner: send its log entries to your logger. The CLI does the same with --verbose / --log-file.

import { configureLogging, type LogEntry } from 'webview-lens';

/** Any logger with level methods: console, pino, winston… */
interface AppLogger {
    debug(message: string, data?: object): void;
    warn(message: string, data?: object): void;
    error(message: string, data?: object): void;
}

export const forwardLibraryLogs = (logger: AppLogger) =>
    configureLogging({
        file: '.webview-lens/run.jsonl', // also keep a JSON Lines file for bug reports
        sinks: [
            {
                level: 'debug',
                sink: (entry: LogEntry) => {
                    const method = entry.level === 'info' ? 'debug' : entry.level;

                    logger[method](`[webview-lens:${entry.scope}] ${entry.message}`, entry.data);
                },
            },
        ],
    }); // returns a function that turns it off again
```

<!-- /example -->
