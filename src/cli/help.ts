// `webview-lens --help`.

export const HELP = `webview-lens: inspect, override and measure the page inside an Android & iOS app's WebView.

Usage
  webview-lens init [options]              create a starter webview-lens.config.json for this project
  webview-lens devices [options]           phones this computer sees, over a cable or Wi-Fi
  webview-lens pair android [ip:port]      connect an Android 11+ phone over Wi-Fi by its pairing code
  webview-lens dev [local-url] [options]   serve the WebView's origin from your local server
  webview-lens devtools [options]          DevTools of the WebView page at a fixed localhost URL
  webview-lens vitals [paths…] [options]   lab Web Vitals from the phone, Markdown report
  webview-lens keyboard [options]          live keyboard / viewport numbers of the WebView page
  webview-lens emulate ios [url]           the page in WebKit from Playwright (optional): not an iPhone
  webview-lens audit keyboard [url]        what a keyboard would cover on the page, without a phone
  webview-lens audit screen [url]          whether the page still looks as in a kept picture
  webview-lens audit [url] --budget <spec>  whether the page shows itself in time in that WebKit
  webview-lens bridge check <contract>     whether the contract between the page and the app is right
  webview-lens rum compare <file…>         whether a release is slower for real users than another
  webview-lens reproduce <file…>           a page that got slower for real users, measured on your phone
  webview-lens cert [remove] [options]     the certificate of a stand for dev on an iPhone: install or remove it
  webview-lens doctor                      what blocks the connection to the phone; exits 1 when something does
  webview-lens mcp [options]               MCP server for coding agents, over stdin and stdout

Common options
  --config <file>   path to project config JSON (default: webview-lens.config.json if present)
  --platform <p>    device platform: auto, android, ios (auto). ios: from macOS; from Windows and
                    Linux not checked with an iPhone yet
  --port <n>        local port forwarded to the WebView DevTools socket (9223, env DEVTOOLS_PORT)
  --serial <id>     target Android device serial when multiple phones are connected (env ANDROID_SERIAL)
  --app <package>   pin WebView discovery to a specific Android package name
  --match <text>    attach to the page whose URL contains text (default: any https page)
  --logs            stream console logs, uncaught exceptions and 4xx/5xx network errors to terminal
  --json            doctor, vitals, devices, audit, rum, reproduce: the result as one JSON document on stdout,
                    progress on stderr
  --verbose         what webview-lens itself does (adb, forwards, sockets, proxy), on stderr (env WEBVIEW_LENS_DEBUG=1)
  --log-file <f>    the same as JSON Lines appended to a file, for bug reports (env WEBVIEW_LENS_LOG_FILE)
  -v, --version     the installed version

pair android
  ip:port           address from the pairing dialog (default: found on the network). The code is
                    asked for and not shown; it is never an argument. Pair a phone once

dev
  local-url               local server (http://localhost:3000, env LOCAL_URL)
  --preset <name>         bundler defaults: auto, next, nuxt, sveltekit, angular, vite, webpack, generic (auto)
  --remote <url>          origin to serve (default: the origin the WebView is on)
  --remote-base <path>    stand subpath to override (e.g. /shop)
  --local-base <path>     local server subpath mapped to --remote-base (default: /)
  --cmd <command>         start the local server with this command when it does not answer
  --ws <prefix>           WebSocket path prefix bridged to the local server, repeatable
  --hmr-port <n>          separate local HMR port bridged over CDP, repeatable
  --quiet <prefix>        path prefix hidden from request logs, repeatable
  --bypass <prefix>       path prefix passed straight through to the stand, repeatable
  --sse <fail|continue>   handling of text/event-stream responses (fail)
  --forwarded             SSR reverse-proxy mode: send X-Forwarded-Host/Proto/Port and Forwarded
                          for the stand, keep Origin/Referer (absolute URLs, OAuth callbacks)
  --allow-credentials     send the stand's cookies and tokens to a local-url on another computer too;
                          only a server on this computer gets them otherwise
  --transport wifi        Android: the phone over Wi-Fi, connected again by itself after the
                          network drops (pair it once: pair android)
  --proxy-port <n>        HTTPS MITM proxy port for iOS dev / cert (8888)
  --link-port <n>         port of the DevTools link (3300, env DEVTOOLS_LINK_PORT)
  Enter reloads the page on the phone, Ctrl+C exits.

cert
  --remote <url>    the stand it is for (or "remote" of the config): good for that host only, for a year
  Serves the profile (.mobileconfig) for the iPhone until Ctrl+C. dev makes the certificate too and says when
  it is about to end.
  cert remove       deletes it with its key from this computer; --all: those of all stands. The profile on the
                    iPhone is removed there: Settings → General → VPN & Device Management

vitals
  paths             screens to open (default: /)
  --runs <n>        runs per screen, the median is reported (3)
  --cold            disable the cache (first visit)
  --interact <s>    seconds to tap around after load, for INP (0: not measured)
  --throttle <p>    network throttling on Android: none, fast-4g, slow-4g, 3g (none)
  --cpu <rate>      CPU slowdown multiplier on Android, e.g. 4 (1)
  --budget <spec>   CI thresholds, e.g. lcp=2500,cls=0.1 (exits 1 if exceeded). mark:<name>=<ms> is for a
                    mark that the page sets itself, performance.mark('bridge-ready'), at the latest 4 s
                    after it has loaded. What was not measured, a mark or a metric, exits 1 too
  --out <file>      Markdown report (webview-vitals.md)

keyboard
  --overlay         also draw them on the phone: a panel, a line at the visible bottom, the
                    focused field outlined (green: visible, orange: partly, red: hidden)
  --frames          every frame of the keyboard animation (default: changes and settled states)
  One line per change: keyboard height, how much of the page it covers, visible height, the
  focused field and whether it is hidden, --wl-* values when webview-lens/viewport is used.

emulate ios
  url               page to open (default: "local" of the config, env LOCAL_URL, http://localhost:3000)
  --device <name>   whose size, pixels, touch and user agent the page gets (iphone-16-pro); others:
                    iphone-16e, iphone-16, iphone-17, iphone-17-pro-max
  --remote <url>    show the page at this origin, answered by the local server (Playwright 1.60 or
                    newer); --remote-base, --local-base, --hmr-port, --quiet and --forwarded as in dev
  --cmd <command>   start the local server with this command when it does not answer
  Opens a window with the WebKit that Playwright brings, for looking at a page without a phone. It is
  not an iPhone and not the iOS Simulator: no app, no native bridge, no iOS keyboard, and WebKit
  itself differs. Each start is without the cookies and storage of your browsers.
  Playwright is not installed with webview-lens. Once, in the project folder:
    npm install --save-dev playwright
    npx playwright install webkit

audit keyboard
  url               page to check (default as in emulate ios); --device, --remote and --cmd as there
  --mode <m>        overlay: a simulated keyboard over the page, as in a WKWebView (default);
                    resize: the page gets smaller, as with adjustResize on Android;
                    native: the real keyboard of the page in the app on a phone, for the field you tap
  --scenario <s>    text or numeric: only the fields with that keyboard (default: all)
  --button <css>    the button that has to stay in reach (default: the lowest one, and the form's)
  --keyboard-height <n>  of the simulated keyboard in portrait, CSS px (403)
  Opens a keyboard at each field and checks the field, fixed and sticky bars, the button, the end of
  the page and a turn to landscape. Exits 1 when something stays covered. overlay and resize need
  Playwright, as emulate does, and are no real iOS keyboard: the report says what is simulated.

audit screen
  url               page to picture; --device, --remote and --cmd as in audit keyboard
  --element <css>   only this part of the page (default: what is in the window)
  --baseline <dir>  folder of the kept pictures, for your repository (webview-lens-baseline)
  --update-baseline  keep the page as it looks now. Look at the picture before you commit it
  --max-diff <n>    percent of the pixels that may differ (0)
  Each device, system and version of WebKit has a picture of its own: they draw differently. Exits 1
  when the page looks different or there is no picture yet. It is not the look on an iPhone.

audit [url] --budget lcp=2500
  url               page to measure; --device, --remote and --cmd as in audit keyboard
  --budget <spec>   as in vitals, mark:<name>=<ms> too; --runs and --throttle as there too, also from the config
  Each run is a first visit. Exits 1 when the median is over the budget, and when something of the
  budget was not measured: this WebKit has no CLS, and INP needs a person. Leave those out, or give a
  budget here that wins over the one of the config: --budget lcp=2500. It is the speed of this
  computer: for that of a phone use vitals.

audit keyboard and audit screen, before they look
  --fill <css>=<v>  type into a field, or choose; on or off for a box. Repeatable. Not for passwords
                    and codes. What is typed is in no report, but others see a command line: test data
  --press <css>     press this after that, and check what comes
  --throttle <p>    everything the page loads comes as over fast-4g, slow-4g or 3g (simulated)
  --offline         take the page off the network before --press (simulated)

audit, all three, in CI
  No window is opened. Exits 1 as well when nothing could be checked, 130 when it was stopped
  --artifacts <dir>  a folder for each audit in it, with report.json, junit.xml and, when a check
                    failed, pictures. What was typed is shown as dots; all else on the page is seen
  --name <name>     of the page in the report and of its picture (default: from the path)

bridge check
  contract          JSON file that says which methods the app has, with their arguments and answers
  --against <file>  an older version of it: what breaks the pages built for that one, what is new, and
                    whether the version numbers say so. Exits 1 when they do not, or the contract is wrong

rum compare
  file…             JSON with what report() or windows() of createRumAggregator returned, from each server
                    (webview-lens/rum/server, with histogram and maxReleases)
  --baseline <release>   the one to compare with, as in \`release\` of the envelope
  --candidate <release>  the new one
  --min-events <n>  events that each of the two needs (500); with fewer it is insufficient data
  Each metric in each container, for all pages and by page. Exits 1 when something is worse or nothing
  could be compared. Only events from production count.

reproduce
  file…, --baseline, --candidate, --min-events  as in rum compare
  --page <path>     an address of the page that got slower, such as /event/42 for /event/:id; without it
                    those pages are listed. It is opened in the app on the phone, as vitals does
  --runs, --cold, --interact, --throttle, --cpu  as in vitals; an iPhone cannot be slowed down.
                    There is no "low-end phone": --cpu makes the phone at hand slower, whatever it is
  Tells what share of the real visits of both releases was as fast as this phone. Exits 0 when it is about
  as slow as the p75 of real users in a metric that got worse, 1 when it is not or nothing was measured.
  The reports know no models, systems or networks, and the phone does not say which release it shows.

mcp
  --allow-js        let the agent run its own JavaScript on the page (tool run_js; off by default).
                    The code acts as the signed-in user and can read cookies and storage: use a
                    test account

The phone: USB debugging on (or Wireless debugging and pair android), the app's WebView debuggable (WebView.setWebContentsDebuggingEnabled).
iPhone, Windows and Linux included: https://damilurg.github.io/webview-lens/ios
adb is found in ADB, ANDROID_HOME, ANDROID_SDK_ROOT, the Android SDK, PATH and Downloads.`;
