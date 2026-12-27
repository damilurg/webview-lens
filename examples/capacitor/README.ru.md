# webview-lens с Capacitor

[English](README.md) | **Русский**

Маленькое приложение на Capacitor, страницу которого отдаёт Vite с вашего компьютера: меняете код, и приложение на
телефоне его показывает. Нативный мост и адрес, как у выпущенного приложения (`https://localhost`), остаются на месте.

## Что понадобится

- Node.js 24 или новее (этого требует Capacitor 9).
- [Android Studio](https://developer.android.com/studio) 2026.1.4 или новее с Android SDK. Откройте её один раз, чтобы
  установка завершилась. Если команда ниже не находит SDK, укажите его папку в `ANDROID_HOME`.
- Android-телефон с включённой отладкой по USB ([как включить](../../docs/ru/getting-started.md#3-android)) и кабель.

## Запуск

1. Скачайте пример и его пакеты:

```bash
git clone https://github.com/damilurg/webview-lens.git
cd webview-lens/examples/capacitor
npm install
```

2. Создайте Android-проект. Достаточно одного раза:

```bash
npm run build
npx cap add android
```

3. Подключите телефон, затем соберите и установите приложение. Первая сборка идёт долго:

```bash
npm run android:dev
```

Приложение откроется и скажет, что страница недоступна (`ERR_CONNECTION_REFUSED`). Так и должно быть: её пока никто
не отдаёт. Команду не останавливайте.

4. Во втором терминале, в той же папке:

```bash
npm run phone
```

Команда запустит Vite и подключится к приложению. Вы увидите `Override on: https://localhost → http://localhost:5173`
и `200 GET /`, а на телефоне **This page comes from: your computer (Vite)**.

5. Измените заголовок в `index.html` и сохраните: телефон покажет его сам. То, что страница пишет в консоль, идёт
   во второй терминал, а Chrome DevTools для неё открыты на `http://localhost:3300`.

Кнопка **Open a native dialog** проверяет мост: окно рисует сам Android, а не страница.

Без кабеля (Android 11+): [свяжите телефон с компьютером](../../docs/ru/getting-started.md#без-кабеля-android-11)
до шага 3, а шаг 4 запустите так:

```bash
npm run phone -- --transport wifi
```

## Зачем `--url https://localhost`

Внутри приложения на Capacitor есть свой маленький сервер: он отвечает на `https://localhost` файлами из самого
приложения, раньше, чем запрос дойдёт до webview-lens. `npm run android:dev` — это
`cap run android --url https://localhost`: адрес тот же, но приложение отдаёт его сети, а там отвечает webview-lens
вашим кодом. Адрес не меняется, поэтому хранилище, cookie и всё, чему нужна защищённая страница, работают как в
выпущенном приложении.

`npm run android` ставит приложение с его собственными файлами, как при выпуске. `npx webview-lens devtools --logs`
работает и с ним, а `npm run phone` подменить его страницу не может.

Собственной живой перезагрузке Capacitor (`--url` с адресом компьютера) webview-lens не нужен. Но страница тогда живёт
на `http://192.168.…`: это незащищённая страница с другим хранилищем и cookie, и телефон должен видеть компьютер по сети.

## В своём приложении

1. `npm i -D webview-lens` и копия `webview-lens.config.json`: в `app` ваш `appId`, в `local` адрес вашего dev-сервера.
2. Соберите страницу и выполните `npx cap run android --url https://localhost`. Код приложения и настройки Capacitor не
   меняются, поэтому в релиз ничего из этого не попадёт.

В Capacitor 8 и старше нет `--url`: укажите `server.url` со значением `https://localhost` в настройках Capacitor,
выполните `npx cap sync android` и уберите эту строку перед релизом.

## Если не работает

| Что видно                                                             | Что делать                                                                                         |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Есть `Override on`, но нет `200 GET /`; страница из файлов приложения | приложение установлено через `npm run android`: выполните `npm run android:dev`                    |
| `ERR_SDK_NOT_FOUND` или `SDK location not found`                      | укажите в `ANDROID_HOME` папку Android SDK (она видна в Android Studio → Settings → Android SDK)   |
| Страница недоступна                                                   | `npm run phone` не запущен или ждёт: он пишет, чего именно                                         |
| `Port 5173 is already in use`                                         | остановите другой dev-сервер или смените порт и в `vite.config.js`, и в `webview-lens.config.json` |
| Другое                                                                | `npx webview-lens doctor`, затем [Проблемы WebView и решения](../../docs/ru/troubleshooting.md)    |

## iPhone

Этот пример его не охватывает. На iOS адрес приложения — `capacitor://localhost`, и `webview-lens dev` подменить его не
может. DevTools и логам страницы (`npx webview-lens devtools --platform ios --logs`) такой адрес не нужен, но с Capacitor
они не проверялись.

## Что проверено

Пока без телефона (2026-12-24, Linux, Capacitor 9.2.1, Vite 8.4.5): пакеты ставятся, страница собирается, `cap add` и
`cap run` доходят до сборки Gradle. Само Android-приложение не собиралось. `npm run phone` запускался с настоящим Vite и
заменителем телефона: страница, логи, вызов нативного плагина и горячая перезагрузка. То, что первым отвечает сервер
самого приложения, а `--url` его отключает, следует из исходного кода Capacitor и Chromium.

## С webview-lens из этого репозитория

Чтобы попробовать изменения, которых ещё нет в npm:

```bash
(cd ../.. && npm ci && npm run build)
npm install --no-save ../..
```
