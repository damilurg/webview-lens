# Быстрый старт

От `npm install` до DevTools, локального dev-сервера и Web Vitals внутри настоящего приложения, на
Android и iOS. На каждом шаге сказано, что вы должны увидеть, чтобы было понятно, где вы.

## 1. Установка

```bash
npm i -D webview-lens     # Node.js 22.4+; больше ничего не ставится
npx webview-lens init     # создаёт webview-lens.config.json под ваш сборщик (необязательно)
```

### ES-модули и TypeScript

Пакет поставляется только как ES-модули, со своими типами для каждой точки входа (`webview-lens`,
`/rum`, `/rum/server`, `/viewport`); ставить `@types/webview-lens` не нужно, такого пакета нет.

| Ваш проект                                      | Что использовать                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| ES-модули (`"type": "module"`, `.mjs`, сборщик) | `import { … } from 'webview-lens'`                                                                                                  |
| CommonJS на Node 22.12+                         | `require('webview-lens')` работает (Node загружает ES-модули через `require`)                                                       |
| CommonJS на Node 22.4–22.11                     | `await import('webview-lens')` или Node 22.12+                                                                                      |
| TypeScript                                      | `"module": "nodenext"` (или `"moduleResolution": "bundler"`); в CommonJS-проекте TypeScript 5.8+, более старые версии выдают TS1479 |

Браузерным точкам входа (`/rum`, `/viewport`) нужны только типы DOM; `/rum/server` тоже обходится
без `@types/node`. Проверено на опубликованной 0.4.0 со `strict` и без `skipLibCheck`.

## 2. Сделайте WebView приложения отлаживаемым (тестовые сборки)

| Стек                      | Android                                                     | iOS (16.4+)                                                             |
| ------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| Нативный (Kotlin / Swift) | `WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)` | `webView.isInspectable = true`                                          |
| Flutter `webview_flutter` | `AndroidWebViewController.enableDebugging(true)`            | `(controller.platform as WebKitWebViewController).setInspectable(true)` |
| React Native WebView      | проп `webviewDebuggingEnabled`                              | проп `webviewDebuggingEnabled`                                          |
| Capacitor / Cordova       | включено в debug-сборках                                    | включено в debug-сборках                                                |

Без этого WebView нигде не появится; `doctor` об этом скажет.

Готовые приложения, чтобы запустить и взять за образец: [Capacitor](../../examples/capacitor/README.ru.md) и
[React Native](../../examples/react-native/README.ru.md).

## 3. Android

1. Телефон: **Настройки → О телефоне → 7 раз нажать на номер сборки**, затем **Для разработчиков →
   Отладка по USB**. На Xiaomi / MIUI ещё **Установка через USB** и **Отладка по USB (настройки безопасности)**.
2. Подключите кабель, разрешите компьютер на телефоне, откройте экран с WebView.
3. Проверьте:

```bash
npx webview-lens doctor
```

Должно быть `✓ phone connected`, `✓ app on screen: <ваш пакет>` и `✓ debuggable WebViews: …`.
`adb` находится сам (Android SDK, `ANDROID_HOME`, `PATH`, `~/Downloads`); если он в другом месте, задайте `ADB`.

4. Работайте:

```bash
npx webview-lens devtools --logs                                  # DevTools на http://localhost:3300
npx webview-lens dev http://localhost:5173 --remote https://stand.example.com
npx webview-lens vitals / /catalog --runs 3 --budget lcp=2500
```

`dev` оставляет WebView на HTTPS-домене стенда и отвечает на его запросы вашим dev-сервером: на
странице ваш локальный код, с cookies стенда и настоящим нативным bridge.

### Локальный сервер на другом компьютере

Сервер на этом же компьютере получает cookies и токены стенда, поэтому вход в приложении сохраняется. Сервер по адресу
другого компьютера (`dev http://192.168.1.20:3000`, виртуальная машина, WSL или контейнер по собственному адресу) получает
запросы без них: без `Cookie`, `Authorization`, `X-Api-Key` и других заголовков с токеном. Его страницы открываются как для
посетителя без входа, и терминал говорит почему. Если вы доверяете тому компьютеру и сети до него:

```bash
npx webview-lens dev http://192.168.1.20:3000 --remote https://stand.example.com --allow-credentials
```

- Этот компьютер: `localhost`, `127.0.0.1`, `0.0.0.0`, любой его нынешний адрес в сети и имя, которое ведёт только на них.
  То, что стоит за `localhost` на другой машине (SSH-туннель, опубликованный порт контейнера), считается этим компьютером.
- По `http://` cookie может прочитать каждый, кто есть на пути. SSH-туннелю на `localhost` флаг не нужен, и он шифруется.
- Не передаются только заголовки. То, что страница сама пишет в адрес или в форму, уходит на ваш сервер, как и раньше.
- Это флаг, а не ключ `webview-lens.config.json`: такое не должен решать конфиг, который пришёл вместе с проектом. В
  `startOverride` и `startIosMitmProxy` это `allowCredentials: true`.
- `emulate`, `audit`, `vitals` и отчёты не получают их никогда и этот флаг не принимают.

Проверено тестами с заменителями телефона; на телефоне ещё нет.

### Без кабеля (Android 11+)

Телефон и компьютер должны быть в одной сети Wi-Fi. Связать их нужно один раз:

1. На телефоне: **Настройки → Для разработчиков → Отладка по Wi-Fi** (Wireless debugging) включить, нажать на
   неё, затем **Подключить устройство с помощью кода подключения**. Окно с адресом и кодом не закрывайте.
2. На компьютере:

```bash
npx webview-lens pair android                       # находит телефон, спрашивает код
npx webview-lens pair android 192.168.1.86:37099    # адрес из окна, если телефон не нашёлся
```

Должно быть `✓ Connected over Wi-Fi: <модель>`. Дальше остальные команды работают как по кабелю. Код вводится по
запросу и не показывается; аргументом его передать нельзя: он остался бы в истории терминала. В `--log-file` он
тоже не попадает. Нужен platform-tools 30 или новее.

`npx webview-lens devices` показывает все телефоны, которые видит компьютер, Android и iPhone, по кабелю и по
Wi-Fi: что сделать с тем, который пока недоступен, и какой id передать в `--serial`. Телефон, подключённый и
кабелем, и по Wi-Fi, считается за два: отключите кабель или передайте `--serial`. Если не получилось:
[подключение по Wi-Fi](troubleshooting.md#pair-android-не-подключает-телефон-по-wi-fi).

Ваш код без кабеля, в том числе после обрыва сети:

```bash
npx webview-lens dev http://localhost:5173 --remote https://stand.example.com --transport wifi
```

`--transport wifi` берёт телефон по Wi-Fi, даже если он подключён ещё и кабелем, и замечает обрыв сети: сам adb
может ещё долго показывать телефон, которого уже нет. Затем подключает тот же телефон снова, даже если у него
сменился адрес или порт, и загружает страницу заново, поэтому правки, сделанные за это время, на ней уже есть. То,
что было введено на странице, при этом теряется. Обрыв на несколько секунд ничего не меняет. Подробнее:
[обрыв Wi-Fi](troubleshooting.md#во-время-dev-обрывается-wi-fi-с-телефоном).

Всё это проверено только тестами, с заменителем adb; на телефоне ещё нет.

## 4. iOS (macOS и Windows)

1. Компьютер: `ios_webkit_debug_proxy` (`brew install ios-webkit-debug-proxy`, на Windows — Scoop), на
   Windows ещё Apple Devices или iTunes. webview-lens запускает прокси сам. [Windows](ios.md#windows-с-iphone-пока-не-проверено)
   и [Linux](ios.md#linux-с-iphone-пока-не-проверено) с iPhone пока не проверены.
2. iPhone: **Настройки → Safari → Дополнения → Веб-инспектор**. Подключите кабель, нажмите **Доверять**.
3. Проверьте и работайте:

```bash
npx webview-lens doctor --platform ios
npx webview-lens devtools --platform ios --logs                   # Chrome DevTools для WKWebView
npx webview-lens vitals / --platform ios
```

4. Локальный dev-сервер внутри iOS-приложения идёт через Wi-Fi-прокси на компьютере:
   `npx webview-lens dev http://localhost:5173 --platform ios --remote https://stand.example.com`,
   нажмите `y`, когда терминал спросит о телефоне, и пройдите восемь шагов из [настройки iOS](ios.md#как-работает-прокси-по-шагам) (прокси проверяет себя сам:
   **Proxy: OK**, **Interception: OK**).

С несколькими устройствами сразу запускайте по процессу webview-lens на устройство: см. README.

### Без iPhone: страница в WebKit

Для первого взгляда на страницу есть `emulate`, на macOS, Windows и Linux. Он открывает окно с WebKit, который
поставляет [Playwright](https://playwright.dev). Вместе с webview-lens Playwright не ставится, и кроме `emulate` он
нужен только команде `audit`. Один раз, в папке проекта:

```bash
npm install --save-dev playwright     # 1.50 или новее, 1.x
npx playwright install webkit         # скачивает браузер
```

```bash
npx webview-lens emulate ios http://localhost:5173
npx webview-lens emulate ios http://localhost:5173 --device iphone-17-pro-max
```

Страница получает размер, плотность пикселей, касания и user agent iPhone: `iphone-16e`, `iphone-16`,
`iphone-16-pro` (по умолчанию), `iphone-17` или `iphone-17-pro-max`. Каждый запуск начинается без cookie и
хранилища ваших браузеров. Команда завершается, когда вы закрыли окно или нажали Ctrl+C.

Если локальный сервер ещё не запущен, команда подождёт его или запустит сама (`--cmd "npm run dev"`). Горячая
перезагрузка, перенаправления и тестовый вход работают как в обычном браузере. Если страница увела окно на другой сайт,
терминал скажет, на какой.

#### Страница по адресу вашего стенда

Бывает, что код смотрит, где он открыт: адрес API, вход, cookie с `Secure`. С `--remote` в окне адрес стенда, а отвечает
локальный сервер, как у `dev` на телефоне. Нужен Playwright 1.60 или новее:

```bash
npx webview-lens emulate ios http://localhost:5173 --remote https://stand.example.com
```

- Все запросы к этому адресу идут на локальный сервер, горячая перезагрузка тоже. Прокси, сертификатов и новых портов
  нет, стенд не запрашивается. Остальные адреса (CDN, API на другом хосте) запрашиваются как обычно.
- Окно открывается без cookie, ваших сессий с настоящего стенда в нём нет. Локальный сервер получает cookie хоста
  стенда: их могут поставить только он сам и его страница. Cookie на весь домен (`Domain=example.com`) передаётся, только
  если её поставил локальный сервер, ведь её мог поставить и другой сайт, открытый в этом же окне.
- Из конфига действуют и `remote`, `remoteBase`, `localBase`, `hmrPorts`, `quiet`, `forwarded`. `--bypass` не действует:
  на стенд ничего не уходит.

Что с `--remote` не работает, а по локальному адресу без него работает:

- `text/event-stream` и ответы по частям: поток событий отклоняется, остальное приходит целиком.
- Service worker выключены. WebSocket, который открывает worker, не перенаправляется и уходит на настоящий стенд, без
  ваших сессий: так делает Vite, пока ждёт перезапущенный сервер.
- Fetch или картинка с перенаправлением на другой адрес отклоняются, как и форма с ответом 307 или 308. После
  перенаправления `response.url` у fetch равен первому адресу.
- Вход на другом сайте, который возвращает перенаправлением, попадает на настоящий стенд, а не на локальный сервер:
  Playwright не может это перехватить. Терминал об этом скажет.

О каждом отказе есть строка в терминале.

**Это не iPhone и не iOS Simulator.** Размер и user agent взяты от Mobile Safari, а не от WKWebView в приложении.
Здесь нет приложения, нативного моста, клавиатуры iOS и safe area, а у WebKit, собранного для компьютера, свои баги,
не те, что в iOS. Если вёрстка сломана здесь, её стоит чинить; если здесь всё хорошо, это ещё надо проверить на
телефоне. DevTools, `--logs`, `vitals` и `keyboard` с этим окном не работают. Что закроет клавиатура, проверяет
`audit keyboard`, с имитацией: [Рецепты](recipes.md#без-телефона-webview-lens-audit-keyboard).

Запускалось на Mac с WebKit 27.2 из Playwright 1.66.1, без `--remote`; на Windows и Linux проверено только тестами с
заменителем. `--remote` проверен тестами с заменителем и запусками с настоящими серверами Vite и Next.js, но ещё не с
настоящим WebKit.

## 5. Переменные окружения

| Переменная                         | Что задаёт                                                  | По умолчанию                           |
| ---------------------------------- | ----------------------------------------------------------- | -------------------------------------- |
| `ADB`                              | путь к `adb`                                                | ищется в Android SDK, PATH…            |
| `ANDROID_HOME`, `ANDROID_SDK_ROOT` | где Android SDK (для `adb`)                                 | `~/Library/Android/sdk` и др.          |
| `ANDROID_SERIAL`                   | какой Android-телефон, если их несколько (`--serial`)       | единственный                           |
| `DEVTOOLS_PORT`                    | локальный порт к DevTools-сокету WebView (`--port`)         | `9223`                                 |
| `DEVTOOLS_LINK_PORT`               | постоянный адрес DevTools (`--link-port`)                   | `3300`                                 |
| `LOCAL_URL`                        | локальный dev-сервер для `dev`, `emulate` и `audit`         | `http://localhost:3000`                |
| `IWDP`, `IOS_WEBKIT_DEBUG_PROXY`   | путь к `ios_webkit_debug_proxy`                             | PATH, Homebrew, Scoop                  |
| `DEVTOOLS_FRONTEND_ORIGIN`         | зеркало фронтенда Chrome DevTools (корпоративные сети)      | `chrome-devtools-frontend.appspot.com` |
| `WEBVIEW_LENS_DEVTOOLS_REVISION`   | ревизия фронтенда DevTools для iOS                          | проверенная ревизия                    |
| `WEBVIEW_LENS_DEBUG=1`             | что делает сам webview-lens, в stderr (`--verbose`)         | выкл.                                  |
| `WEBVIEW_LENS_LOG_FILE`            | то же в JSON Lines в файл (`--log-file`)                    | выкл.                                  |
| `NODE_EXTRA_CA_CERTS`              | доверять стенду с частным CA для запросов `--bypass` (Node) | системные CA                           |

## 6. Конфиг проекта (`webview-lens.config.json`)

Флаги важнее конфига. Все ключи необязательные и проверяются при запуске.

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

В этом бюджете есть CLS, а iPhone его не измеряет, как и WebKit в `audit`. Обе команды не считают это успехом, поэтому задайте там другой:
`npx webview-lens vitals --platform ios --budget lcp=2500`.

## 7. Если что-то не работает

1. `npx webview-lens doctor` (для iOS с `--platform ios`): первая строка с ✗ и есть проблема.
   Для скриптов и ИИ-агентов: `doctor --json`, `vitals --json` и `devices --json` печатают один JSON-документ
   в stdout (ход работы идёт в stderr); `ok` говорит, прошли ли все проверки или бюджеты и есть ли готовый телефон.
   `doctor` завершается с кодом 1, если подключению что-то мешает, с `--json` и без него. Если страница на iPhone найдена,
   не пройти может только то, что касается `dev` по Wi-Fi: тогда `ok` равен `false`, а код 0.
   `ios_webkit_debug_proxy` сам `doctor` не запускает, а без него страница на iPhone не найдётся: запустите его заранее.
   Адреса страниц выводятся без query.
2. Добавьте к любой команде `--verbose`: каждый вызов adb, port forward, сокет и решение прокси в stderr.
   `--log-file run.jsonl` сохранит это в файл для баг-репорта.
3. iOS-прокси: [таблица «симптом → причина → что сделать»](ios.md#если-не-работает).

## 8. ИИ-агенты (MCP)

С `webview-lens mcp` ИИ-агент сам работает со страницей на телефоне: читает её консоль и элементы, делает снимок,
перезагружает после исправления. Для Claude Code, в папке проекта:

```bash
claude mcp add webview-lens -- npx webview-lens mcp
```

Настройки для Cursor и Codex, как с этим работать, что отдаёт каждый инструмент и о чём помнить ради безопасности:
[ИИ-агенты](agents.md).

Дальше: [Рецепты](recipes.md) — клавиатура, safe areas, авторизация WebView, нативный bridge и
управление webview-lens из вашего кода.
