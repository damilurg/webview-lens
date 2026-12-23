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

## 4. iOS (macOS и Windows)

1. Компьютер: `ios_webkit_debug_proxy` (`brew install ios-webkit-debug-proxy`, на Windows — Scoop), на
   Windows ещё Apple Devices или iTunes. webview-lens запускает прокси сам.
2. iPhone: **Настройки → Safari → Дополнения → Веб-инспектор**. Подключите кабель, нажмите **Доверять**.
3. Проверьте и работайте:

```bash
npx webview-lens doctor --platform ios
npx webview-lens devtools --platform ios --logs                   # Chrome DevTools для WKWebView
npx webview-lens vitals / --platform ios
```

4. Локальный dev-сервер внутри iOS-приложения идёт через Wi-Fi-прокси на компьютере:
   `npx webview-lens dev http://localhost:5173 --platform ios --remote https://stand.example.com`, затем
   восемь шагов из [настройки iOS](ios.md#как-работает-прокси-по-шагам) (прокси проверяет себя сам:
   **Proxy: OK**, **Interception: OK**).

С несколькими устройствами сразу запускайте по процессу webview-lens на устройство: см. README.

## 5. Переменные окружения

| Переменная                         | Что задаёт                                                  | По умолчанию                           |
| ---------------------------------- | ----------------------------------------------------------- | -------------------------------------- |
| `ADB`                              | путь к `adb`                                                | ищется в Android SDK, PATH…            |
| `ANDROID_HOME`, `ANDROID_SDK_ROOT` | где Android SDK (для `adb`)                                 | `~/Library/Android/sdk` и др.          |
| `ANDROID_SERIAL`                   | какой Android-телефон, если их несколько (`--serial`)       | единственный                           |
| `DEVTOOLS_PORT`                    | локальный порт к DevTools-сокету WebView (`--port`)         | `9223`                                 |
| `DEVTOOLS_LINK_PORT`               | постоянный адрес DevTools (`--link-port`)                   | `3300`                                 |
| `LOCAL_URL`                        | локальный dev-сервер для `dev`                              | `http://localhost:3000`                |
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

## 7. Если что-то не работает

1. `npx webview-lens doctor` (для iOS с `--platform ios`): первая строка с ✗ и есть проблема.
   Для скриптов и ИИ-агентов: `doctor --json` и `vitals --json` печатают один JSON-документ в stdout
   (ход работы идёт в stderr); `ok` говорит, прошли ли все проверки или бюджеты. `doctor` завершается с
   кодом 0, даже если проверка не прошла, поэтому смотрите на `ok`. Адреса страниц выводятся без query.
2. Добавьте к любой команде `--verbose`: каждый вызов adb, port forward, сокет и решение прокси в stderr.
   `--log-file run.jsonl` сохранит это в файл для баг-репорта.
3. iOS-прокси: [таблица «симптом → причина → что сделать»](ios.md#если-не-работает).

## 8. ИИ-агенты (MCP)

С `webview-lens mcp` агент сам проверяет телефон. Добавьте его в MCP-конфигурацию агента:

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

Шесть инструментов, все, кроме `reload`, только читают. `doctor` говорит, что мешает подключению, `list_pages` перечисляет
страницы WebView (адреса без query), `read_logs` отдаёт консоль, необработанные исключения и неудачные
запросы страницы на экране. Первый вызов возвращает то, что ещё хранит консоль, каждый следующий — то,
что пришло после предыдущего. Токены, cookies, значения `Authorization` и query в адресах (в
относительных тоже: `/login?ticket=…`, `#access_token=…`) заменяются на `[redacted]` до того, как попадут
к агенту.

`read_dom` отдаёт элементы страницы на экране как HTML с отступами: атрибуты, видимый текст и открытые
shadow root. На длинной странице агент запрашивает одну часть через CSS-селектор `selector`. Значения
полей, текст в редакторах `contenteditable`, встроенные скрипты и обработчики событий к агенту не
попадают (пустое поле видно как `value=""`), комментарии и содержимое `<iframe>` тоже; значения, похожие
на ключи, вырезаются. Остальной текст с экрана уходит как есть, включая имена, балансы и одноразовые
коды, а короткий код или ключ без названия рядом не отличить от обычного слова. Работайте с тестовыми
аккаунтами.

`screenshot` отдаёт картинку видимой части страницы, без нативных частей приложения и клавиатуры.
**Вырезать что-то из картинки нельзя:** на ней всё, что показывает страница, включая имена, балансы и
одноразовые коды, поэтому тестовый аккаунт здесь важнее всего. Введённое пользователем не видно: на момент
снимка текст в полях и редакторах `contenteditable` превращается в точки, а каждый `<iframe>` (например,
платёжная форма) остаётся пустым; экран телефона может один раз мигнуть. Тот же текст в другом месте страницы
(превью карты, итог заказа) останется читаемым. В ответе указано, сколько
элементов закрыто (`coveredFields`, `hiddenFrames`). Если страница за это время изменилась и поле могло
стать читаемым, агент не получит картинку, а получит просьбу повторить. Страница за другим экраном или на
заблокированном телефоне не снимается.

`reload` загружает страницу заново без кэша и отвечает, когда она загрузилась: так агент проверяет
исправление, сначала `reload`, потом `read_logs` или `screenshot`. Введённое на странице пропадает.
Страница, открытая отправкой формы, может отправить её ещё раз, поэтому не давайте агенту перезагружать её
посреди оплаты или входа. MCP-клиенты, которые спрашивают перед изменениями, могут спросить и здесь.

На iOS к странице подключается один инспектор: после любого инструмента, кроме `doctor` и `list_pages`,
Safari Web Inspector не подключится, пока агент не остановит сервер. `--serial`, `--app` и `--match`
работают как в других командах. `read_logs`, `read_dom`, `screenshot` и `reload` проверены только тестами,
на телефоне ещё нет.

Дальше: [Рецепты](recipes.md) — клавиатура, safe areas, авторизация WebView, нативный bridge и
управление webview-lens из вашего кода.
