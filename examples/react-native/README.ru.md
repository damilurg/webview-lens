# webview-lens с React Native

[English](README.md) | **Русский**

Маленькое приложение на React Native (Expo), которое показывает веб-страницу в `react-native-webview`. Приложение
открывает `https://example.com`, а webview-lens подставляет туда страницу с вашего компьютера: меняете код, и приложение
на телефоне его показывает. Адрес и мост React Native остаются на месте.

## Что понадобится

- Node.js 22.13 или новее.
- [Android Studio](https://developer.android.com/studio) с Android SDK, настроенная по
  [руководству Expo](https://docs.expo.dev/get-started/set-up-your-environment/) (Android device, development build,
  сборка локально): в нём есть JDK 17 и `ANDROID_HOME`.
- Android-телефон с включённой отладкой по USB ([как включить](../../docs/ru/getting-started.md#3-android)), кабель и
  интернет.

## Запуск

1. Скачайте пример и его пакеты:

```bash
git clone https://github.com/damilurg/webview-lens.git
cd webview-lens/examples/react-native
npm install
```

2. Подключите телефон, затем соберите и установите приложение. Первая сборка идёт долго:

```bash
npm run android
```

Приложение откроется и покажет **Example Domain**, настоящую страницу по этому адресу. Команду не останавливайте: она
отдаёт код React Native.

3. Во втором терминале, в той же папке:

```bash
npm run phone
```

Команда запустит Vite и подключится к приложению. Вы увидите `Override on: https://example.com → http://localhost:5173`
и `200 GET /`, а на телефоне **Hello from your computer**.

4. Измените заголовок в `web/index.html` и сохраните: телефон покажет его сам. То, что страница пишет в консоль, идёт
   во второй терминал, а Chrome DevTools для неё открыты на `http://localhost:3300`.

Кнопка **Send a message to the app** проверяет мост: текст в тёмной полосе сверху рисует React Native.

Без кабеля (Android 11+): [свяжите телефон с компьютером](../../docs/ru/getting-started.md#без-кабеля-android-11)
до шага 2, а шаг 3 запустите так:

```bash
npm run phone -- --transport wifi
```

## Где какой код

| Часть                                 | Кто отдаёт                  | Что при изменении                                      |
| ------------------------------------- | --------------------------- | ------------------------------------------------------ |
| `App.tsx`: приложение вокруг страницы | Metro, из `npm run android` | приложение обновляется само, webview-lens не участвует |
| `web/`: страница в WebView            | Vite, из `npm run phone`    | страница обновляется сама, через webview-lens          |

## В своём приложении

1. Поставьте `webviewDebuggingEnabled={__DEV__}` у своего `<WebView>`. Это единственная правка в приложении.
2. `npm i -D webview-lens` там, где лежит ваша веб-страница, и копия `webview-lens.config.json`: `app` — пакет вашего
   Android-приложения, `remote` — адрес, который оно открывает (`https://…`), `local` и `cmd` — ваш dev-сервер.
3. Откройте экран с WebView и выполните `npx webview-lens dev`.

С React Native без Expo всё так же: переключатель принадлежит `react-native-webview`.

## Если не работает

| Что видно                                                             | Что делать                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `No debuggable WebView for app …`                                     | откройте приложение на телефоне; в своём приложении проверьте `webviewDebuggingEnabled` и `app` в настройках |
| `SDK location not found` или `Failed to resolve the Android SDK path` | укажите в `ANDROID_HOME` папку Android SDK (она видна в Android Studio → Settings → Android SDK)             |
| На странице всё ещё **Example Domain**                                | `npm run phone` не запущен или ждёт: он пишет, чего именно                                                   |
| `Port 5173 is already in use`                                         | остановите другой dev-сервер или смените порт и в `web/vite.config.mjs`, и в `webview-lens.config.json`      |
| Другое                                                                | `npx webview-lens doctor`, затем [Проблемы WebView и решения](../../docs/ru/troubleshooting.md)              |

## iPhone

Не проверялся. `webviewDebuggingEnabled` работает и на iOS 16.4+, а `dev` там идёт через прокси:
[настройка iOS](../../docs/ru/ios.md).

## Что проверено

Пока без телефона (2026-12-24, Linux, Expo SDK 58, React Native 0.88.2, react-native-webview 14.0.1, Vite 8.4.5): пакеты
ставятся, типы сходятся, Metro собирает код приложения, Expo создаёт Android-проект. Само Android-приложение не
собиралось. `npm run phone` запускался с настоящим Vite и заменителем телефона: страница, логи, сообщение приложению и
горячая перезагрузка.

## С webview-lens из этого репозитория

Чтобы попробовать изменения, которых ещё нет в npm:

```bash
(cd ../.. && npm ci && npm run build)
npm install --no-save ../..
```
