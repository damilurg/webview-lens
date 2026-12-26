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

Экспортируемые ряды (префикс по умолчанию `webview_lens`): `webview_lens_vital_samples_total` (counter), `webview_lens_vital_good_rate`, `webview_lens_vital_quantile` и `webview_lens_timing_quantile` (gauge с меткой `quantile`), `webview_lens_client_errors_total` (counter). События с [конвертом](#конверт-события-с-версией-схемы-и-без-личных-данных) добавляют метку `environment` и ряд `webview_lens_vital_unsupported_total` (counter). Про несколько серверов, релизы и суммы — [ниже](#несколько-серверов-релизы-и-окна-времени).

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

## Доставка: очередь, пачки и общая выборка

Без неё каждое событие уходит само по себе и один раз: всё, что случилось без сети, теряется, и никто не знает сколько. `createDelivery` — необязательная очередь между репортерами и сетью. Создайте её один раз и отдайте всем репортерам:

```js
import { createDelivery, createErrorReporter, createVitalsReporter } from 'webview-lens/rum';

const { transport } = createDelivery({ sampleRate: 0.1 }); // отчитывается одна загрузка из десяти

const report = createVitalsReporter({ transport, envelope });
const reportError = createErrorReporter({ transport, envelope });
```

А на сервере, **сначала**, включите `batch: true` у обработчиков:

```ts
const rum = createRumAggregator();
const batches = { batch: true, onDropped: (lost) => rum.recordDropped(lost) };

export const vitals = createVitalsHandler({ ...batches, onMetric: (m) => rum.recordVital(m) });
export const clientLog = createClientLogHandler({ ...batches, onLog: (e) => rum.recordError(e) });
```

### Что она делает

- **Выборка:** решение принимается один раз на загрузку страницы и для всего, что идёт через эту очередь, включая ошибки: страница отчитывается обо всём или ни о чём. `sampleRate` у самих репортеров оставьте 1. Если нужны все ошибки и только часть метрик, не давайте репортеру ошибок `transport` или создайте ему свою очередь.
- **Пачки:** событие ждёт других 5 с, потом они уходят одним запросом на каждый эндпоинт, запросы идут по одному.
- **Сервер или сеть недоступны:** та же пачка отправляется снова через 5 с, 10 с, 20 с и так далее, до 5 минут, половина каждой паузы случайная. После восьми попыток пачка отбрасывается; попытки, когда браузер сообщает, что сети нет, не считаются. По событию `online` отправка начинается сразу. Если сервер просит подождать (`Retry-After` в секундах, не больше часа), пауза добавляется сверху, и `online` её не сокращает.
- **Очередь полна:** самое старое событие уступает место новому.
- **Страницу скрыли или закрыли:** всё, что ждёт, сразу отдаётся в `sendBeacon`, и всё, что придёт после (так приходят CLS и INP), тоже. Без сети события остаются в очереди на случай, если страница вернётся.
- **В браузере ничего не хранится:** очередь живёт вместе со страницей, а следующая загрузка решает о выборке заново.
- **Приложение этого не замечает:** ошибки очереди до него не доходят.

| Опция           | По умолчанию | Значение                                                      |
| --------------- | ------------ | ------------------------------------------------------------- |
| `sampleRate`    | 1            | Доля загрузок страницы, которые отчитываются                  |
| `maxQueue`      | 100          | Сколько событий может ждать один эндпоинт                     |
| `maxBatch`      | 20           | Событий в одной пачке                                         |
| `maxBatchBytes` | 16 КиБ       | Размер пачки, не больше 60 КиБ; событие крупнее отбрасывается |
| `flushInterval` | 5000         | Сколько событие ждёт других, мс                               |

`flush()` отдаёт всё браузеру сейчас: вызовите его, когда нативное приложение собирается закрыть WebView, ведь оно может закрыть его без единого события на странице. `stop()` делает то же и завершает очередь. `isSampled` говорит, отчитывается ли эта загрузка.

### Доставлено или нет

`stats()` считает события и не называет их доставленными, когда этого никто не знает:

- `delivered`: сервер ответил 2xx.
- `unconfirmed`: отданы в `sendBeacon`. Браузер их принял, а дошли ли они, он не сообщает.
- `waiting`: в очереди или в пути.
- `dropped`: `overflow` (очередь была полна), `oversize` (больше пачки), `refused` (сервер отказал), `undelivered` (нет ответа после последней попытки).

Сколько отброшено, сервер узнаёт со следующей пачкой: `onDropped` получает счётчики, `recordDropped` кладёт их в `snapshot().dropped` и `webview_lens_events_dropped_total{reason,env,environment}`. Потерянных маячков и страниц, которые не вернулись, там нет: считать их уже некому.

### На сервере

- `batch: true` принимает до 50 событий и 64 КиБ одним запросом; это меняет `batch: { maxEvents, maxBytes }`. Каждое событие проверяется как одиночное, с тем же `maxBytes`. Сломанное попадает в `onReject`, остальные принимаются, ответ — `204`.
- Если событие пришло дважды, потому что ответ потерялся, колбэк вызывается один раз. Обработчик помнит последние 10 000 событий в своей памяти. Если экземпляров несколько или это serverless, сделайте `eventId` уникальным в своём хранилище: для этого нужен [конверт](#конверт-события-с-версией-схемы-и-без-личных-данных).
- Если колбэк бросил ошибку, ответ — `500`, и страница отправит пачку снова; уже принятые события не повторяются.
- Сервер без `batch`, в том числе версии 0.4.2, отвечает на первую пачку `400` или `413`. Дальше страница шлёт события по одному и по одному разу, как без очереди. До первого ответа закрывающаяся страница тоже шлёт их по одному.
- С другого origin страница может прочитать ответ, только если у обработчика задан [`allowOrigin`](ssr.md). Иначе каждый запрос выглядит неудачным.
- Кто и как часто может отправлять: [приём](#приём-что-сервер-отклоняет).

Около 1,8 КБ в gzip, только для страницы, которая этим пользуется. Проверено тестами с подставной страницей и вручную с кодом версии 0.4.2; в настоящем браузере и на телефоне не проверялось.

## Приём: что сервер отклоняет

Эндпоинты публичные: отправить запрос может кто угодно. Метод (`405`), размер (`413`) и каждое поле (`400`) обработчики проверяют всегда. Для остального есть опции ниже. Каждая по умолчанию выключена, работает сама по себе и есть у `createVitalsHandler`, `createTimingsHandler` и `createClientLogHandler`:

```ts
import { createRateLimiter, createVitalsHandler } from 'webview-lens/rum/server';

const guard = {
    onlyFrom: ['https://shop.example.com'],
    // Заголовок, который ставит ваш прокси. Один ограничитель на все обработчики — один общий лимит.
    rateLimit: createRateLimiter({ max: 600, key: (request) => request.headers.get('x-real-ip') }),
    timeout: 5000,
    onRefused: (reason) => refusals.inc({ reason }),
};

export const POST = createVitalsHandler({
    ...guard,
    recalculateRating: true,
    onMetric: (metric) => store(metric, { signal: AbortSignal.timeout(4000) }),
});
```

| Опция               | Ответ                 | `onRefused`    | Что делает                                                                                              |
| ------------------- | --------------------- | -------------- | ------------------------------------------------------------------------------------------------------- |
| `onlyFrom`          | `403`                 | `origin`       | Принимает события только со страниц этих origin: один, список, функция или `*` — любой, кто себя назвал |
| `rateLimit`         | `429` и `Retry-After` | `rate-limit`   | Ограничивает число запросов от одного отправителя                                                       |
| `authorize`         | `403`                 | `unauthorized` | Ваша собственная проверка запроса: всё, кроме `true`, — отказ                                           |
| `timeout`           | `503`                 | `timeout`      | Сколько миллисекунд один запрос ждёт ваши колбэки в сумме: вся пачка, `authorize` и `rateLimit` тоже    |
| `recalculateRating` |                       |                | Только для vitals: оценка считается по значению и порогам web.dev, а не берётся из тела                 |

Первые три проверки идут в этом порядке, до чтения тела. Отклонённый запрос не доходит до `onMetric`, `onTiming`, `onLog` и `onDropped`, а его события не запоминаются как полученные. После `503` колбэк может уже работать, [об этом ниже](#медленное-хранилище). Сломанные тела по-прежнему получает `onReject`.

### Чьи страницы

`onlyFrom` — это не CORS. [`allowOrigin`](ssr.md#ssg-rum-без-своего-сервера) говорит, какой другой сайт может **прочитать ответ**; beacon браузер отправляет не спрашивая, поэтому от чужих запросов он не защищает. `onlyFrom` говорит, чьи события **сохраняются**. Свой origin тоже укажите: за прокси обработчик его не знает. Странице на другом origin нужны обе опции.

Запрос без `Origin` отклоняется. Страницы, открытые из `file://`, присылают слово `null`: если в приложении такие есть, добавьте в список `'null'`, но учтите, что его присылает и изолированный фрейм с любого сайта.

Это останавливает чужие сайты, а не скрипты: `curl` напишет любой `Origin`.

### Как часто

`createRateLimiter({ max, windowMs, key, maxKeys })`: отправитель может сделать `max` запросов сразу, а потраченное возвращается равномерно за `windowMs` (по умолчанию минута). Сломанные тела считаются, пачка считается одним запросом.

- **Кто такой отправитель**, решает `key`. Без него лимит общий на всех. За прокси берите заголовок, который ставит сам прокси: `X-Forwarded-For` клиент может написать какой угодно. Без прокси `toNodeHandler(handler, { addressHeader: 'x-client-address' })` кладёт под это имя адрес соединения и заменяет то, что прислал клиент.
- **Начните с большого числа.** У телефонов одного оператора часто общий адрес. Прежде чем уменьшать лимит, посмотрите на `onRefused`.
- **Счётчик живёт в памяти одного процесса** и помнит 10 000 отправителей. Если экземпляров несколько или это serverless, передайте свою функцию поверх общего хранилища: `rateLimit: async (request) => secondsToWait`, 0 пропускает запрос.

`createDelivery` ждёт столько, сколько просит `Retry-After` (не больше часа), добавляет свою паузу и отправляет ту же пачку снова. Репортеры без очереди отправляют событие один раз, поэтому при `429` оно теряется.

### Кого впускать

`authorize: (request) => boolean | Promise<boolean>` смотрит на cookie сессии или на что угодно ещё в запросе, но не должен читать тело. `sendBeacon` не умеет ставить заголовки, поэтому токена в `Authorization` с ним не будет; cookie своего origin приходят. Ошибка в этой функции — ошибка обработчика, `500` у `toNodeHandler`, и ничего не сохраняется.

### Медленное хранилище

Без `timeout` запрос ждёт столько, сколько работает колбэк. С ним страница получает `503`, но сам колбэк **не останавливается**: JavaScript этого не умеет. Задайте хранилищу свой лимит покороче, как в примере.

- С `batch: true` страница с очередью отправит пачку снова. Уже сохранённые события не повторяются, а то, которое ещё пишется, дожидаются и второй раз не начинают.
- Очередь на странице ждёт ответа 15 с, поэтому `timeout` держите меньше.

### Чего здесь нет

Правдивыми числа эти опции не делают: тот, кому можно отправлять, может отправить правдоподобные значения. Сколько разных путей пришлёт посторонний, тоже не ограничивается; агрегатор держится в пределах `maxSeries`, а с [`maxPaths`](#несколько-серверов-релизы-и-окна-времени) такие пути не занимают место настоящих. От настоящего флуда защищайтесь лимитами прокси или CDN: они отвечают раньше Node.js.

Проверено тестами: 8000 случайных и сломанных тел и 3000 запросов по 50 соединениям к локальному HTTP-серверу. Под продакшен-нагрузкой, в настоящем браузере и на телефоне не проверялось.

## Несколько серверов, релизы и окна времени

`webview_lens_vital_quantile` — это p75 одного процесса по последним `maxSamplesPerSeries` значениям ряда. Если серверов несколько, общий p75 из них не собрать: **среднее их p75 — не p75 всех пользователей**. Складывать можно количества, суммы и гистограммы, и опции ниже их дают. Каждая по умолчанию выключена, без них `snapshot()` и `/metrics` такие же, как были:

```ts
const rum = createRumAggregator({
    totals: true,
    histogram: true,
    maxPaths: 30,
    maxReleases: 5,
    windowMs: 3_600_000, // час
});
```

| Опция         | По умолчанию | Что делает                                                                                                                                                                                                            |
| ------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `totals`      | `false`      | Для каждого ряда сумма значений `sum` и число хороших `good`, а ещё `overflow`: сколько событий не нашли места в пределах `maxSeries`                                                                                 |
| `histogram`   | `false`      | Считает значения ещё и по [интервалам](#p75-всех-пользователей), для p75 по нескольким серверам. Даёт и `sum`                                                                                                         |
| `maxPaths`    | без предела  | Сколько путей сохраняют имя. События остальных считаются под `path="other"`, поэтому числа по всем страницам остаются полными                                                                                         |
| `maxReleases` | 0            | Различает столько релизов и добавляет метку `release`. Появился ещё один — удаляется тот, от которого дольше всего ничего не было. Нужен `release` в [конверте](#конверт-события-с-версией-схемы-и-без-личных-данных) |
| `windowMs`    | нет          | Считает ещё и по окнам такой длины, для `windows()`                                                                                                                                                                   |
| `maxWindows`  | 24           | Сколько последних окон хранить, включая текущее                                                                                                                                                                       |

### С Prometheus

`totals: true` добавляет счётчики: `webview_lens_vital_sum` и `_count`, `webview_lens_vital_good_total`, `webview_lens_timing_sum` и `_count`, `webview_lens_series_overflow_total{family}`. Prometheus сам складывает их по серверам и режет по времени, поэтому `windowMs` для него не нужен. Доля хороших LCP за последний час по релизам:

```text
  sum by (release) (rate(webview_lens_vital_good_total{name="LCP",environment="production"}[1h]))
/ sum by (release) (rate(webview_lens_vital_samples_total{name="LCP",environment="production"}[1h]))
```

Если `webview_lens_series_overflow_total` растёт, часть событий никуда не попадает: увеличьте `maxSeries` или задайте `maxPaths`. Одной странице нужно до пяти рядов, по одному на метрику, умножить на число контейнеров и релизов.

С `histogram: true` появляются `webview_lens_vital_bucket` и `webview_lens_timing_bucket`. p75 LCP по всем серверам для каждого релиза:

```text
histogram_quantile(0.75, sum by (le, release) (
  rate(webview_lens_vital_bucket{name="LCP",environment="production"}[1h])
))
```

Не `avg(webview_lens_vital_quantile)`. **Следите за размером:** каждый ряд превращается в Prometheus в 130 (для CLS — в 98). 200 рядов — это около 26 000 строк и 2 МБ в каждом ответе `/metrics`, поэтому ограничьте `maxPaths` теми страницами, на которые смотрите.

### Без Prometheus

Каждый сервер отдаёт отчёт, обычный JSON, а `mergeReports` их складывает:

```ts
import { mergeReports } from 'webview-lens/rum/server';

// На каждом сервере, по адресу, который доступен только вашим:
export const GET = () => Response.json({ total: rum.report(), windows: rum.windows() });

// Там, где их собирают:
const all = mergeReports(answers.map(({ total }) => total));
const lcp = all.vitals.filter(
    ({ name, release, environment }) =>
        name === 'LCP' && release === '1.5.0' && environment === 'production',
);
```

- Ряды с одинаковыми метками становятся одним: `count`, `sum`, `good`, `buckets`. После этого `good / count` — точная доля хороших по всем серверам, `sum / count` — среднее. Опции на всех серверах задайте одинаковые, иначе метки не совпадут.
- Порядок не важен, сложенный отчёт можно складывать дальше. Один и тот же отчёт, переданный дважды, посчитается дважды.
- `report()` считает с первого события после запуска процесса или после `reset()`. После перезапуска всё начинается с нуля.
- Окна в `windows()` начинаются в моменты, кратные `windowMs` от 1970 года, поэтому часы у всех серверов одни и те же. Выберите нужные по `from` и `to` и сложите: `mergeReports(windows.filter(({ to }) => to <= Date.now()))` пропускает то, которое ещё идёт. Чтобы хранить историю, записывайте каждое окно один раз, когда оно закончилось.
- Событие попадает в то окно, когда сервер его **получил**. Очередь на странице может принести его на несколько минут позже.
- У каждого окна свои `maxSeries` и `maxPaths`: место, занятое выдуманными путями, в следующем окне снова свободно.

### p75 всех пользователей

Если на каждом сервере задано `histogram: true`, его находит `estimateQuantile` по отчётам, для любого набора рядов одной метрики: все страницы релиза, одна страница, один контейнер.

```ts
const p75 = estimateQuantile(lcp, 0.75);
// { value: 2330.05, low: 2233.36, high: 2435.5, count: 18250 }, без значений — undefined
```

- **Точность:** p75 лежит между `low` и `high`, а `value` отличается от него не больше чем на **4,4%**. Это верно от 1 мс до 65,5 с, для CLS от 0,001 до 4. Ниже `value` равно 0, а `high` — началу шкалы; выше `high` равно `Infinity`.
- **В Prometheus** `histogram_quantile` проводит внутри интервала прямую, поэтому на тех же интервалах ошибка в худшем случае **9,1%**.
- Рядом с порогом web.dev больше доверяйте `good / count`: это точное число, а p75 хороший, когда хороших не меньше 75%.
- Интервалы растут в 2^(1/8) раза, как `scale` 3 у экспоненциальных гистограмм OpenTelemetry.
- Если хоть на одном сервере нет `histogram`, `estimateQuantile` бросает ошибку: p75 части пользователей выглядел бы как общий.
- `production`, `lab` и `synthetic` — тоже ряды одной метрики: сначала отфильтруйте по `environment`.

### Стал ли новый релиз медленнее: `rum compare`

`webview-lens rum compare` отвечает по тем же отчётам, человеку или задаче CI. На серверах нужны `histogram: true` и `maxReleases`, в репортерах — `release` в [конверте](#конверт-события-с-версией-схемы-и-без-личных-данных). Сохраните отчёт каждого сервера в файл, один отчёт или список из `windows()`:

```bash
curl -s https://metrics-1.internal/rum | jq .total > server-1.json
curl -s https://metrics-2.internal/rum | jq .total > server-2.json
npx webview-lens rum compare server-1.json server-2.json --baseline 1.4.0 --candidate 1.5.0
```

```text
android-webview, all pages
  ✗ LCP: worse, p75 2137 ms → 2541 ms, good 82.0% → 73.1%, 18000 → 5400 events
  – INP: insufficient data, 6000 → 120 events, 500 of each needed
  ✓ TTFB: no clear difference, p75 449 ms → 449 ms (at most 75 ms more), good 96.2% → 96.3%, 18000 → 5400 events
android-webview, by page
  ✗ /event/:id LCP: worse, p75 2137 ms → 3295 ms, good 81.9% → 56.6%, 6000 → 1800 events
  others: 5 no clear difference, 3 insufficient data
```

- **`worse` (хуже)** значит, что верно и то и другое: случайностью это не объяснить (три стандартных отклонения), и разница достаточно большая. Либо p75 сдвинулся больше чем на интервал гистограммы, то есть хотя бы на 9% и 10 мс (для CLS на 0,01), либо доля хороших упала на два пункта.
- **`no clear difference` (явной разницы нет)** не значит «одинаково»: в строке сказано, насколько p75 ещё может оказаться выше.
- **`insufficient data` (мало данных):** у одного из релизов здесь меньше 500 событий; порог меняет `--min-events`. Успехом это не считается никогда.
- **Контейнеры никогда не складываются**, потому что Android и iOS измеряют по-разному. То, чего нет в конверте и в теге `env`, например версия системы, не сравнивается.
- **Код выхода** 1, если что-то стало хуже или сравнить не удалось вообще ничего: мало событий или нет гистограммы. Иначе 0, поэтому смотрите и на счёт в последней строке. `--json` перечисляет все сравнения.
- Считается только `production`. Если релиза нет в отчётах, это ошибка, и в ней названы те, что есть.

Насколько малую разницу видно, зависит от числа событий. В симуляции по 2000 событий на релиз p75, который вырос на 30%, находился всегда, на 20% — примерно в девяти случаях из десяти, на 10% — в одном из четырёх или реже; два одинаковых релиза по 500 событий были названы разными в 2 случаях из 6000.

Сравниваются посещения, а не код: числа меняют и те, кто обновляется поздно, и другая страна, и рекламная кампания, а «все страницы» — ещё и то, что люди чаще открывают медленную. Берите для обоих релизов отчёты за одни и те же дни. Ошибки не сравниваются: отчёт не знает, сколько раз открывали страницы. Числа, которые есть только в Prometheus, команда не читает: сравнивайте их на дашборде.

Проверено тестами и симуляцией, на числах настоящих пользователей не проверялось. Названия команды, флагов и полей `--json` до 1.0 могут измениться.

### Чего эти числа не скажут

- p75 по нескольким десяткам событий скачет сам по себе. Прежде чем сравнивать релизы, посмотрите на `count` или доверьте это [`rum compare`](#стал-ли-новый-релиз-медленнее-rum-compare).
- `good` — это оценка, которую прислала страница; с `recalculateRating: true` у `createVitalsHandler` она считается по значению.
- Одно абсурдное значение от постороннего портит сумму и среднее, а долю хороших и p75 сдвигает на одно событие.

Проверено тестами: события, случайно разложенные по трём агрегаторам, дают те же числа, что и один, который получил все, а каждый перцентиль укладывается в названную ошибку; правило `histogram_quantile` для этого повторено в тесте. С настоящим Prometheus, на отдельных машинах и под продакшен-нагрузкой не проверялось.

## Куда отправлять: Prometheus, Grafana и своё хранилище

`createMetricsPipeline` стоит между обработчиками и местами, где хранятся числа, — приёмниками (sinks). У каждого приёмника своя очередь в памяти, поэтому медленное или упавшее хранилище не задерживает ни страницы, ни остальные приёмники. Приёмник для Prometheus есть в пакете. База данных и Kafka не нужны, а `createRumAggregator` с `/metrics` работает и без этого, как раньше.

<!-- example: examples/rum/self-hosted/server.ts -->

```ts
import http from 'node:http';

import {
    createClientLogHandler,
    createMetricsPipeline,
    createPrometheusSink,
    createTimingsHandler,
    createVitalsHandler,
    toNodeHandler,
} from 'webview-lens/rum/server';

const prometheus = createPrometheusSink({ maxPaths: 30, maxReleases: 3 });

export const metrics = createMetricsPipeline({
    sinks: [prometheus],
    onError: ({ sink, error }) => console.error(`metrics: ${sink} failed`, error),
});

// `batch` takes the queue of the pages (`createDelivery`) too.
const batches = { batch: true, onDropped: metrics.recordDropped };

const routes: Record<string, ReturnType<typeof toNodeHandler>> = {
    '/api/vitals': toNodeHandler(
        createVitalsHandler({
            ...batches,
            recalculateRating: true,
            onMetric: metrics.recordVital,
        }),
    ),
    '/api/timings': toNodeHandler(
        createTimingsHandler({ ...batches, onTiming: metrics.recordTiming }),
    ),
    // Write `entry` to your log here as well: the sinks count errors and get no text.
    '/api/client-log': toNodeHandler(
        createClientLogHandler({ ...batches, onLog: metrics.recordError }),
    ),
};

/** For the pages. */
export const server = http.createServer((req, res) => {
    const route = routes[new URL(req.url ?? '/', 'http://localhost').pathname];

    if (route) return void route(req, res);
    res.writeHead(404).end();
});

const scrape = toNodeHandler(prometheus.handler);

/** For Prometheus, on a port of its own that the internet does not reach. */
export const metricsServer = http.createServer((req, res) => void scrape(req, res));
```

<!-- /example -->

[examples/rum/self-hosted](../../examples/rum/self-hosted/README.ru.md) запускает этот сервер вместе с Prometheus и дашбордом Grafana. [Дашборд](../../examples/rum/self-hosted/grafana/dashboards/webview-lens-rum.json) можно импортировать и в свою Grafana.

### Чьи числа сохраняются

- По умолчанию только `production`, `lab` и `synthetic`. События `preview` и `development` не сохраняются, даже если страница их прислала; `collect: ['production', 'preview']` это меняет.
- Событие без [конверта](#конверт-события-с-версией-схемы-и-без-личных-данных) не говорит, где его измерили, поэтому оно тоже не сохраняется. `defaultEnvironment: 'production'` принимает такие события за реальных пользователей; задайте вместе с ним `scrubLegacy: true` у обработчиков.
- Пропущенное считается: `stats().skipped`, `webview_lens_events_skipped_total{environment}`. Если чисел нет, сначала посмотрите туда.
- В Prometheus у каждого окружения свои имена метрик и свой `maxSeries`: `webview_lens_vital_bucket` для реальных пользователей, `webview_lens_lab_vital_bucket`, `webview_lens_synthetic_vital_bucket`. Запрос, в котором забыли окружение, их не смешает.

### Prometheus

`createPrometheusSink` принимает `prefix` и [опции агрегатора](#несколько-серверов-релизы-и-окна-времени), кроме окон; `totals` и `histogram` включены. Задайте `maxPaths`: каждый ряд превращается в Prometheus примерно в 130. `handler` отвечает на `GET /metrics`, `text()` отдаёт то же самое текстом.

- **Не открывайте `/metrics` наружу.** Там ваши страницы и посещаемость. В примере он на отдельном порту.
- **Нужен процесс, который не завершается.** Там, где каждый запрос может попасть в новый (serverless, edge), счётчики каждый раз начинаются с нуля: возьмите приёмник, в который числа отправляют.
- Несколько серверов: пусть Prometheus опрашивает каждый отдельно, а не через балансировщик.

### Своё хранилище

Приёмник — это объект с именем и `write`:

```ts
import type { MetricsSink } from 'webview-lens/rum/server';

const storage: MetricsSink = {
    name: 'storage',
    write: async ({ id, events }, { signal }) => {
        const answer = await fetch('https://metrics.internal/insert', {
            method: 'POST',
            headers: { 'x-batch-id': id },
            body: JSON.stringify(events),
            signal,
        });

        if (!answer.ok) throw new Error(`the storage answered ${answer.status}`);
    },
};
```

- У события есть `kind` (`vital`, `timing`, `error` или `dropped`), `environment`, `receivedAt` и `data` — то, что проверил обработчик. У ошибки только место: текст и стек — для вашего лога. Все приёмники получают одни и те же объекты, поэтому не меняйте их.
- **Бросьте ошибку, и та же пачка придёт снова** с тем же `id`: через 5 с, 10 с, 20 с и так далее, половина каждой паузы случайная. После восьми попыток от неё отказываются. Ответ может потеряться, и тогда хранилище получит пачку дважды: пусть узнаёт её по `id`.
- Верните `{ refused: 3 }` для событий, которые хранилище не примет никогда. Они считаются и больше не приходят.
- Передайте `signal` в `fetch`. У каждого приёмника одна запись за раз, и та, что не останавливается, держит его очередь.

| Опция           | По умолчанию | Что значит                                                                |
| --------------- | ------------ | ------------------------------------------------------------------------- |
| `maxQueue`      | 10 000       | Сколько событий может ждать одного приёмника; самое старое уступает место |
| `maxBatch`      | 500          | Событий в одной пачке                                                     |
| `flushInterval` | 5000         | Сколько событие ждёт остальных, мс. Приёмник может задать своё значение   |
| `timeout`       | 10 000       | Сколько может идти одна запись, мс                                        |
| `maxAttempts`   | 8            | Попыток, прежде чем от пачки откажутся                                    |
| `onError`       | нет          | `({ sink, error, events, willRetry })` для вашего лога                    |

### Что потерялось

`stats()` считает по каждому приёмнику `waiting`, `written` и `dropped`: `overflow` (очередь была полна), `undelivered` (не удалась последняя попытка или сервер остановили), `refused` (хранилище отказало). Приёмник Prometheus показывает счётчики всех приёмников: `webview_lens_sink_events_total{sink,outcome}` и `webview_lens_sink_waiting{sink}`.

- **Очередь в памяти.** Если процесс упал, то, что в ней ждало, пропало. Когда процесс просят завершиться, вызовите `stop()`: он допишет то, что ждёт, не дольше `timeout`.
- **Страница получает `204` раньше, чем событие попало в хранилище**, поэтому при упавшем хранилище она его не повторит. Если терять событие нельзя, пишите его в `onMetric` сами и ждите конца записи.
- Там, где процесс засыпает между запросами, передайте `flush()` в `waitUntil`.

Проверено тестами: страницы, два сервера, хранилище и опрос по локальному HTTP, когда хранилище лежит, молчит и теряет ответы; 20 000 событий при молчащем хранилище; текст `/metrics` по правилам формата; модуль, у которого есть только глобальные объекты веба; каждая метрика и метка дашборда есть в `/metrics`. Не проверено: настоящие Prometheus и Grafana, настоящая edge-среда, нагрузка продакшена.

## Нюанс по iOS WKWebView

Safari/WKWebView поддерживает `TTFB`, `FCP`, Navigation/Resource Timing, кастомные тайминги (`createTimingReporter`) и сбор ошибок (`captureGlobalErrors`), но никогда не отдаёт `CLS` (в WebKit нет событий layout-shift), а `LCP` и `INP` есть только в свежих iOS (на iOS 26.6 доступны LCP и Event Timing, на старых версиях — нет). Всегда сегментируйте дашборды по тегу `context.env` (`android-webview` vs `ios-wkwebview`).
