# webview-lens with Capacitor

**English** | [Русский](README.ru.md)

A small Capacitor app whose page comes from Vite on your computer: change the code, and the app on the
phone shows it, with the native bridge and the address of the released app (`https://localhost`) intact.

## What you need

- Node.js 24 or newer (Capacitor 9 asks for it).
- [Android Studio](https://developer.android.com/studio) 2026.1.4 or newer with an Android SDK. Open it once
  to finish the installation. If a command below does not find the SDK, set `ANDROID_HOME` to its folder.
- An Android phone with USB debugging on ([how](../../docs/getting-started.md#3-android)) and a cable.

## Run it

1. Get the example and its packages:

```bash
git clone https://github.com/damilurg/webview-lens.git
cd webview-lens/examples/capacitor
npm install
```

2. Make the Android project. Once is enough:

```bash
npm run build
npx cap add android
```

3. Connect the phone, then build and install the app. The first build takes a while:

```bash
npm run android:dev
```

The app opens and says that the page is not available (`ERR_CONNECTION_REFUSED`). That is right: nobody
serves it yet. Leave the command running.

4. In a second terminal, in the same folder:

```bash
npm run phone
```

It starts Vite and connects to the app. You should see `Override on: https://localhost → http://localhost:5173`
and `200 GET /`, and on the phone **This page comes from: your computer (Vite)**.

5. Change the heading in `index.html` and save: the phone shows it by itself. What the page writes to
   the console is in the second terminal, and Chrome DevTools for it are at `http://localhost:3300`.

**Open a native dialog** checks the bridge: Android shows its own dialog, not one drawn by the page.

Without a cable (Android 11+): [pair the phone](../../docs/getting-started.md#without-a-cable-android-11)
before step 3 and start step 4 like this:

```bash
npm run phone -- --transport wifi
```

## Why `--url https://localhost`

A Capacitor app has a small server of its own inside: it answers `https://localhost` from the files packed
into the app, before the request can reach webview-lens. `npm run android:dev` is
`cap run android --url https://localhost`: the same address, but the app leaves it to the network, and there
webview-lens answers with your code. The address does not change, so storage, cookies and everything that needs
a secure page work as in the released app.

`npm run android` installs the app with its own files, as you would release it. `npx webview-lens devtools --logs`
works with it as well; `npm run phone` cannot replace its page.

Capacitor's own live reload (`--url` with your computer's address) needs no webview-lens. The page then lives at
`http://192.168.…`: not a secure page, with other storage and cookies, and the phone has to reach your computer
over the network.

## In your own app

1. `npm i -D webview-lens`, and copy `webview-lens.config.json` with your `appId` in `app` and the address of your
   dev server in `local`.
2. Build your page and run `npx cap run android --url https://localhost`. Nothing in the app's code or its
   Capacitor config changes, so nothing of this can get into a release.

Capacitor 8 and older have no `--url`: set `server.url` to `https://localhost` in the Capacitor config, run
`npx cap sync android`, and take it out before a release.

## When it does not work

| You see                                                                     | What to do                                                                                            |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `Override on`, but no `200 GET /`; the page comes from the files in the app | the app was installed with `npm run android`: run `npm run android:dev`                               |
| `ERR_SDK_NOT_FOUND` or `SDK location not found`                             | set `ANDROID_HOME` to the Android SDK folder (Android Studio → Settings → Android SDK shows it)       |
| The page is not available                                                   | `npm run phone` is not running, or it waits: it says for what                                         |
| `Port 5173 is already in use`                                               | stop the other dev server, or change the port in both `vite.config.js` and `webview-lens.config.json` |
| Anything else                                                               | `npx webview-lens doctor`, then [WebView problems and fixes](../../docs/troubleshooting.md)           |

## iPhone

Not covered by this example. On iOS the app's address is `capacitor://localhost`, which `webview-lens dev` cannot
serve. DevTools and logs of the page (`npx webview-lens devtools --platform ios --logs`) need no such address,
but were not checked with Capacitor.

## What was checked

Without a phone so far (2026-12-24, Linux, Capacitor 9.2.1, Vite 8.4.5): the packages install, the page builds,
`cap add` and `cap run` go as far as the Gradle build. The Android app itself was not built. `npm run phone` was run
with the real Vite against a stand-in for the phone: the page, the logs, a call to a native plugin and hot reload.
That the app's own server answers first, and that `--url` turns it off, follows the source code of Capacitor and
Chromium.

## With webview-lens from this repository

To try changes that are not on npm yet:

```bash
(cd ../.. && npm ci && npm run build)
npm install --no-save ../..
```
