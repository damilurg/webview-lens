# Контракт между страницей и приложением

Страница в WebView просит у приложения то, что умеет только оно: отсканировать код, поделиться текстом, сказать, кто вошёл.
Двум командам нужно договориться об именах, аргументах и ответах, и обычно эта договорённость живёт в переписке.
`webview-lens bridge` хранит её в одном JSON-файле, контракте, и проверяет:

```bash
npx webview-lens bridge check bridge-contract.json
npx webview-lens bridge check bridge-contract.json --against released/bridge-contract.json
```

Первая команда завершается с кодом 1, если контракт неверен, и называет место каждой ошибки. Вторая ещё и говорит, что
изменилось по сравнению со старым файлом: что сломает страницы, собранные под него (`-`), что появилось (`+`) и отражено ли
это в номере версии. Телефон не нужен.

**Это новое, до 1.0 может измениться**: и команда, и файл, и имена в `webview-lens/bridge`. Проверено только тестами: на
контракте настоящего приложения ещё не пробовали.

## Пример

Выдуманное приложение для тренировки. Таких методов нет ни в одном настоящем приложении.

<!-- example: examples/bridge/training-contract.json -->

```json
{
    "schema": "webview-lens/bridge-1",
    "name": "training-app",
    "version": "1.1.0",
    "android": { "namespace": "TrainingAndroid" },
    "ios": {},
    "$defs": {
        "AppInfo": {
            "type": "object",
            "properties": {
                "appVersion": { "type": "string" },
                "language": { "enum": ["en", "ky", "ru"] }
            },
            "required": ["appVersion", "language"]
        }
    },
    "methods": {
        "getAppInfo": {
            "description": "At once on Android, as a promise on iOS.",
            "mode": "sync",
            "result": { "$ref": "#/$defs/AppInfo" },
            "answers": { "success": { "appVersion": "5.4.0", "language": "ky" } },
            "ios": { "mode": "async" }
        },
        "setTitle": {
            "description": "The text in the bar above the page. Nothing comes back.",
            "mode": "sync",
            "arguments": [{ "name": "title", "schema": { "type": "string" } }]
        },
        "scanCode": {
            "description": "Opens the camera. The person may close it.",
            "mode": "callback",
            "arguments": [
                {
                    "name": "options",
                    "schema": {
                        "type": "object",
                        "properties": {
                            "formats": { "type": "array", "items": { "enum": ["qr", "ean13"] } },
                            "hint": { "type": "string" }
                        },
                        "required": ["formats"],
                        "additionalProperties": false
                    }
                }
            ],
            "callback": { "function": "onScanCodeResult" },
            "result": {
                "type": "object",
                "properties": {
                    "status": { "enum": ["scanned", "cancelled", "failed"] },
                    "code": { "type": "string" }
                },
                "required": ["status"]
            },
            "answers": {
                "success": { "status": "scanned", "code": "TRAINING-0001" },
                "error": { "status": "failed" },
                "cancel": { "status": "cancelled" }
            }
        },
        "shareText": {
            "description": "true: shared, false: the person changed their mind.",
            "since": "1.1.0",
            "mode": "callback",
            "arguments": [
                { "name": "text", "schema": { "type": "string" } },
                { "name": "callback", "schema": { "type": "string" } }
            ],
            "callback": { "argument": "callback" },
            "result": { "type": "boolean" },
            "answers": { "success": true, "cancel": false }
        }
    },
    "events": {
        "appResumed": {
            "description": "The app is in front again.",
            "callback": { "event": "training-app-resumed" },
            "payload": {
                "type": "object",
                "properties": { "awayMs": { "type": "integer" } },
                "required": ["awayMs"]
            },
            "example": { "awayMs": 90000 }
        }
    }
}
```

<!-- /example -->

Файл содержит только данные: ничего из него не выполняется как код. Контракт с методами вашего приложения храните в своём
репозитории, рядом со страницей или приложением.

## Как страница обращается к приложению

Об этом говорят `android` и `ios`, в контракте может быть и одна из платформ. Если платформы нет, на ней нет и моста.

| В контракте                                                 | Что вызывает страница                                                                        |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `"android": { "namespace": "App" }`                         | `App.scanCode(options)`: у каждого метода свой вызов, как делает `addJavascriptInterface`    |
| `"android": { "namespace": "App", "entry": "postMessage" }` | `App.postMessage(json)`: все методы через один, `{"method":"scanCode","arguments":{…}}`      |
| `"ios": {}`                                                 | `webkit.messageHandlers.scanCode.postMessage({ options })`: у каждого метода свой обработчик |
| `"ios": { "handler": "app" }`                               | `webkit.messageHandlers.app.postMessage({ method: 'scanCode', arguments: {…} })`             |

- С `entry` или `handler` поле `envelope` задаёт имена полей: `{ "method": "type", "arguments": "payload" }`. С
  `"arguments": null` аргументы стоят рядом с именем метода.
- Метод на Android принимает только строки, числа, true и false. Объект или список уходит туда текстом JSON, и метод `sync`
  так же его возвращает. На iOS сообщение принимает сам объект; `"body": "json"` нужен обработчикам, которые ждут текст.

## Метод

| Поле             | Что оно говорит                                                                                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`           | `sync`: ответ возвращает сам вызов (Android). `async`: вызов возвращает промис (iOS, обработчик с ответом). `callback`: приложение ответит позже                                                         |
| `arguments`      | В порядке вызова: `name`, `schema` и `"optional": true` у последних, которые можно не передавать                                                                                                         |
| `result`         | Что даёт вызов или обратный вызов. Без него читать нечего                                                                                                                                                |
| `callback`       | Куда приходит ответ: `{ "function": "onScan" }` у window, `{ "argument": "callback" }` с именем функции, или `{ "event": "scan" }`, `CustomEvent` у window с ответом в `detail`. `"as": "json"`: текстом |
| `answers`        | Пример каждого ответа: `success`, `error`, `cancel`. Они должны соответствовать `result`. `{ "$throws": "No network" }` означает неудачный вызов: исключение или отклонённый промис                      |
| `id`             | Аргумент, который возвращается в ответе, для страниц с несколькими вызовами сразу                                                                                                                        |
| `since`          | Версия контракта, в которой появился метод                                                                                                                                                               |
| `android`, `ios` | Что там отличается: `name`, `mode`, `callback`, `answers`. `false`: такого метода там нет                                                                                                                |

`events` описывает то, о чём приложение сообщает само: `callback` (`function` или `event`), `payload` и его `example`.

Схемы значений: небольшая часть [JSON Schema](https://json-schema.org/) с тем же смыслом: `type`, `enum`, `properties`,
`required`, `additionalProperties`, `items`, `description` и `$ref` на `$defs`. Всё остальное, например `pattern`, считается
ошибкой, а не пропускается: контракт не должен обещать то, что не проверяется.

## Новая версия

`--against` сравнивает со старым контрактом глазами страницы, которую собрали под него. Люди обновляют приложение когда хотят,
поэтому такие страницы и приложения встречаются ещё долго.

- **Ломает страницы**: метод, событие или платформа исчезли; метод отвечает иначе; появился обязательный аргумент или аргумент
  принимает меньше, чем раньше; в ответе может не быть поля или прийти значение, которого страница не знает.
- **Просто новое**: метод, событие, аргумент, который можно не передавать. Лишнее поле в ответе ничего не ломает.
- Версия должна это отражать: после `1.4.0` в первом случае `2.0.0`, во втором `1.5.0`, а для другого текста или примера `1.4.1`.
  До `1.0.0` ломает второе число. Новый метод говорит в `since`, с какой версии он есть.

Если номера версий не подходят, код выхода 1, так что любая из команд может запускать проверку в CI на каждое изменение.

## Из кода

```ts
import { compareContracts, defineBridge } from 'webview-lens/bridge';

const contract = defineBridge(JSON.parse(text)); // бросает ошибку со всеми проблемами и их местами
const { breaking, added, lowest } = compareContracts(released, contract);
```

У модуля нет зависимостей, он работает в браузерах, Node.js и edge-окружениях.
