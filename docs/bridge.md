# The contract between the page and the app

The page in a WebView asks the app for things that only the app can do: scan a code, share a text, tell who is signed in.
Both teams have to agree on the names, the arguments and the answers, and usually the agreement lives in a chat.
`webview-lens bridge` keeps it in one JSON file, the contract, and checks it:

```bash
npx webview-lens bridge check bridge-contract.json
npx webview-lens bridge check bridge-contract.json --against released/bridge-contract.json
```

The first line exits 1 when the contract is wrong, and says each problem with its place. The second one also tells what has
changed since the older file: what breaks the pages built for it (`-`), what is new (`+`), and whether the version numbers
say so. Neither needs a phone.

**New, and it may still change before 1.0**: the command, the file and the names of `webview-lens/bridge`. Covered by tests
only: the contract of a real app was not tried yet.

## An example

A made-up app for practice. No real app has these methods.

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

The file is data: nothing in it is run as code. A contract with the names of your app's methods belongs in your own
repository, next to the page or the app.

## How the page reaches the app

`android` and `ios` say how, and a contract may have only one of them. Without them there is no bridge on that platform.

| In the contract                                             | What the page calls                                                                       |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `"android": { "namespace": "App" }`                         | `App.scanCode(options)`: a method each, as `addJavascriptInterface` makes them            |
| `"android": { "namespace": "App", "entry": "postMessage" }` | `App.postMessage(json)`: all methods through one, `{"method":"scanCode","arguments":{…}}` |
| `"ios": {}`                                                 | `webkit.messageHandlers.scanCode.postMessage({ options })`: a message handler each        |
| `"ios": { "handler": "app" }`                               | `webkit.messageHandlers.app.postMessage({ method: 'scanCode', arguments: {…} })`          |

- With `entry` or `handler`, `envelope` names the fields: `{ "method": "type", "arguments": "payload" }`. With
  `"arguments": null` the arguments stand beside the name of the method.
- An Android method takes only texts, numbers, true and false. An object or a list goes there as JSON text, and comes back
  so from a `sync` method. On iOS a message takes the object itself; `"body": "json"` is for handlers that want a text.

## A method

| Field            | What it says                                                                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mode`           | `sync`: the call returns the answer (Android). `async`: it returns a promise (iOS, a handler with a reply). `callback`: the app calls back later                                                                                                 |
| `arguments`      | In the order of the call: `name`, `schema`, and `"optional": true` for those at the end that may be left out                                                                                                                                     |
| `result`         | What the call or the callback gives. Without it there is no answer to read                                                                                                                                                                       |
| `callback`       | Where the answer comes: `{ "function": "onScan" }` of the window, `{ "argument": "callback" }` that holds the name of a function, or `{ "event": "scan" }`, a `CustomEvent` of the window with the answer in `detail`. `"as": "json"`: as a text |
| `answers`        | An example of each: `success`, `error`, `cancel`. They have to look as `result` says. `{ "$throws": "No network" }` is a call that fails: an exception, or a rejected promise                                                                    |
| `id`             | The argument that comes back in the answer, for pages that ask several times at once                                                                                                                                                             |
| `since`          | The version of the contract that added the method                                                                                                                                                                                                |
| `android`, `ios` | What is different there: `name`, `mode`, `callback`, `answers`. `false`: the app has no such method there                                                                                                                                        |

`events` are what the app tells by itself: `callback` (`function` or `event`), `payload` and an `example` of it.

Schemas are a small part of [JSON Schema](https://json-schema.org/) with its meaning unchanged: `type`, `enum`, `properties`,
`required`, `additionalProperties`, `items`, `description`, and `$ref` to `$defs`. Anything else, such as `pattern`, is an error
and not ignored: a contract must not promise what is not checked.

## A new version

`--against` compares with an older contract from the side of a page that was built for it. People update the app when they like,
so such pages and apps meet for a long time.

- **Breaks pages**: a method, event or platform is gone; a method answers in another way; an argument is new and required, or takes
  less than before; an answer may miss a field, or bring a value that the page does not know.
- **Is only new**: a method, an event, an argument that may be left out. A field more in an answer breaks nothing.
- The version has to follow: `2.0.0` after `1.4.0` for the first, `1.5.0` for the second, `1.4.1` for another text or example. Before
  `1.0.0` the second number is the one that breaks. A new method says `since` which version it is there.

Exits 1 when the version numbers do not fit, so a CI job of either team can run it on each change.

## From code

```ts
import { compareContracts, defineBridge } from 'webview-lens/bridge';

const contract = defineBridge(JSON.parse(text)); // throws with every problem and its place
const { breaking, added, lowest } = compareContracts(released, contract);
```

The module has no dependencies and runs in browsers, Node.js and edge runtimes.
