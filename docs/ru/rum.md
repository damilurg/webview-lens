# Продакшен-RUM и экспорт в Prometheus

`webview-lens/rum` и `webview-lens/rum/server` дают лёгкий, Edge-safe транспорт, валидацию, ограниченный по памяти агрегатор перцентилей и экспортёр `/metrics` для Web Vitals, кастомных таймингов (например, инициализации нативного бриджа) и глобальных JS-ошибок.

## Подключение на клиенте (любой фронтенд-фреймворк)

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

## Подключение на сервере

### Next.js App Router / Hono / Bun / Deno (Fetch API)

```ts
import { createVitalsHandler } from 'webview-lens/rum/server';

export const POST = createVitalsHandler({
    onMetric: ({ name, value, rating, path, context }) => {
        logger.info(`${name} ${rating} ${path}`, { value, env: context?.env });
    },
});
```

### `node:http` + встроенный агрегатор и Prometheus `/metrics`

В Express и NestJS те же обработчики подключаются как есть: `app.post('/api/vitals', toNodeHandler(createVitalsHandler({ ... })))`.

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

Экспортируемые ряды (префикс по умолчанию `webview_lens`): `webview_lens_vital_samples_total` (counter), `webview_lens_vital_good_rate`, `webview_lens_vital_quantile` и `webview_lens_timing_quantile` (gauge с меткой `quantile`), `webview_lens_client_errors_total` (counter). События с [конвертом](#конверт-события-с-версией-схемы-и-без-личных-данных) добавляют метку `environment` и ряд `webview_lens_vital_unsupported_total` (counter).

## Конверт: события с версией схемы и без личных данных

`envelope` — необязательная настройка. Без неё репортер отправляет ровно то же, что и раньше. С ней каждое событие говорит, откуда оно, и несёт только поля своей схемы.

| Поле          | Значение                                                                                                                                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`      | `webview-lens/1`. На незнакомую версию сервер отвечает `400`                                                                                                                                                                                                  |
| `eventId`     | 32 случайные шестнадцатеричные цифры, новые для каждого события; о пользователе и загрузке страницы ничего не говорят                                                                                                                                         |
| `environment` | Обязательно: `production`, `preview`, `development`, `lab` или `synthetic`. По умолчанию `preview` и `development` ничего не отправляют; это меняет `collect: ['production', 'preview']`. С неизвестным значением не уходит ничего                            |
| `release`     | Ваша версия: буквы, цифры и `._+-`, до 64 знаков; остальные знаки заменяются на `_`                                                                                                                                                                           |
| `runtime`     | `android-webview`, `ios-wkwebview` или `browser`, определяется по user agent. Становится меткой `env`, если в `context` нет `env`                                                                                                                             |
| `fidelity`    | `native` или `simulated`, только если задать самому: страница не отличает эмулированный телефон                                                                                                                                                               |
| `unsupported` | В первой метрике загрузки страницы: что этот браузер измерить не умеет. Такие загрузки считают `webview_lens_vital_unsupported_total` и `snapshot().unsupported`, а `0`, который за них отдаёт источник, не отправляется. Нет числа — не значит хорошее число |

Агрегатор держит числа разных `environment` отдельно, в `/metrics` у них появляется метка `environment`.

### Что вырезается

На странице перед отправкой и ещё раз на сервере, потому что отправить запрос на эндпоинт может кто угодно:

- **Путь:** query и hash; части, похожие на значения (числа, ключи, почта, закодированные имена), становятся `:id`. Ваш шаблон (`path: () => '/event/:id'`) остаётся как есть.
- **Ошибки:** уходят только `source`, `message`, `stack`, `file`, `line` и `column`. Остальные поля, например ответ бриджа, отбрасываются: метки кладите в `context`.
- **Тексты:** query, логин и пароль в адресе, токены, значения под именами вроде `password` или `pin`, почта, числа от девяти цифр, UUID, а также объекты и списки, напечатанные или в JSON. Слова сообщения, скрипты, строки и колонки остаются.
- **Контекст:** метки, имя которых указывает на пользователя (`userId`, `email`, `phone`, `firstName`) или на секрет, отбрасываются, значения чистятся как тексты.
- **Тайминги:** если в имени длинное число, почта или токен, тайминг отбрасывается целиком.
- **`referer` и `user-agent`** в записи лога, на сервере.

Имя человека или адрес обычными словами (`Bridge: Анна Смирнова, ул. Ленина, 12`) и имя пользователя в пути (`/u/anna`) распознать нельзя. Не вставляйте ответ бриджа в текст ошибки и задавайте шаблон маршрута.

### Старые клиенты и серверы

- Клиент без конверта и новый сервер: всё как раньше. `scrubLegacy: true` у `createVitalsHandler`, `createTimingsHandler` и `createClientLogHandler` чистит и такие события; по умолчанию выключено, потому что меняет то, что вы храните.
- Клиент с конвертом и старый сервер: события принимаются, метрики и тайминги без новых полей. Про `environment` такой сервер не знает, поэтому **сначала обновите сервер**, если отправляете `lab` или `synthetic`.
- Конверт добавляет к событию около 150 байт. С десятью длинными метками `context` тело может превысить `maxBytes` по умолчанию (2 КиБ): увеличьте его у обработчика.

Проверено тестами, в том числе на событиях, записанных с версии 0.4.2; на телефоне не проверялось.

## Нюанс по iOS WKWebView

Safari/WKWebView поддерживает `TTFB`, `FCP`, Navigation/Resource Timing, кастомные тайминги (`createTimingReporter`) и сбор ошибок (`captureGlobalErrors`), но никогда не отдаёт `CLS` (в WebKit нет событий layout-shift), а `LCP` и `INP` есть только в свежих iOS (на iOS 26.6 доступны LCP и Event Timing, на старых версиях — нет). Всегда сегментируйте дашборды по тегу `context.env` (`android-webview` vs `ios-wkwebview`).
