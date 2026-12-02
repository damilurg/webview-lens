# Demo clip for the README

One clip of 10–15 seconds, shown right under the title on GitHub and npm. It shows one thing: the page
inside a real app on a phone, open in Chrome DevTools on the computer, with its logs in the terminal.

## Setup before recording

- Android phone on USB (the Redmi works), the Kotlin or Flutter playground app with WebView debugging
  on. Android first: no CA or `ios_webkit_debug_proxy` to show.
- The phone mirrored on the computer with `scrcpy --window-title phone --stay-awake` (a real phone
  next to a laptop reads worse on video).
- One screen, three windows side by side: **terminal (left, ~35%)**, **phone mirror (middle, narrow)**,
  **Chrome on `localhost:3300` (right)**. 1600×900 or 1920×1080, nothing else on screen.
- Terminal: large font (18–20 pt), a short prompt (`PS1='$ '`), cleared history, dark or light theme
  that matches Chrome.
- A page in the app that logs something on a tap (for example a button in the Playground Shop page with
  `console.log('cart', items)` in its click handler).
- Do not show tokens, real hosts or account names: use the playground stand, not a work app.

## Shot list

| Time    | On screen                                                                                      | What it proves                    |
| ------- | ---------------------------------------------------------------------------------------------- | --------------------------------- |
| 0–3 s   | `webview-lens devtools --logs`: the page's earlier console lines arrive in the terminal        | one command                       |
| 3–8 s   | `localhost:3300` in Chrome: DevTools of the app's page, with the screencast of the phone       | real DevTools for the in-app page |
| 8–11 s  | `document.body.style.background = "gold"` in the Console: the page on the phone turns gold     | it is the page on the phone       |
| 11–13 s | "Ping native" tapped on the phone: the bridge's `pong` appears in the terminal and the Console | logs reach the computer           |
| 13–19 s | the app restarts (native sign-in again); one click on _Reconnect DevTools_ brings the tab back | same address after a restart      |

The current clip (`.github/assets/demo.gif`) was recorded on 2026-12-03 with the Kotlin playground app on
a Redmi Note 8 Pro, mirrored with `scrcpy`. The phone's home screen during the restart is cut out.

Cut anything that waits: no app cold start, no typing pauses. If the reconnect takes longer than ~2 s,
cut the wait or end the clip at 11 s.

## Recording and export

macOS: `Cmd+Shift+5` → "Record Selected Portion", or OBS. Then a GIF under ~5 MB (GitHub shows up to
10 MB, npm loads it on every page view):

```bash
ffmpeg -i demo.mov -vf "fps=12,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer" -loop 0 demo.gif
```

If it is larger: `fps=10`, `scale=800:-1`, or shorten the clip. Keep the text in the terminal and
DevTools readable at 900 px wide; that is the width it is shown at.

## Putting it in

1. Save the file as `.github/assets/demo.gif` (`.github/` is not in the npm package, so the tarball
   stays small).
2. In `README.md` and `docs/ru/README.md`, uncomment the `<img>` under the header. It uses an absolute
   `raw.githubusercontent.com` URL so the same image works on GitHub, on npm and on the website.
3. The image shows up once the commit is on `main`.

Optional later: an iPhone version of the same clip (`devtools --platform ios`), or a second clip for
`webview-lens dev` (edit a file, the app's page reloads under the real HTTPS address).
