<div align="center">

# webview-lens

[![npm version](https://img.shields.io/npm/v/webview-lens?logo=npm&color=cb3837)](https://www.npmjs.com/package/webview-lens)
[![npm downloads](https://img.shields.io/npm/dm/webview-lens?logo=npm)](https://www.npmjs.com/package/webview-lens)
[![CI](https://github.com/damilurg/webview-lens/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/damilurg/webview-lens/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/damilurg/webview-lens?logo=github)](https://github.com/damilurg/webview-lens/releases/latest)
[![npm provenance](https://img.shields.io/badge/npm-provenance-2ea44f?logo=sigstore&logoColor=white)](https://www.npmjs.com/package/webview-lens#provenance)
<br>
[![node](https://img.shields.io/node/v/webview-lens?logo=nodedotjs&logoColor=white)](https://www.npmjs.com/package/webview-lens)
[![types](https://img.shields.io/npm/types/webview-lens?logo=typescript&logoColor=white)](https://www.npmjs.com/package/webview-lens)
[![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](https://www.npmjs.com/package/webview-lens?activeTab=dependencies)
[![platforms](https://img.shields.io/badge/WebView-Android%20%7C%20iOS-6f42c1)](https://github.com/damilurg/webview-lens/blob/main/docs/ios.md)
[![license](https://img.shields.io/npm/l/webview-lens)](https://github.com/damilurg/webview-lens/blob/main/LICENSE)

**[Сайт](https://damilurg.github.io/webview-lens/ru/)** · [Быстрый старт](getting-started.md) · [Рецепты](recipes.md) · [Настройка iOS](ios.md) · [SSR и SSG](ssr.md) · [RUM](rum.md) · [npm](https://www.npmjs.com/package/webview-lens) · [Changelog](../../CHANGELOG.md) · [Сообщить об ошибке](https://github.com/damilurg/webview-lens/issues/new)

[English](../../README.md) | **Русский**

</div>

<p align="center"><img src="https://raw.githubusercontent.com/damilurg/webview-lens/main/.github/assets/demo.gif" alt="webview-lens devtools --logs: Chrome DevTools и логи в терминале для WebView-страницы приложения на телефоне" width="900"></p>

**Веб-страницу внутри мобильного приложения отлаживать труднее всего.** `chrome://inspect` теряет её
при каждом перезапуске приложения, инспектор Safari требует Mac, приложение не может открыть ваш
`localhost`, а логи остаются на телефоне.

`webview-lens` — консольная утилита (и три небольших браузерных модуля) для такой страницы в
**Android WebView и iOS WKWebView**, с **macOS, Windows или Linux** (iPhone с
[Windows](ios.md#windows-с-iphone-пока-не-проверено) и [Linux](ios.md#linux-с-iphone-пока-не-проверено) пока не проверен):

- **Chrome DevTools на постоянном `http://localhost:3300`**: после перезапуска приложения один клик
  по _Reconnect DevTools_ возвращает ту же вкладку на новую страницу. В том числе для iPhone.
- **Ваш локальный dev-сервер внутри приложения** под его настоящим HTTPS-адресом, с горячей
  перезагрузкой, сессионной кукой и JS-bridge. Без правок приложения и фронтенда.
- **`console.log`, ошибки и упавшие запросы страницы в вашем терминале.**
- **Core Web Vitals, замеренные на телефоне**, с бюджетами, которые роняют CI.
- **Клавиатура:** видно, что перекрывает экранная клавиатура; поля и закреплённые панели остаются над ней.
- **RUM для продакшена:** Web Vitals реальных пользователей по типу контейнера, с эндпоинтом для Prometheus.
  **Ноль runtime-зависимостей.**

```bash
npm i -D webview-lens
npx webview-lens doctor            # чего не хватает на компьютере и на телефоне
npx webview-lens devtools --logs   # затем откройте http://localhost:3300 в Chrome
```

**Работает с любым приложением, где есть WebView:** нативные Android (Kotlin/Java) и iOS
(Swift/Objective-C), Capacitor, Cordova / Ionic, React Native WebView, Flutter `webview_flutter`,
встроенные браузеры супер-приложений, если в тестовой сборке включена отладка WebView. Dev-серверы:
Vite, Next.js, Nuxt, SvelteKit, Angular, Webpack или любой HTTP-сервер.

## Что внутри

| Компонент                   | Назначение                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webview-lens init`         | Определяет сборщик (`next`, `nuxt`, `sveltekit`, `angular`, `vite`, `webpack`) и создаёт `webview-lens.config.json`                                                                                                                                                                                                                                                                                                           |
| `webview-lens dev`          | Подменяет HTTPS-домен стенда вашим локальным dev-сервером (Android: CDP `Fetch`; iOS: selective HTTPS MITM) с HMR и `--logs`; `--transport wifi` держит Android-телефон без кабеля, в том числе после обрыва сети (пока проверено только тестами)                                                                                                                                                                             |
| `webview-lens devtools`     | Полноценный Chrome DevTools на **постоянном** `http://localhost:3300` (тот же адрес после перезапуска приложения; на iOS работает через WIP ↔ CDP мост)                                                                                                                                                                                                                                                                       |
| `webview-lens cert`         | Делает сертификат для одного стенда (на год, только для этого хоста) и выводит QR-код в терминал для установки `.mobileconfig` на тестовый iPhone; `cert remove` удаляет его                                                                                                                                                                                                                                                  |
| `webview-lens vitals`       | Лабораторные LCP, FCP, CLS, INP, TTFB, Long Tasks, JS Heap и `performance.mark` на реальном телефоне + `--throttle`, `--cpu` и CI-флаг `--budget`                                                                                                                                                                                                                                                                             |
| `webview-lens doctor`       | Пошаговая диагностика подключения (`adb`, `usbmuxd`, `ios_webkit_debug_proxy`, экран блокировки, доступные WebView)                                                                                                                                                                                                                                                                                                           |
| `webview-lens devices`      | Все телефоны, которые видит компьютер, Android и iPhone, по кабелю и по Wi-Fi: что сделать с недоступным и какой id передать в `--serial`                                                                                                                                                                                                                                                                                     |
| `webview-lens pair android` | Подключает телефон на Android 11+ по Wi-Fi по коду с его экрана, без кабеля; пока проверено только тестами: [Начало работы](getting-started.md#без-кабеля-android-11)                                                                                                                                                                                                                                                         |
| `webview-lens keyboard`     | Клавиатура страницы в WebView в реальном времени: высота, сколько страницы перекрыто, скрыто ли поле в фокусе, значения `--wl-*`; `--overlay` рисует это на телефоне                                                                                                                                                                                                                                                          |
| `webview-lens emulate ios`  | Страница в WebKit из Playwright (необязательный, ставится отдельно) с размером и касаниями iPhone: первый взгляд без телефона, это не iPhone: [Начало работы](getting-started.md#без-iphone-страница-в-webkit)                                                                                                                                                                                                                |
| `webview-lens audit`        | `audit keyboard`: что закроет клавиатура, с имитацией в том же WebKit или на телефоне. `audit screen`: выглядит ли страница как на сохранённом снимке. `audit --budget`: успевает ли она показаться вовремя. Можно после формы, на медленной сети или без сети (имитация). JSON, JUnit XML и снимки для CI: [Рецепты](recipes.md#в-ci-отчёты-и-снимки)                                                                        |
| `webview-lens bridge check` | Контракт между страницей и нативным приложением в одном JSON-файле: верен ли он и что сломает его новая версия. См. [Контракт между страницей и приложением](bridge.md)                                                                                                                                                                                                                                                       |
| `webview-lens rum compare`  | Стал ли новый релиз медленнее для настоящих пользователей: по метрикам, контейнерам и страницам, из отчётов `webview-lens/rum/server`; мало событий — это «мало данных», а не успех. Пока проверено только тестами: [гайд по RUM](rum.md#стал-ли-новый-релиз-медленнее-rum-compare)                                                                                                                                           |
| `webview-lens reproduce`    | Открывает на вашем телефоне страницу, которая стала медленнее для настоящих пользователей, и говорит, какая доля их посещений была такой же быстрой: видно, насколько телефон к ним близок. Пока проверено только тестами: [гайд по RUM](rum.md#замедлившаяся-страница-на-вашем-телефоне-reproduce)                                                                                                                           |
| `webview-lens mcp`          | MCP-сервер для ИИ-агентов (Claude Code, Cursor, Codex): консоль, элементы, снимок и перезагрузка страницы, секреты вырезаны из текста; пока проверен только тестами: [ИИ-агенты](agents.md)                                                                                                                                                                                                                                   |
| `webview-lens/rum`          | Браузерный клиент (0 `node:*` импортов): Web Vitals, кастомные тайминги, глобальные ошибки, `detectWebViewEnv`, контекстные теги; по желанию очередь с отправкой пачками и общей выборкой ([RUM](rum.md#доставка-очередь-пачки-и-общая-выборка))                                                                                                                                                                              |
| `webview-lens/rum/server`   | Edge-safe Fetch API хендлеры (`Request → Response`), адаптер `toNodeHandler` для Express/NestJS, агрегатор `createRumAggregator` (`p50`/`p75`/`p95`) и Prometheus `/metrics`; по желанию числа по релизам и часам и общий p75 по нескольким серверам ([гайд по RUM](rum.md#несколько-серверов-релизы-и-окна-времени)); очереди к своим хранилищам ([гайд по RUM](rum.md#куда-отправлять-prometheus-grafana-и-своё-хранилище)) |
| `webview-lens/viewport`     | Браузерные помощники для экранной клавиатуры: CSS-переменные `--wl-keyboard-inset`, `--wl-viewport-height`, `--wl-scroll-room` и поле в фокусе над клавиатурой и закреплёнными панелями, Android и iOS                                                                                                                                                                                                                        |
| `--verbose`, `--log-file`   | Что делает сам webview-lens (вызовы adb, port forward, сокеты, решения прокси), в stderr или в JSON Lines; консоль страницы остаётся в DevTools                                                                                                                                                                                                                                                                               |

**Как проверено:** каждое утверждение с телефонами, приложениями, командами, замерами и тестом, который его охраняет: [verification.md](verification.md).

## Требования

| Компонент                        | Минимум                                                                                            | Примечания                                                                                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js для CLI                  | **22.4**                                                                                           | Проверяется в CI на **22, 24 и 26** (Linux, macOS, Windows). Node 20 не поддерживается: нет глобального `WebSocket`, EOL.                                                  |
| Node.js для разработки проекта   | **22.18**                                                                                          | Тесты запускают `.ts` напрямую; `.nvmrc` указывает 26.                                                                                                                     |
| `webview-lens/rum` (на странице) | **Chrome / Android WebView 80**, **Safari / iOS 13.4**                                             | Синтаксис ES2020; сборщик может транспилировать ниже.                                                                                                                      |
| `webview-lens/rum/server`        | любая среда с Fetch API                                                                            | Node 18.17+, Edge, Bun, Deno, Cloudflare Workers.                                                                                                                          |
| `adb`                            | Android platform-tools с `adb reverse`                                                             | Ищется автоматически в `ADB`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, Android SDK, `PATH` и `~/Downloads`.                                                                     |
| Android                          | **5.0** (API 21)                                                                                   | `adb reverse` (для `--hmr-port`) требует 5.0; старый `ps` в Android 5–7 поддерживается.                                                                                    |
| Android System WebView / Chrome  | `devtools`: любой отлаживаемый WebView · `dev`: **80** · `vitals`: **77** (LCP, CLS), **96** (INP) | CDP `Fetch` (74+) и внедряемый мост WebSocket (80+). На Android 7+ WebView обновляется через Google Play.                                                                  |
| iOS                              | **16.4** с `webView.isInspectable = true`                                                          | На более старых iOS инспектировать можно только development-сборки, запущенные из Xcode. `dev` (MITM) работает на любой iOS, доверяющей пользовательскому CA.              |
| Компьютер                        | macOS, Windows 10/11, Linux                                                                        | iOS: macOS (`ios_webkit_debug_proxy`). [Windows](ios.md#windows-с-iphone-пока-не-проверено) и [Linux](ios.md#linux-с-iphone-пока-не-проверено) с iPhone пока не проверены. |
| Фронтенд                         | любой фреймворк или обычный HTML                                                                   | Пресеты для Next.js, Nuxt, SvelteKit, Angular, Vite, Webpack.                                                                                                              |

Версии Node.js проверяются в CI. Минимумы на стороне телефона следуют из возможностей протоколов и
браузерных API, которые использует `webview-lens`.

**Настройка телефона:**

- **Android:** включена отладка по USB (или отладка по Wi-Fi и `webview-lens pair android`, Android 11+), тестовая сборка вызывает `WebView.setWebContentsDebuggingEnabled(true)`.
- **iOS (macOS; Windows и Linux с iPhone пока не проверены):** в тестовой сборке выставлено `webView.isInspectable = true`, на iPhone включён _Настройки → Safari → Дополнительно → Веб-инспектор_. Для `devtools`/`vitals`/`--logs` нужен `ios_webkit_debug_proxy` (запускается автоматически) и Apple Devices / iTunes на Windows. Подробнее: [docs/ru/ios.md](ios.md).

## Быстрый старт

```bash
npm i -D webview-lens
npx webview-lens init --remote https://stand.example.com
npx webview-lens doctor
npx webview-lens dev
```

Пакет также зеркалируется в [GitHub Packages](https://github.com/damilurg/webview-lens/pkgs/npm/webview-lens) как `@damilurg/webview-lens` (нужны `@damilurg:registry=https://npm.pkg.github.com` в `.npmrc` и GitHub-токен с правом `read:packages`).

## Локальный dev-сервер внутри нативного приложения

```bash
# Android (автоопределение Vite / Next.js / Webpack / Nuxt / Angular)
npx webview-lens dev http://localhost:5173 --cmd "npm run dev" --logs

# iOS (один раз для каждого стенда: `npx webview-lens cert --remote <url>` и его профиль на iPhone)
npx webview-lens dev http://localhost:5173 --platform ios --remote https://stand.example.com --cmd "npm run dev" --logs
```

Основные опции (можно зафиксировать в `webview-lens.config.json` или указать через `--config <file>`):

- `--platform auto|android|ios` — выбор платформы (`auto` сам подхватит подключённый телефон).
- `--preset auto|next|nuxt|sveltekit|angular|vite|webpack|generic` — пресеты HMR WebSocket и фильтрации шума статики.
- `--forwarded` — отправляет SSR-серверу `X-Forwarded-Host/Proto` стенда, чтобы абсолютные URL, canonical и OAuth-колбэки указывали на стенд. Работает с SSR dev-серверами, production-сборками и статикой (SSG): см. [docs/ru/ssr.md](ssr.md).
- `--allow-credentials` — передаёт cookies и токены стенда и на локальный сервер на другом компьютере. Без флага их получает только сервер на этом же компьютере: см. [Быстрый старт](getting-started.md#локальный-сервер-на-другом-компьютере). Только флаг, в конфиге такого ключа нет.
- `--remote <url>` — origin стенда для подмены (на Android определяется автоматически по открытому WebView; на iOS обязателен).
- `--remote-base /shop` и `--local-base /` — маппинг subpath стенда на корень локального сервера (с перезаписью URL, `Referer` и `Location`).
- `--ws <prefix>` — префиксы WebSocket для моста через CDP на Android (повторяемый флаг).
- `--hmr-port <n>` — мост для отдельного порта HMR (Vite/Webpack) поверх CDP + автоматический `adb reverse`.
- `--quiet <prefix>` — скрытие шумных статических путей из лога; `--bypass <prefix>` — пропуск путей напрямую на стенд.
- `--sse fail|continue` — защита от зависания CDP `Fetch` на бесконечных `text/event-stream` ответах.
- `--logs` — стриминг `console.*`, необработанных исключений (1-based `path:line:col`) и 4xx/5xx / упавших сетевых запросов прямо в терминал.
- `--serial <id>` (или `ANDROID_SERIAL`) — выбор конкретного устройства; `--app <package>` — закрепление за нужным Android-пакетом.
- **Enter** перезагружает страницу на Android. **Ctrl+C** завершает работу и останавливает сервер, запущенный через `--cmd`.

## Несколько устройств одновременно

Один процесс `webview-lens` обслуживает одно устройство: запускайте по процессу на устройство, со
своими портами. Локальный dev-сервер общий: все телефоны получают ваш код, и одна правка
перезагружает их все по HMR (проверено на Android-телефоне и iPhone одновременно).

| Устройства       | Запуск                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Android + iPhone | `dev --platform android --link-port 3300 …` и `dev --platform ios --serial <udid> …` в двух терминалах                  |
| Два Android      | `--serial A --port 9223 --link-port 3300` и `--serial B --port 9224 --link-port 3301`                                   |
| Два iPhone       | `--serial A --link-port 3300` и `--serial B --link-port 3301`; для `dev` оба iPhone могут ходить через один MITM-прокси |

Если двум Android передать один и тот же `--port`, вторая команда остановится и подскажет порты, так что
она не подключится к странице чужого телефона. Проброшенные порты команда освобождает при выходе.

С двумя iPhone запустите `ios_webkit_debug_proxy` сами в отдельном терминале: прокси, который запустил
`webview-lens`, останавливается вместе с этим процессом, и второй процесс потеряет свой iPhone.

## DevTools на постоянном адресе

```bash
npx webview-lens devtools --logs
npx webview-lens devtools --platform ios --logs
```

Открывает Chrome DevTools на `http://localhost:3300` — закладка не ломается после перезапуска приложения и смены PID/pageId. На iOS встроенный RFC 6455 WebSocket-мост переводит WebKit Inspector Protocol (WIP) ↔ Chrome DevTools Protocol (CDP), поэтому Chrome DevTools работает одинаково и на Windows, и на macOS. Для корпоративных сетей за VPN можно указать зеркало через переменную `DEVTOOLS_FRONTEND_ORIGIN`.

## Лабораторные Web Vitals и CI-бюджеты

```bash
npx webview-lens vitals / /events "/event/42" \
  --runs 3 --cold --throttle slow-4g --cpu 4 \
  --budget lcp=2500,cls=0.1 \
  --out reports/vitals.md
```

- Снимает медианы **LCP** (с DOM-элементом), **FCP**, **CLS** (со сдвигами ≥ 0.01), **INP** (при `--interact <s>`), **TTFB**, **Long Tasks**, **JS Heap** (Android) и кастомные `performance.mark`.
- При превышении любого порога `--budget` завершается с кодом выхода `1` — готово для CI и ферм устройств.
- `--budget mark:bridge-ready=500` задаёт бюджет для метки, которую ставит сама страница (`performance.mark('bridge-ready')`). Метка, которая не появилась, считается неизмеренной, и сборка падает. [Рецепты](recipes.md#в-ci-бюджет-для-метки-вашей-страницы)
- На iOS WKWebView неподдерживаемые движком WebKit метрики честно помечаются как `n/a`. Бюджет для такой метрики не считается пройденным: код выхода `1` и `not measured` в выводе, поэтому для iPhone задайте бюджет без `cls`.
- Для реальных цифр замеряйте production-сборку (`npm run build && npm start`), а не dev-сервер.

## Продакшен-RUM и Prometheus

### Клиент (`webview-lens/rum`)

<!-- example: examples/rum/client.js -->

```js
import {
    captureGlobalErrors,
    createErrorReporter,
    createTimingReporter,
    createVitalsReporter,
    detectWebViewEnv,
} from 'webview-lens/rum';
import { onCLS, onFCP, onINP, onLCP, onTTFB } from 'web-vitals';

// Versioned events without personal data; `preview` and `development` send nothing.
const envelope = { environment: 'production', release: '1.4.0' };
const context = () => ({ env: detectWebViewEnv() });
const report = createVitalsReporter({
    endpoint: '/api/vitals',
    path: () => '/event/:id', // supports both :param and [param]
    sampleRate: 1, // lower it in production, e.g. 0.5
    context,
    envelope,
});
[onCLS, onINP, onLCP, onFCP, onTTFB].forEach((on) => on(report));

export const reportTiming = createTimingReporter({
    endpoint: '/api/timings',
    context,
    envelope,
});
captureGlobalErrors(createErrorReporter({ endpoint: '/api/client-log', context, envelope }));
```

<!-- /example -->

### Сервер (`webview-lens/rum/server`)

Работает нативно в Fetch API средах (Next.js App Router, Hono, Bun, Deno, Cloudflare Workers) и в Express / NestJS / `node:http` через `toNodeHandler`:

<!-- example: examples/rum/server.ts -->

```ts
import http from 'node:http';

import {
    createClientLogHandler,
    createMetricsHandler,
    createRumAggregator,
    createTimingsHandler,
    createVitalsHandler,
    toNodeHandler,
} from 'webview-lens/rum/server';

const rum = createRumAggregator({ maxSamplesPerSeries: 1000, maxSeries: 200 });

const routes: Record<string, ReturnType<typeof toNodeHandler>> = {
    '/api/vitals': toNodeHandler(createVitalsHandler({ onMetric: (m) => rum.recordVital(m) })),
    '/api/timings': toNodeHandler(createTimingsHandler({ onTiming: (t) => rum.recordTiming(t) })),
    '/api/client-log': toNodeHandler(createClientLogHandler({ onLog: (e) => rum.recordError(e) })),
    '/metrics': toNodeHandler(createMetricsHandler(rum)), // Prometheus 0.0.4
};

export const server = http.createServer((req, res) => {
    const route = routes[new URL(req.url ?? '/', 'http://localhost').pathname];

    if (route) return void route(req, res);
    res.writeHead(404).end();
});
```

<!-- /example -->

### Демо

Два фрагмента выше — это [`examples/rum/client.js`](../../examples/rum/client.js) и [`examples/rum/server.ts`](../../examples/rum/server.ts), их копирует в README `npm run examples:sync` (CI падает, если они разошлись). Запуск целиком:

```bash
npm run demo:rum   # выведет адрес (3000 или следующий свободный порт; PORT=… чтобы задать)
```

## Программный API и бенчмарки

Все модули CLI экспортируются из `webview-lens` (`createAndroidDriver`, `createIosDriver`, `resolveDriver`, `startOverride`, `startIosMitmProxy`, `startDevtoolsLink`, `startIosDevtoolsLink`, `measureVitals`, `parseBudgets`, `checkBudgets`, `renderQrTerminal`, `loadProjectConfig` и др.).

Запуск тестов (unit + BDD + ISO/RFC + инварианты) и микробенчмарков:

```bash
npm run verify
npm run bench
```

## Частые вопросы

Ответы с кодом для каждого случая — на странице [Проблемы WebView и решения](troubleshooting.md):

- [WebView не видно в `chrome://inspect`](troubleshooting.md#webview-не-видно-в-chrome-inspect)
- [DevTools отключаются при каждом перезапуске приложения](troubleshooting.md#devtools-отключаются-при-каждом-перезапуске-приложения)
- [Отладка iOS WKWebView на Windows](troubleshooting.md#отладка-ios-wkwebview-на-windows)
- [Открыть локальный dev-сервер внутри приложения](troubleshooting.md#открыть-локальныи-dev-сервер-внутри-приложения)
- [Логи `console.log` из WebView в терминале](troubleshooting.md#логи-console-log-из-webview-в-терминале)
- [Клавиатура закрывает поле ввода в WebView](troubleshooting.md#клавиатура-закрывает-поле-ввода-в-webview)
- [Замерить Core Web Vitals внутри приложения](troubleshooting.md#замерить-core-web-vitals-внутри-приложения)
- [Web Vitals реальных пользователей WebView-приложения](troubleshooting.md#web-vitals-реальных-пользователеи-webview-приложения)
- [Capacitor, Cordova, Ionic, React Native, Flutter](troubleshooting.md#работает-ли-с-capacitor-cordova-ionic-react-native-и-flutter)

## Альтернативы

Чем отличается от `chrome://inspect`, Safari Web Inspector, `ios_webkit_debug_proxy`, Eruda /
vConsole и HTTP-прокси, и когда лучше выбрать один из них: [alternatives.md](alternatives.md).

## Документация

- Быстрый старт (установка, переменные окружения, Android и iOS по шагам): [docs/ru/getting-started.md](getting-started.md) ([EN](../getting-started.md))
- Проблемы WebView и решения: [docs/ru/troubleshooting.md](troubleshooting.md) ([EN](../troubleshooting.md)) · альтернативы: [docs/ru/alternatives.md](alternatives.md) ([EN](../alternatives.md))
- Как каждое утверждение проверено на реальных телефонах: [docs/ru/verification.md](verification.md) ([EN](../verification.md))
- Рецепты (клавиатура, safe areas, авторизация WebView, JS-bridge, загрузка файлов, управление webview-lens из кода): [docs/ru/recipes.md](recipes.md) ([EN](../recipes.md))
- Примеры приложений, чтобы запустить и скопировать: [Capacitor](../../examples/capacitor/README.ru.md), [React Native](../../examples/react-native/README.ru.md) (на телефоне ещё не проверены)
- Контракт моста с нативным приложением, его форма и сравнение версий: [docs/ru/bridge.md](bridge.md) ([EN](../bridge.md))
- ИИ-агенты (Claude Code, Cursor, Codex) и страница на телефоне: [docs/ru/agents.md](agents.md) ([EN](../agents.md))
- Как это работает: [docs/ru/how-it-works.md](how-it-works.md) ([EN](../how-it-works.md))
- Архитектура кода и правила: [ARCHITECTURE.md](../../ARCHITECTURE.md) · участие в разработке: [CONTRIBUTING.md](../../CONTRIBUTING.md)
- Настройка iOS WKWebView (macOS и Windows): [docs/ru/ios.md](ios.md) ([EN](../ios.md))
- SSR и SSG (Next.js, Nuxt, SvelteKit, Angular): [docs/ru/ssr.md](ssr.md) ([EN](../ssr.md))
- Продакшен-RUM и Prometheus: [docs/ru/rum.md](rum.md) ([EN](../rum.md))
- RUM с Prometheus и дашбордом Grafana в Docker Compose: [examples/rum/self-hosted](../../examples/rum/self-hosted/README.ru.md)
- Соответствие стандартам ISO / RFC: [docs/ru/standards.md](standards.md) ([EN](../standards.md))
- История релизов: [CHANGELOG.md](../../CHANGELOG.md)

## Ограничения

- В тестовых сборках должна быть включена отладка WebView (`WebView.setWebContentsDebuggingEnabled(true)` на Android; `webView.isInspectable = true` на iOS 16.4+) и отключён SSL Pinning для iOS MITM-подмены.
- iOS `WKWebView`: в WebKit нет событий layout-shift, поэтому `CLS` — `n/a`. `LCP` и Event Timing (для `INP`) есть только в свежих iOS: LCP измерен на iOS 26.6, на старых версиях — `n/a`. `--throttle`, `--cpu` и `JS Heap` работают только на Android (CDP).
- `dev` на Android заменяет то, что приходит из сети. Файлы, которые приложение отдаёт своему WebView само (Capacitor и Cordova на `https://localhost`), отвечают раньше: [что с этим делать](troubleshooting.md#dev-не-меняет-страницу-приложения-на-capacitor-или-cordova).
- Лабораторный INP учитывает только нажатия, сделанные во время `--interact`.
- Продакшен-метрики собираются через RUM; лабораторные цифры с dev-сервера завышены.

## Лицензия

Copyright © 2026 [damilurg](https://github.com/damilurg). Распространяется под лицензией [MIT](../../LICENSE).
