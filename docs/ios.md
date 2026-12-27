# iOS WKWebView Setup (macOS & Windows)

`webview-lens` supports inspecting, overriding, and measuring iOS `WKWebView` screens from **macOS** with zero runtime dependencies. It is written for **Windows** and **Linux** too, but has not been checked there with an iPhone yet: what is known about [Windows](#windows-not-checked-with-an-iphone-yet) and [Linux](#linux-not-checked-with-an-iphone-yet).

## 1. Prerequisites

| Requirement                                       | macOS                                                                                                                                                                                                     | Windows                                                                                               |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **USB transport (`usbmuxd`)**                     | Built into macOS (`/var/run/usbmuxd`)                                                                                                                                                                     | Install **Apple Devices** or **iTunes** from Microsoft Store (`127.0.0.1:27015`)                      |
| **WebInspector proxy (`ios_webkit_debug_proxy`)** | `brew install ios-webkit-debug-proxy`                                                                                                                                                                     | `scoop bucket add extras`, then `scoop install ios-webkit-debug-proxy` (or unpack into `~/Downloads`) |
| **Test build flag**                               | `webView.isInspectable = true` (iOS 16.4+)                                                                                                                                                                | `webView.isInspectable = true` (iOS 16.4+)                                                            |
| **iPhone setting**                                | _Settings → Safari → Advanced → Web Inspector_ ON                                                                                                                                                         | _Settings → Safari → Advanced → Web Inspector_ ON                                                     |
| **Network for `dev`**                             | the iPhone and this computer on the same Wi-Fi, without client isolation; `devtools` and `--logs` need only USB ([why](troubleshooting.md#the-phone-cannot-reach-your-computer-keep-them-on-one-network)) | same                                                                                                  |

Verify everything with:

```bash
npx webview-lens doctor --platform ios
```

## 2. Inspecting & Live Logs in Chrome (macOS or Windows)

```bash
npx webview-lens devtools --platform ios --logs
```

- Automatically starts `ios_webkit_debug_proxy` if installed and not already running.
- Opens Chrome DevTools at `http://localhost:3300` through the built-in **WIP ↔ CDP bridge**.
- Streams `console.*` and failed network requests straight to your terminal with `--logs`.

## 3. Running Your Local Dev Server Inside the iOS App (`webview-lens dev`)

Because WebKit Inspector Protocol has no equivalent to Chromium's `Fetch.fulfillRequest`, `webview-lens` uses a **selective local HTTPS MITM proxy** that intercepts **only** your `--remote` host (HTTP + native WebSocket HMR) and tunnels every other domain untouched via raw TCP `CONNECT`.

### One-time certificate setup on the test iPhone

```bash
npx webview-lens cert --remote https://stand.example.com
```

Without `--remote` the stand comes from `webview-lens.config.json`. `dev` makes the certificate as well, so this command is only for
setting up the iPhone beforehand.

1. Open the printed `http://<your-lan-ip>:8888/` URL in Safari on the iPhone.
2. Tap **Download iOS Profile (.mobileconfig)**.
3. Install _webview-lens stand.example.com_ in **Settings → General → VPN & Device Management**.
4. Enable full trust for it in **Settings → General → About → Certificate Trust Settings**.
5. Make sure **SSL Pinning is disabled** in your debug/test iOS build.

### The certificate: how long, for what, and how to remove it

- **For one stand.** Each `--remote` host has a certificate and a profile of its own, so another stand needs these steps once more. The
  certificate says that it is good for that host (and names under it) and for no other site or address.
- **For a year.** In its last 30 days `dev` and `cert` say so. When it is over, `dev` makes a new one by itself, and the profile has to be
  installed again; until then the iPhone refuses the page.
- **Its key** is on this computer only, in `~/.webview-lens/certs`, readable by you alone. It is in no profile, log or report.
- **Remove it** when you are done, here and on the iPhone:

```bash
npx webview-lens cert remove --remote https://stand.example.com    # or --all, for every stand
```

On the iPhone: **Settings → General → VPN & Device Management → webview-lens stand.example.com → Remove Profile**.

- **After an update from 0.4** the profile _webview-lens Local CA_ is not used any more: install the new one, remove the old one on the
  iPhone, and `cert remove` deletes its file here.
- `startIosMitmProxy({ ca })` takes a certificate authority of your own instead.

OpenSSL and Go refuse this certificate for any other site. Whether iOS does the same is **not checked on an iPhone yet**.

### Start local override

```bash
npx webview-lens dev http://localhost:5173 --platform ios --remote https://stand.example.com --cmd "npm run dev" --logs
```

On the iPhone, set **Settings → Wi-Fi → (i) → Configure Proxy → Manual** to the printed LAN IP and port (`8888`). Open your WebView screen in the app — it now loads directly from your local dev server with full HMR.

An `https://` local dev server (Vite/Angular `--https`) works for WebSocket HMR too; its self-signed certificate is trusted on `localhost` only.

### Who may use the proxy, and what it opens

The iPhone comes over Wi-Fi, so while `dev` or `cert` runs, the proxy listens on every network of the computer.

| Client                                                                                                             | What it reaches                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A device with a private (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`), link-local or CGNAT (`100.64/10`) address | after your `y` in the terminal: your local server through the `--remote` host, the internet, the networks this computer is in. Not what listens on `localhost` only (a database, `adb`, DevTools): `403`, and a line in the terminal. The one exception is the `--local` server, at its own port |
| Programs on this computer: `curl`, the iOS Simulator                                                               | the same and `localhost`, which they reach without the proxy too                                                                                                                                                                                                                                 |
| Any other address                                                                                                  | nothing, the connection closes. `allowClient` of `startIosMitmProxy` changes who is let in                                                                                                                                                                                                       |

- **You let each device in yourself.** A private address says that a device is near, not whose it is. When a new one comes, the terminal
  shows its address and asks: `y` lets it in until the command ends, `n` refuses it. Compare the address with the one on the phone
  (Settings → Wi-Fi → (i) → IP Address). Its requests wait for up to a minute meanwhile. Only the setup page with the profile opens without a question.
- The answer belongs to the address, not to the phone: a phone that gets another address is asked about again, and another device that takes over the address of
  yours is not. On a Wi-Fi with strangers, stop the command when you are done.
- **Without a terminal nobody is let in.** When input or output is redirected (`> dev.log`, `concurrently`, an agent, CI), there is nowhere to
  ask, so every device gets `403`, and the command says so at the start. Run it in a terminal window of its own.
- `startIosMitmProxy` in your own script does not ask: there a private address is enough, and `allowClient` narrows it. The terminal names each device once.
- A name is resolved once and the connection goes to the address that was checked, so a name that later points at `localhost` does not get through.
- The proxy does not follow redirects: the phone gets them and asks again, by the same rules.
- `ios_webkit_debug_proxy` (`devtools`, `--logs`) is a separate program. It listens on every network as well (ports `9221`, `9222` and
  up, seen in [its source](https://github.com/google/ios-webkit-debug-proxy/blob/master/src/socket_manager.c)), without a password: whoever
  reaches these ports controls the inspected page. Turn on the firewall of the computer on a shared network.

Covered by tests, by runs from the computer's own network address and by a run of the question in a terminal on Linux, not checked with an iPhone.

### What the proxy takes on at once

An ordinary phone does not meet these limits; they keep a stuck app or a broken page from taking the computer's memory and
sockets. They are fixed and have no setting. The terminal says when the connection, request or body limit is met.

| What                                     | Limit                           | Over it                                                                                |
| ---------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------- |
| Connections from phones                  | 1024                            | the new one is refused                                                                 |
| Connections from one phone               | 768, and 1000 new ones in 10 s  | the new one is refused                                                                 |
| Requests to the `--remote` host at once  | 256, from one phone 192         | `503`                                                                                  |
| One request body (an upload)             | 256 MiB                         | `413`                                                                                  |
| All request bodies at once               | 512 MiB                         | `503`                                                                                  |
| Reaching a host                          | 15 s                            | the connection closes                                                                  |
| TLS handshake and the first request      | 60 s                            | the connection closes                                                                  |
| An HTTP connection without a byte        | 10 min                          | the connection closes                                                                  |
| Silence of the local server in an answer | 5 min                           | `502`, or the answer breaks off; `EventSource` connects again by itself                |
| A tunnel to another host without a byte  | 1 h                             | the tunnel closes                                                                      |
| A hot reload WebSocket                   | none, it may be silent for days | a phone that is gone is noticed by TCP keep-alive, which starts after 5 min of silence |

Answers have no size limit: they pass through as they come, no faster than the phone takes them, so Server-Sent Events
reach the page too. When the page leaves, its request to the local server is cancelled. Covered by tests and by runs with
`curl`, not checked with an iPhone.

### How the proxy flow works, step by step

`webview-lens dev --platform ios` starts one HTTP proxy on your Mac (port `8888`). The iPhone sends
**all** its Wi-Fi traffic there; the proxy decrypts only the `--remote` host with its own CA and serves
it from your local dev server, and tunnels every other host untouched.

| Step | On the iPhone                                                                         | You should see                                                     |
| ---- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 1    | Safari: **`http://<mac-ip>:8888/`** (http, not https)                                 | "webview-lens iOS setup" with a profile button                     |
| 2    | Download the profile, then Settings → General → VPN & Device Management → install     | "webview-lens stand.example.com" installed                         |
| 3    | Settings → General → About → Certificate Trust Settings → enable full trust           | the switch for "webview-lens stand.example.com" is on              |
| 4    | Settings → Wi-Fi → (i) → Configure Proxy → **Manual**: Server `<mac-ip>`, Port `8888` | the terminal asks about the phone: press **`y`**                   |
| 5    | Safari: **`http://webview-lens.check/`**                                              | **Proxy: OK** (and `proxy check OK` in the terminal)               |
| 6    | Safari: **`https://<remote-host>/__webview-lens/ok`**                                 | **Interception: OK** (and `interception check OK` in the terminal) |
| 7    | Open the app (or the stand in Safari)                                                 | your local build, with request lines (`200 GET /`) in the terminal |
| 8    | When done: Configure Proxy → **Off**                                                  | normal internet without the Mac                                    |

### When it does not work

| Symptom                                                               | Cause                                                                  | Fix                                                                                                                                                                               |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Safari cannot open `https://<mac-ip>:8888/` (TLS error)               | the proxy port speaks plain HTTP                                       | open `http://<mac-ip>:8888/`                                                                                                                                                      |
| `http://webview-lens.check/` does not open                            | the iPhone does not use the proxy                                      | Configure Proxy → Manual on the Wi-Fi network you are on; Server = the IP the terminal prints (check for typos), Port `8888`. "Not let in" on the page: press `y` in the terminal |
| The check opens but `…/__webview-lens/ok` shows "Not Private"         | the CA is installed but not trusted                                    | step 3: Certificate Trust Settings → enable full trust                                                                                                                            |
| Both checks pass, the app still shows the stand                       | the app pins its certificates, or the page came from a cache           | test build without SSL pinning; reload the screen (or press Enter in the terminal)                                                                                                |
| No `200 GET …` lines, only `[console…]` lines                         | `--logs` runs over USB, the page itself does not go through the proxy  | step 5 first                                                                                                                                                                      |
| `MITM FAIL … (UNABLE_TO_VERIFY_LEAF_SIGNATURE)` for `--bypass` paths  | the stand uses a private CA that Node does not trust                   | start with `NODE_EXTRA_CA_CERTS=/path/to/stand-ca.pem`                                                                                                                            |
| `No device has connected to the proxy at … in 30 s`                   | the iPhone does not reach this computer                                | the same Wi-Fi, not a guest network that isolates devices, no VPN on the phone ([details](troubleshooting.md#the-phone-cannot-reach-your-computer-keep-them-on-one-network))      |
| `This computer's network address changed: A → B`                      | another network or a new DHCP lease                                    | Configure Proxy → Server B                                                                                                                                                        |
| `Proxy refused client … (not a private network)`                      | the client is not on a private network                                 | use the Mac's LAN IP on the same Wi-Fi                                                                                                                                            |
| `Devices on the network cannot use the proxy: there is no terminal …` | input or output of the command is redirected                           | run it in a terminal window of its own                                                                                                                                            |
| `Proxy refused … → localhost:4000: only programs on this computer …`  | the app asks for a server on `localhost` that is not the `--local` one | let that server listen on the network (`0.0.0.0`) and use `http://<mac-ip>:4000` in the app                                                                                       |
| No internet on the iPhone after you stopped `dev`                     | the Wi-Fi proxy still points at the Mac                                | Configure Proxy → Off                                                                                                                                                             |

## Windows: not checked with an iPhone yet

Every [recorded check](verification.md) with an iPhone was made from a Mac. The code for Windows is written and its tests pass
there, but nobody has recorded a run with an iPhone, so this is what is known and what is not.

| What                                              | On Windows                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev` without `--logs`, `cert`                    | Need neither Apple's software nor `ios_webkit_debug_proxy`: the iPhone reaches the computer over Wi-Fi. The tests of the proxy ran on Windows in CI. **Not checked:** an iPhone as the client. Windows may ask whether Node.js may accept connections: without that, the iPhone cannot reach the proxy. |
| `devtools`, `--logs`, `vitals`, `keyboard`, `mcp` | Need Apple's service at `127.0.0.1:27015` and `ios_webkit_debug_proxy`. **Not checked** with either of them, nor with an iPhone: only tests with stand-ins ran.                                                                                                                                         |
| `doctor`, `devices`                               | **Not checked:** the real service with an iPhone.                                                                                                                                                                                                                                                       |
| Apple Devices instead of iTunes                   | **Not checked.** [`ios_webkit_debug_proxy`](https://github.com/google/ios-webkit-debug-proxy#windows) says that it works on Windows and asks for iTunes.                                                                                                                                                |

The tests ran in CI on Windows Server with Node.js 22, 24 and 26, last for version 0.4.2; what has changed since runs there
before the next release.

If you want to try it:

1. Install **iTunes** or **Apple Devices** from the Microsoft Store.
2. Install `ios_webkit_debug_proxy` with [Scoop](https://scoop.sh): `scoop bucket add extras`, then `scoop install ios-webkit-debug-proxy`.
3. Plug the iPhone in, unlock it, tap **Trust**, then run `npx webview-lens doctor --platform ios`.

Whether it worked or not, [tell us](https://github.com/damilurg/webview-lens/issues/new) the versions of Windows and iOS,
iTunes or Apple Devices, and what `doctor` printed.

## Linux: not checked with an iPhone yet

None of the [recorded checks](verification.md) with an iPhone was made from Linux. There the commands were run without an
iPhone (Ubuntu 24.04, Node.js 22, 2026-12-24), so this is what is known and what is not.

| What                                                        | On Linux                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dev` without `--logs`, `cert`                              | Need neither `usbmuxd` nor `ios_webkit_debug_proxy`: the iPhone reaches the computer over Wi-Fi. The setup page, both proxy checks, a page from the local server and a hot reload WebSocket answered to `curl` on the same computer. **Not checked:** an iPhone as the client. |
| `devtools`, `--logs`, `vitals`, `keyboard`, `mcp`           | Need both programs. **Not checked** with either of them, nor with an iPhone: only tests and stand-ins that follow their source code were run.                                                                                                                                  |
| `doctor`, `devices`                                         | Run without `usbmuxd` and with a stand-in for it. **Not checked:** the real `usbmuxd` with an iPhone.                                                                                                                                                                          |
| A command started before the iPhone is plugged in           | Does not connect later. By default `usbmuxd` runs only while an iPhone is plugged in, and `ios_webkit_debug_proxy` exits when it starts without `usbmuxd`. Plug the iPhone in first; after unplugging it, start the command again.                                             |
| An iPhone without a cable (`devtools`, `--logs` and others) | Does not work: `usbmuxd` on Linux finds iPhones on USB only.                                                                                                                                                                                                                   |

The last two rows follow the source code of [`usbmuxd`](https://github.com/libimobiledevice/usbmuxd) and
[`ios_webkit_debug_proxy`](https://github.com/google/ios-webkit-debug-proxy); both projects say that they work on Linux.

If you want to try it:

1. Install `usbmuxd`: `sudo apt install usbmuxd` on Debian and Ubuntu, `sudo dnf install usbmuxd` on Fedora.
2. Install `ios_webkit_debug_proxy`: `brew install ios-webkit-debug-proxy` ([Homebrew](https://formulae.brew.sh/formula/ios-webkit-debug-proxy)
   has builds for Linux), or [build it from source](https://github.com/google/ios-webkit-debug-proxy#linux). Ubuntu 24.04 has no package for it.
3. Plug the iPhone in, unlock it, tap **Trust**, then run `npx webview-lens doctor --platform ios`.

Whether it worked or not, [tell us](https://github.com/damilurg/webview-lens/issues/new) the distribution, the iOS version and
what `doctor` printed.
