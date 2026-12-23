# webview-lens with React Native

**English** | [Русский](README.ru.md)

A small React Native app (Expo) that shows a web page in `react-native-webview`. The app opens
`https://example.com`, and webview-lens puts the page from your computer in its place: change the code, and the
app on the phone shows it, with the address and the React Native bridge intact.

## What you need

- Node.js 22.13 or newer.
- [Android Studio](https://developer.android.com/studio) with an Android SDK, set up as in
  [Expo's guide](https://docs.expo.dev/get-started/set-up-your-environment/) (Android device, development build,
  built locally): it covers JDK 17 and `ANDROID_HOME`.
- An Android phone with USB debugging on ([how](../../docs/getting-started.md#3-android)), a cable and internet.

## Run it

1. Get the example and its packages:

```bash
git clone https://github.com/damilurg/webview-lens.git
cd webview-lens/examples/react-native
npm install
```

2. Connect the phone, then build and install the app. The first build takes a while:

```bash
npm run android
```

The app opens and shows **Example Domain**, the real page at that address. Leave the command running: it serves the
React Native code.

3. In a second terminal, in the same folder:

```bash
npm run phone
```

It starts Vite and connects to the app. You should see `Override on: https://example.com → http://localhost:5173`
and `200 GET /`, and on the phone **Hello from your computer**.

4. Change the heading in `web/index.html` and save: the phone shows it by itself. What the page writes to the
   console is in the second terminal, and Chrome DevTools for it are at `http://localhost:3300`.

**Send a message to the app** checks the bridge: the text in the dark bar on top is drawn by React Native.

Without a cable (Android 11+): [pair the phone](../../docs/getting-started.md#without-a-cable-android-11)
before step 2 and start step 3 like this:

```bash
npm run phone -- --transport wifi
```

## Which code is where

| Part                             | Served by                     | Change it                                        |
| -------------------------------- | ----------------------------- | ------------------------------------------------ |
| `App.tsx`: the app around a page | Metro, from `npm run android` | the app updates itself, webview-lens is not used |
| `web/`: the page in the WebView  | Vite, from `npm run phone`    | the page updates itself, through webview-lens    |

## In your own app

1. Set `webviewDebuggingEnabled={__DEV__}` on your `<WebView>`. This is the only change in the app.
2. `npm i -D webview-lens` where your web page lives, and copy `webview-lens.config.json`: `app` is your Android
   package, `remote` the address the app opens (`https://…`), `local` and `cmd` your dev server.
3. Open the screen with the WebView and run `npx webview-lens dev`.

A React Native app without Expo works the same way: the switch belongs to `react-native-webview`.

## When it does not work

| You see                                                              | What to do                                                                                                 |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `No debuggable WebView for app …`                                    | open the app on the phone; in your own app, check `webviewDebuggingEnabled` and `app` in the config        |
| `SDK location not found` or `Failed to resolve the Android SDK path` | set `ANDROID_HOME` to the Android SDK folder (Android Studio → Settings → Android SDK shows it)            |
| The page still says **Example Domain**                               | `npm run phone` is not running, or it waits: it says for what                                              |
| `Port 5173 is already in use`                                        | stop the other dev server, or change the port in both `web/vite.config.mjs` and `webview-lens.config.json` |
| Anything else                                                        | `npx webview-lens doctor`, then [WebView problems and fixes](../../docs/troubleshooting.md)                |

## iPhone

Not checked. `webviewDebuggingEnabled` works on iOS 16.4+ too, and `dev` goes through a proxy there:
[iOS setup](../../docs/ios.md).

## What was checked

Without a phone so far (2026-12-24, Linux, Expo SDK 58, React Native 0.88.2, react-native-webview 14.0.1, Vite 8.4.5):
the packages install, the types pass, Metro bundles the app and Expo makes the Android project. The Android app itself
was not built. `npm run phone` was run with the real Vite against a stand-in for the phone: the page, the logs, a message
to the app and hot reload.

## With webview-lens from this repository

To try changes that are not on npm yet:

```bash
(cd ../.. && npm ci && npm run build)
npm install --no-save ../..
```
