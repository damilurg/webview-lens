import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    diagnosticUrl,
    isSecretLabel,
    isSecretName,
    REDACTED,
    redactMarkup,
    redactSecrets,
    redactValue,
    withoutSecrets,
} from '../src/node/redact.ts';

// Synthetic secrets: each carries SYNTH so a leak is easy to spot. None of them is real.
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU5USDExIn0.c2lnU1lOVEgxMQ';

/** Lines as `attachTelemetry` formats them, each with a secret in another place. */
const LEAKY = [
    '[console.log] fetch https://api.example.test/v1/me?access_token=SYNTH1&page=2',
    '[network] 401 GET https://user:SYNTH2@api.example.test/x#id_token=SYNTH3',
    '[console.log] {Authorization: Bearer SYNTH4, accept: json}',
    '[console.log] headers {"authorization":"Basic U1lOVEg1Cg=="}',
    '[console.log] cookie sid=SYNTH6; theme=dark',
    '[console.log] document.cookie = "csrftoken=SYNTH7"',
    '[console.warn] Set-Cookie: session=SYNTH8; Path=/; HttpOnly',
    '[console.log] login ok {token: SYNTH9, user: anna}',
    '[console.log] {"refresh_token":"SYNTH10","expires_in":3600}',
    `[console.log] got ${JWT}`,
    '[console.log] X-Api-Key: SYNTH12',
    '[network] FAIL POST /login?password=SYNTH13 (net::ERR_FAILED)',
    '[exception] TypeError: boom\n    at f (https://app.example.test/app.js?v=SYNTH14:1:2)',
    '[console.log] sending bearer SYNTH15 to the API',
    '[console.log] {"password":"two words SYNTH16"}',
    "[console.log] {'sessionId': 'SYNTH17'}",
    '[console.log] connect.sid=SYNTH18',
    '[network] 500 GET wss://socket.example.test/live?ticket=SYNTH19',
    '[console.error] PHPSESSID: SYNTH20',
    '[console.log] cart=SYNTH21?x=1; theme=dark',
    '[console.log] /in?h=Bearer SYNTH22&t=SYNTH22',
    '[console.log] twice: Bearer Bearer SYNTH23',
];

/**
 * Addresses that are not absolute, or not whole, with a value no name gives away: `ticket`, `t` and
 * `code` are not secret names. The second string is what `redactSecrets` leaves of the line.
 */
const ADDRESSES: readonly (readonly [line: string, clean: string])[] = [
    // From the root, from the current path, a query alone, without a scheme.
    ['[console.log] go /login?ticket=SYNTH1', '[console.log] go /login?[redacted]'],
    ['[console.log] go login?ticket=SYNTH2&n=1 now', '[console.log] go login?[redacted] now'],
    [
        '[console.log] go ../in?t=SYNTH3 or ./in?t=SYNTH3',
        '[console.log] go ../in?[redacted] or ./in?[redacted]',
    ],
    ['[console.log] replaceState ?code=SYNTH4', '[console.log] replaceState ?[redacted]'],
    [
        '[console.log] //api.example.test/in?t=SYNTH5',
        '[console.log] //api.example.test/in?[redacted]',
    ],
    ['[console.log] //anna:SYNTH6@api.example.test/in', '[console.log] //api.example.test/in'],
    // Fragments, of a sign-in answer and of a hash router.
    ['[console.log] #access_token=SYNTH7&state=SYNTH7', '[console.log] #[redacted]'],
    ['[console.log] /in#code=SYNTH8', '[console.log] /in#[redacted]'],
    ['[console.log] route #/in?ticket=SYNTH9', '[console.log] route #/in?[redacted]'],
    // The whole query is the secret.
    ['[console.log] open /reset?SYNTH10', '[console.log] open /reset?[redacted]'],
    ['[console.log] open /magic#SYNTH11', '[console.log] open /magic#[redacted]'],
    // Where a log has them: a failed request, an object, JSON inside JSON, an exception, a location.
    ['[network] 401 GET /api/me?ticket=SYNTH12', '[network] 401 GET /api/me?[redacted]'],
    [
        '[network] FAIL GET /me?t=SYNTH13 (net::ERR_FAILED)',
        '[network] FAIL GET /me?[redacted] (net::ERR_FAILED)',
    ],
    [
        '[console.log] {url: "/in?ticket=SYNTH14", user: anna}',
        '[console.log] {url: "/in?[redacted]", user: anna}',
    ],
    [
        String.raw`[console.log] {"b":"{\"url\":\"/in?t=SYNTH15\"}"}`,
        '[console.log] {"b":"{\\"url\\":\\"/in?[redacted]"}"}',
    ],
    [
        '[exception] Error: no route /in?t=SYNTH16\n    at f (/app.js?v=SYNTH16:1:2)',
        '[exception] Error: no route /in?[redacted]\n    at f (/app.js?[redacted])',
    ],
    // Percent-encoded inside another address, once and twice.
    ['[console.log] next=%2Fin%3Fticket%3DSYNTH17', '[console.log] next=%2Fin%3F[redacted]'],
    [
        '[network] 404 GET https://a.example.test/to/%2Fin%3Ft%3DSYNTH18',
        '[network] 404 GET https://a.example.test/to/%2Fin%3F[redacted]',
    ],
    ['[console.log] %252Fin%253Fticket%253DSYNTH19', '[console.log] %252Fin%253F[redacted]'],
    // A bracket or an apostrophe in a value does not end the address.
    ['[console.log] /in?f=fn(1)&ticket=SYNTH20', '[console.log] /in?[redacted]'],
    ["[console.log] /in?q=d'or&ticket=SYNTH21", '[console.log] /in?[redacted]'],
    [
        '[network] 500 GET https://a.example.test/in?f=fn(1)&ticket=SYNTH22',
        '[network] 500 GET https://a.example.test/in',
    ],
    // A long string in a logged object arrives without its middle, the question mark included.
    [
        '[console.log] {url: https://a.example.test/catalog/i…e=2&t=SYNTH23}',
        '[console.log] {url: https://a.example.test/catalog/i…[redacted]',
    ],
    [
        '[console.log] {url: /catalog/items…SYNTH24, n: 1}',
        '[console.log] {url: /catalog/items…[redacted] n: 1}',
    ],
];

/** `value` as JSON inside a string of another JSON, `depth` times: `{"body":"{\\"token\\":…}"}`. */
const nested = (value: unknown, depth: number): string =>
    depth === 0 ? JSON.stringify(value) : JSON.stringify({ body: nested(value, depth - 1) });

/** JSON kept in a string, where the quotes of names and values are escaped; then what is left. */
const NESTED: readonly (readonly [line: string, clean: string])[] = [
    // A log argument, the body of a failed request, a store saved in a store.
    [
        String.raw`[console.log] {"id":1,"user":"{\"refresh_token\":\"SYNTH1\",\"ttl\":60}"}`,
        String.raw`[console.log] {"id":1,"user":"{\"refresh_token\":[redacted],\"ttl\":60}"}`,
    ],
    [
        String.raw`[console.error] POST /pay 500 {"body":"{\"b\":\"{\\\"pwd\\\":\\\"SYNTH2\\\",\\\"n\\\":1}\"}"}`,
        String.raw`[console.error] POST /pay 500 {"body":"{\"b\":\"{\\\"pwd\\\":[redacted],\\\"n\\\":1}\"}"}`,
    ],
    [
        String.raw`[console.log] {"b":"{\n  \"otp\" : 123456,\n  \"n\" : 2\n}"}`,
        String.raw`[console.log] {"b":"{\n  \"otp\" : [redacted],\n  \"n\" : 2\n}"}`,
    ],
    // An escaped quote inside a value does not end it, at any level; a backslash at its end does not hide the end.
    [
        String.raw`[console.log] {"password":"a\"SYNTH3","n":1}`,
        '[console.log] {"password":[redacted],"n":1}',
    ],
    [
        String.raw`[console.log] {"b":"{\"password\":\"a\\\"SYNTH4\\\\\",\"n\":1}"}`,
        String.raw`[console.log] {"b":"{\"password\":[redacted],\"n\":1}"}`,
    ],
    // Cut short by the page: the quote that ends the value is missing.
    [
        String.raw`[console.log] {"b":"{\"token\":\"SYNTH5…","n":1}`,
        String.raw`[console.log] {"b":"{\"token\":[redacted]","n":1}`,
    ],
    [
        String.raw`[console.log] {"b":"{\"token\":\"SYNTH6 SYN`,
        String.raw`[console.log] {"b":"{\"token\":[redacted]`,
    ],
    // JSON as a string of its own, and in single quotes, as a page prints an object.
    [
        String.raw`[console.log] "{\"token\":\"SYNTH7\"}"`,
        String.raw`[console.log] "{\"token\":[redacted]}"`,
    ],
    [`[console.log] {body: '{"token":"SYNTH8"}'}`, `[console.log] {body: '{"token":[redacted]}'}`],
    [
        String.raw`[console.log] {'body': '{\'token\':\'SYNTH9\'}'}`,
        String.raw`[console.log] {'body': '{\'token\':[redacted]}'}`,
    ],
    // Not JSON inside the string: a form body, headers on lines of their own.
    ['[console.log] {"body":"token=SYNTH10&n=1"}', '[console.log] {"body":"token=[redacted]&n=1"}'],
    [
        String.raw`[console.log] {"h":"accept: x\r\nauthorization: Basic SYNTH11\r\nn: 1","n":1}`,
        '[console.log] {"h":"accept: x\\r\\nauthorization: [redacted]","n":1}',
    ],
    [
        String.raw`[console.log] {"t":"one\npwd=SYNTH12 two\nBearer SYNTH12 three"}`,
        String.raw`[console.log] {"t":"one\npwd=[redacted] two\n[redacted] three"}`,
    ],
    [`[console.log] {"t":"got\\n${JWT}"}`, String.raw`[console.log] {"t":"got\n[redacted]"}`],
    // Slashes escaped as well, as PHP does.
    [
        String.raw`[console.log] {"b":"{\"url\":\"https:\/\/anna:SYNTH13@a.test\/in\"}"}`,
        String.raw`[console.log] {"b":"{\"url\":\"https:\/\/a.test\/in\"}"}`,
    ],
];

/** Values that are not one quoted string right after their name; then what is left of the line. */
const SHAPES: readonly (readonly [line: string, clean: string])[] = [
    // An object or a list under a secret's name goes as a whole, brackets and quotes in it included.
    [
        '[console.log] {"tokens":{"access":"SYNTH1","n":[1,{"r":"SYNTH1"}]},"page":1}',
        '[console.log] {"tokens":[redacted],"page":1}',
    ],
    [
        '[console.log] {"session":["SYNTH2",{"id":"SYNTH2"}],"page":1}',
        '[console.log] {"session":[redacted],"page":1}',
    ],
    [
        String.raw`[console.log] {"tokens" : { "a": "}\"]SYNTH3", "b": "SYNTH3" }, "page": 1}`,
        '[console.log] {"tokens" : [redacted], "page": 1}',
    ],
    [
        "[console.log] {tokens: {access: 'SYNTH4', note: don't, id: SYNTH4}, page: 1}",
        '[console.log] {tokens: [redacted], page: 1}',
    ],
    ['[console.log] tokens = [SYNTH5, SYNTH5] done', '[console.log] tokens = [redacted] done'],
    [
        String.raw`[console.log] {"b":"{\"tokens\":{\"a\":\"}SYNTH6\"},\"n\":1}","n":1}`,
        String.raw`[console.log] {"b":"{\"tokens\":[redacted],\"n\":1}","n":1}`,
    ],
    // Cut short by the page inside the object: what is around the string stays.
    [
        String.raw`[console.log] {"b":"{\"tokens\":{\"a\":\"SYNTH7…","n":1}`,
        String.raw`[console.log] {"b":"{\"tokens\":[redacted]","n":1}`,
    ],
    [
        String.raw`[console.log] {"b":"{\"tokens\":{\"a\":77977","n":1}`,
        String.raw`[console.log] {"b":"{\"tokens\":[redacted]","n":1}`,
    ],
    ['[console.log] {"tokens":{"a":["SYNTH8", ', '[console.log] {"tokens":[redacted]'],
    // A pair right after another name.
    ['[console.log] user: token=SYNTH9 ok', '[console.log] user: token=[redacted] ok'],
    ['[console.log] body=token=SYNTH10&n=1', '[console.log] body=token=[redacted]&n=1'],
    ['[console.log] a:b:pwd:SYNTH11', '[console.log] a:b:pwd:[redacted]'],
    [
        '[console.log] at https://a.example.test/token=SYNTH12/x',
        '[console.log] at https://a.example.test/token=[redacted]',
    ],
    ['[console.log] {token => SYNTH13}', '[console.log] {token => [redacted]}'],
    ['[console.log] {"token" => "SYNTH14"}', '[console.log] {"token" => [redacted]}'],
    // Quotes and `=` written as \u0022 and \u003d, as PHP and Gson do.
    [
        String.raw`[console.log] {"b":"{\u0022token\u0022:\u0022two SYNTH15\u0022,\u0022n\u0022:1}"}`,
        String.raw`[console.log] {"b":"{\u0022token\u0022:[redacted],\u0022n\u0022:1}"}`,
    ],
    [
        String.raw`[console.log] {"b":"{\u0022pwd\u0022:\u0022a\\\u0022SYNTH16\u0022,\u0022otp\u0022:77977}"}`,
        String.raw`[console.log] {"b":"{\u0022pwd\u0022:[redacted],\u0022otp\u0022:[redacted]}"}`,
    ],
    [
        String.raw`[console.log] {"b":"{\u0022tokens\u0022:{\u0022a\u0022:\u0022SYNTH17\u0022}}"}`,
        String.raw`[console.log] {"b":"{\u0022tokens\u0022:[redacted]}"}`,
    ],
    [
        String.raw`[console.log] {"b":"{\u0022token\u0022:\u0022SYNTH18…","n":1}`,
        String.raw`[console.log] {"b":"{\u0022token\u0022:[redacted]","n":1}`,
    ],
    [
        String.raw`[console.log] {"b":"n=1\u0026pwd\u003dSYNTH19\u0026m=1"}`,
        String.raw`[console.log] {"b":"n=1\u0026pwd\u003d[redacted]\u0026m=1"}`,
    ],
    // JSON and pairs percent-encoded, once and twice: from the secret on the word is cut.
    [
        '[console.log] %7B%22n%22%3A1%2C%22token%22%3A%22SYNTH20%22%7D done',
        '[console.log] %7B%22n%22%3A1%2C%22token%22%3A[redacted] done',
    ],
    [
        '[console.log] %257B%2522tokens%2522%253A%257B%2522a%2522%253A%2522SYNTH21',
        '[console.log] %257B%2522tokens%2522%253A[redacted]',
    ],
    ['[console.log] user=%7Bsid%3ASYNTH22%7D', '[console.log] user=%7Bsid%3A[redacted]'],
    ['[console.log] {%22otp%22:%22SYNTH23%22}', '[console.log] {%22otp%22:[redacted]'],
    [
        '[console.log] %7B%22b%22%3A%22%7B%5C%22token%5C%22%3A%5C%22SYNTH24%5C%22%7D%22%7D',
        '[console.log] %7B%22b%22%3A%22%7B%5C%22token%5C%22%3A[redacted]',
    ],
    // A name and its value side by side: `Object.entries`, headers, cookies.
    [
        '[console.log] [["accessToken","SYNTH25"],["theme","dark"]]',
        '[console.log] [["accessToken",[redacted]],["theme","dark"]]',
    ],
    [
        String.raw`[console.log] {"b":"[[\"sid\",\"SYNTH26\"],[\"otp\", 77977]]"}`,
        String.raw`[console.log] {"b":"[[\"sid\",[redacted]],[\"otp\", [redacted]]]"}`,
    ],
    ['[console.log] ["tokens",{"a":"SYNTH27"}]', '[console.log] ["tokens",[redacted]]'],
    ['[console.log] ["token","SYNTH28 SYN', '[console.log] ["token",[redacted]'],
    [
        '[console.log] {"name":"connect.sid","value":"SYNTH29","path":"/"}',
        '[console.log] {"name":"connect.sid","value":[redacted],"path":"/"}',
    ],
    [
        String.raw`[console.log] {"b":"{\u0022name\u0022:\u0022sid\u0022,\u0022value\u0022:\u0022SYNTH32\u0022}"}`,
        String.raw`[console.log] {"b":"{\u0022name\u0022:\u0022sid\u0022,\u0022value\u0022:[redacted]}"}`,
    ],
    ["[console.log] %22pwd%22%3A%22a''SYNTH33%22", '[console.log] %22pwd%22%3A[redacted]'],
    // The same as a page prints an object and a list without quotes.
    ['[console.log] {name: sid, value: SYNTH30}', '[console.log] {name: sid, value: [redacted]}'],
    ['[console.log] {0: accessToken, 1: SYNTH31}', '[console.log] {0: accessToken, 1: [redacted]}'],
    // `console.log('token', token)`: only a value that looks like a key.
    [
        '[console.log] token SYNTHa1b2c3d4e5f6 (/src/app.ts:10:5)',
        '[console.log] token [redacted] (/src/app.ts:10:5)',
    ],
];

/** Sign-in and payment screens: names of codes and card numbers; then what is left of the line. */
const CODES: readonly (readonly [line: string, clean: string])[] = [
    // As a page prints an object, as JSON, as a form body, as headers.
    [
        '[console.log] {pin: 77977, cvv: 77977, step: 2}',
        '[console.log] {pin: [redacted], cvv: [redacted], step: 2}',
    ],
    [
        '[console.log] {"cardPin":"77977","cvc2":77977,"amount":100}',
        '[console.log] {"cardPin":[redacted],"cvc2":[redacted],"amount":100}',
    ],
    ['[console.log] user_pwd=SYNTH1&step=2', '[console.log] user_pwd=[redacted]&step=2'],
    [
        '[console.log] X-OTP-Code: 77977, x-pin: 77977',
        '[console.log] X-OTP-Code: [redacted], x-pin: [redacted]',
    ],
    ['[console.log] otpCode => 77977 ok', '[console.log] otpCode => [redacted] ok'],
    ['[console.log] passphrase: "two SYNTH2"', '[console.log] passphrase: [redacted]'],
    // A name that starts with a digit.
    ['[console.log] {2fa: 77977, n: 1}', '[console.log] {2fa: [redacted], n: 1}'],
    ['[console.log] {"2fa_code":"77977"}', '[console.log] {"2fa_code":[redacted]}'],
    // Digits in groups, as a card number is typed: the page prints a string without quotes.
    [
        '[console.log] {cardNumber: 7797 7977 9779 7797, exp: 12/30}',
        '[console.log] {cardNumber: [redacted], exp: 12/30}',
    ],
    ['[console.log] otp = 779 779 sent', '[console.log] otp = [redacted] sent'],
    // The body of a failed request, encoded pairs, a name next to its value.
    [
        String.raw`[console.error] POST /pay 500 {"body":"{\"pan\":\"77977\",\"csc\":\"77977\",\"n\":1}"}`,
        String.raw`[console.error] POST /pay 500 {"body":"{\"pan\":[redacted],\"csc\":[redacted],\"n\":1}"}`,
    ],
    ['[console.log] %22pin_code%22%3A%2277977%22', '[console.log] %22pin_code%22%3A[redacted]'],
    ['[console.log] ["passcode","77977"]', '[console.log] ["passcode",[redacted]]'],
    [
        '[console.log] {"name":"cardNumber","value":"7797 7977"}',
        '[console.log] {"name":"cardNumber","value":[redacted]}',
    ],
    [
        '[network] 422 POST https://a.example.test/pay?pin=77977',
        '[network] 422 POST https://a.example.test/pay',
    ],
    [
        String.raw`[console.log] {"t":"one\npin=77977 two"}`,
        String.raw`[console.log] {"t":"one\npin=[redacted] two"}`,
    ],
];

/** Names in square brackets, as forms and query strings nest them, and labels; then what is left. */
const BRACKETS: readonly (readonly [line: string, clean: string])[] = [
    // A form body: one level, several, a list, a name with a short secret one.
    [
        '[console.log] user[email]=a&user[password]=SYNTH1&step=2',
        '[console.log] user[email]=a&user[password]=[redacted]&step=2',
    ],
    [
        '[console.log] card[cvc]=77977&card[exp]=12',
        '[console.log] card[cvc]=[redacted]&card[exp]=12',
    ],
    ['[console.log] a[b][password]=SYNTH2&n=1', '[console.log] a[b][password]=[redacted]&n=1'],
    [
        '[console.log] a[pin][]=77977&a[pin][1]=77977',
        '[console.log] a[pin][]=[redacted]&a[pin][1]=[redacted]',
    ],
    ['[console.log] user[2fa]=77977 ok', '[console.log] user[2fa]=[redacted] ok'],
    ['[console.log] login[auth]=SYNTH3', '[console.log] login[auth]=[redacted]'],
    // All under a secret's name is secret, as in an object: tokens: {access: …}.
    ['[console.log] tokens[access]=SYNTH4&n=1', '[console.log] tokens[access]=[redacted]&n=1'],
    // A name split between the brackets.
    [
        '[console.log] card[number]=7797797797797977&card[holder]=Ann',
        '[console.log] card[number]=[redacted]&card[holder]=Ann',
    ],
    // Percent-encoded brackets, once and twice, with and without an encoded `=`.
    [
        '[console.log] user%5Bemail%5D=a&user%5Bpassword%5D=SYNTH5&n=1',
        '[console.log] user%5Bemail%5D=a&user%5Bpassword%5D=[redacted]&n=1',
    ],
    ['[console.log] card%5bcvc%5d=77977&n=1', '[console.log] card%5bcvc%5d=[redacted]&n=1'],
    ['[console.log] a%5Bb%5D%5Bpin%5D=77977&n=1', '[console.log] a%5Bb%5D%5Bpin%5D=[redacted]&n=1'],
    ['[console.log] b=user%5Bpwd%5D%3DSYNTH6 ok', '[console.log] b=user%5Bpwd%5D%3D[redacted] ok'],
    ['[console.log] user%255Bpin%255D%253D77977', '[console.log] user%255Bpin%255D%253D[redacted]'],
    [
        '[console.log] %7B%22user%5Bpin%5D%22%3A%2277977%22%7D',
        '[console.log] %7B%22user%5Bpin%5D%22%3A[redacted]',
    ],
    // As a page prints an object, as JSON, in JSON inside a string, in code, as PHP prints an array.
    [
        '[console.log] {user[password]: SYNTH7, user[name]: ann}',
        '[console.log] {user[password]: [redacted], user[name]: ann}',
    ],
    [
        '[console.log] {"user[password]":"two SYNTH8","user[name]":"ann"}',
        '[console.log] {"user[password]":[redacted],"user[name]":"ann"}',
    ],
    [
        String.raw`[console.log] {"b":"{\"card[cvc]\":\"77977\",\"n\":1}"}`,
        String.raw`[console.log] {"b":"{\"card[cvc]\":[redacted],\"n\":1}"}`,
    ],
    [
        String.raw`[console.log] {"b":"n=1\u0026user[pin]\u003d77977\u0026m[n]\u003d1"}`,
        String.raw`[console.log] {"b":"n=1\u0026user[pin]\u003d[redacted]\u0026m[n]\u003d1"}`,
    ],
    [
        '[console.error] POST /in 422 {"body":"user[password]=SYNTH9&n=1"}',
        '[console.error] POST /in 422 {"body":"user[password]=[redacted]&n=1"}',
    ],
    [
        `[console.log] form["password"] = 'two SYNTH10'`,
        '[console.log] form["password"] = [redacted]',
    ],
    [
        '[console.log] Array ( [pin] => 77977 [n] => 1 )',
        '[console.log] Array ( [pin] => [redacted] [n] => 1 )',
    ],
    // A name next to its value.
    ['[console.log] ["login[auth]","SYNTH11"]', '[console.log] ["login[auth]",[redacted]]'],
    [
        '[console.log] {"name":"login[auth]","value":"SYNTH12"}',
        '[console.log] {"name":"login[auth]","value":[redacted]}',
    ],
    [
        '[console.log] user[token] SYNTHa1b2c3d4e5f6 (/src/app.ts:10:5)',
        '[console.log] user[token] [redacted] (/src/app.ts:10:5)',
    ],
    // A label of two words: the second one alone is no secret.
    ['[console.log] PIN code: 77977 ok', '[console.log] PIN code: [redacted] ok'],
    ['[console.log] Card number: 7797 7977 9779 7797', '[console.log] Card number: [redacted]'],
    ['[console.log] your security code = 77977', '[console.log] your security code = [redacted]'],
    [
        '[console.log] 2FA code: 77977, SMS code: 77977',
        '[console.log] 2FA code: [redacted], SMS code: [redacted]',
    ],
    [
        String.raw`[console.log] {"t":"hi\npin code: 77977"}`,
        String.raw`[console.log] {"t":"hi\npin code: [redacted]"}`,
    ],
    ['[console.log] {"Card number":"77977"}', '[console.log] {"Card number":[redacted]}'],
    // A card number under a neutral name: its length tells.
    [
        '[console.log] {card: {number: 7797 7977 9779 7797, exp: 12/30}}',
        '[console.log] {card: {number: [redacted], exp: 12/30}}',
    ],
    [
        String.raw`[console.log] {"b":"{\"card\":{\"number\":\"7797797797797977\",\"exp\":1}}"}`,
        String.raw`[console.log] {"b":"{\"card\":{\"number\":[redacted],\"exp\":1}}"}`,
    ],
    ['[console.log] number: 7797-7977-9779-7797, n: 1', '[console.log] number: [redacted], n: 1'],
];

/** What a page logs as one word of any length, and what made a rule start over at every character. */
const LONG: readonly (readonly [what: string, part: string])[] = [
    ['base64', 'iVBORw0KGgo/AAAANSUhEUg+'],
    ['base64url or a hex dump', 'aB3dE5gH7j'],
    ['one letter', 'a'],
    ['digits', '1'],
    ['words with dots', 'a.'],
    ['words with dashes', 'a-'],
    ['numbers with dashes', '1-'],
    ['key=value joined by &', 'key=value&'],
    ['key=value without a separator', 'a='],
    ['a cookie string', 'theme=dark; '],
    ['the start of a JWT over and over', 'eyJ-'],
    ['an address path', '/static/a.b-c'],
    ['addresses in one word', 'a://b.test/'],
    ['quoted names', '"a'],
    ['words and spaces', 'a '],
    ['spaces', ' '],
    ['backslashes', '\\'],
    ['escaped quotes', '\\"'],
    ['escaped names', '\\"a\\":'],
    ['names without an end of their value', '"token":\\"'],
    ['names of secrets, each quoted deeper', '\\\\\\"token\\\\\\":\\\\\\"a\\"'],
    ['headers with backslashes', 'cookie:\\\\"'],
    ['objects without an end', '"token":{'],
    ['objects under a secret name', '"token":{"a":"b"},'],
    ['lists in lists', '["token",['],
    ['a name and a value without an end', '["token","a'],
    ['a name and a value in different quotes', `['token',"b' `],
    ['named values', '{"name":"sid","value":"a'],
    ['pairs in pairs', 'a:token='],
    ['names and pairs', 'a:b='],
    ['escaped quote codes', '\\u0022'],
    ['quote codes with a name', '\\u0022token\\u0022:\\u0022a'],
    ['percent signs', '%25'],
    ['fields without a value', 'name:'],
    ['brackets after an encoded name', "token%3D'')"],
    ['encoded quotes', 'a%22'],
    ['encoded backslashes', 'a%5C'],
    ['encoded pairs', 'a%3Ab%22'],
    ['secret names and spaces', 'token '],
    ['opening brackets', '["'],
    ['words in camel case', 'aB'],
    ['names of codes', 'otpCode'],
    ['names of codes in snake case', 'pin_code_'],
    ['short names of codes and their values', 'pin:1 '],
    ['digits in groups', 'pin: 7797 7977 '],
    ['names in brackets', 'a[b]='],
    ['one name of many brackets', '[a]'],
    ['closing brackets', ']='],
    ['encoded brackets', '%5Ba%5D'],
    ['encoded names in brackets', '%5Ba%5D%3D'],
    ['encoded closing brackets', '%5D%3D'],
    ['names in brackets, escaped', 'a[\\"pin\\"]:\\"'],
    ['closing brackets and spaces', ']  '],
    ['labels of two words', 'PIN code:'],
    ['labels without a value', 'PIN code:)'],
    ['labels and objects without an end', 'PIN code: {'],
    ['numbers', 'number:7797 '],
];

describe('redactSecrets: what reaches a coding agent', () => {
    it('no synthetic secret survives, in any of the places a page puts one', () => {
        for (const line of LEAKY) {
            const clean = redactSecrets(line);

            assert.doesNotMatch(clean, /SYNTH|U1lOVEg|eyJ/, `${line}\n→ ${clean}`);
        }
    });

    it('keeps what the agent needs: the address without the query, the other fields, the level', () => {
        assert.equal(
            redactSecrets(LEAKY[0] ?? ''),
            '[console.log] fetch https://api.example.test/v1/me',
        );
        assert.equal(redactSecrets(LEAKY[1] ?? ''), '[network] 401 GET https://api.example.test/x');
        assert.equal(
            redactSecrets(LEAKY[2] ?? ''),
            `[console.log] {Authorization: ${REDACTED}, accept: json}`,
        );
        assert.equal(
            redactSecrets(LEAKY[7] ?? ''),
            `[console.log] login ok {token: ${REDACTED}, user: anna}`,
        );
        assert.equal(
            redactSecrets(LEAKY[8] ?? ''),
            `[console.log] {"refresh_token":${REDACTED},"expires_in":3600}`,
        );
        assert.equal(
            redactSecrets(LEAKY[11] ?? ''),
            `[network] FAIL POST /login?${REDACTED} (net::ERR_FAILED)`,
        );
    });

    it('cuts relative, encoded and shortened addresses like absolute ones, whatever the name', () => {
        for (const [line, clean] of ADDRESSES) assert.equal(redactSecrets(line), clean);
    });

    it('cuts secrets in JSON kept in a string of another JSON, and leaves what is around them', () => {
        for (const [line, clean] of NESTED) assert.equal(redactSecrets(line), clean);
    });

    it('cuts objects, lists, pairs after a name, encoded quotes and names next to their value', () => {
        for (const [line, clean] of SHAPES) assert.equal(redactSecrets(line), clean);
    });

    it('cuts PINs, one-time codes, passphrases and card data by their names', () => {
        for (const [line, clean] of CODES) assert.equal(redactSecrets(line), clean);
    });

    it('cuts names in square brackets, labels of two words and a card number under `number`', () => {
        for (const [line, clean] of BRACKETS) assert.equal(redactSecrets(line), clean);
    });

    it('JSON inside JSON is cut at any depth: a token, text with quotes, a number, headers', () => {
        const secrets = {
            access_token: 'SYNTH1',
            password: 'two "words" \\ SYNTH2 \\',
            otp: 779911,
            headers: {
                Authorization: 'Digest user="a", response="SYNTH3"',
                Cookie: 'a=1; t=SYNTH4',
            },
            url: 'https://a.example.test/in?ticket=SYNTH5',
            tokens: { access: 'SYNTH7 "}" \\', list: ['SYNTH7', { id: 779911 }] },
            entries: [['refreshToken', 'SYNTH8 "]']],
            cookies: [{ name: 'sid', value: 'SYNTH9' }],
            form: 'user: token=SYNTH10',
            log: `line\nBearer SYNTH6\n${JWT}`,
            page: 'cart',
        };

        for (let depth = 0; depth <= 8; depth += 1) {
            const line = `[console.log] save ${nested(secrets, depth)} done`;

            for (const clean of [redactSecrets(line), redactMarkup(line)]) {
                assert.doesNotMatch(clean, /SYNTH|779911|eyJ/, `depth ${depth}`);
                assert.match(clean, /access_token.*page\\*":\\*"cart.* done$/, `depth ${depth}`);
                assert.equal(redactSecrets(clean), clean, `depth ${depth}, twice`);
            }
        }
    });

    it('JSON inside JSON cut short at any character leaves no part of a token', () => {
        for (const depth of [0, 1, 2, 3]) {
            const line = nested(
                {
                    page: 1,
                    token: 'SYNTH "SYNTH" SYNTH',
                    pwd: 'SYNTH',
                    tokens: { a: 'SYNTH "}" SYNTH', b: ['SYNTH'] },
                    list: [['token', 'SYNTH "]" SYNTH']],
                },
                depth,
            );

            for (let length = 1; length <= line.length; length += 1) {
                assert.doesNotMatch(
                    redactSecrets(line.slice(0, length)),
                    /SY/,
                    `${depth}, ${length}`,
                );
            }
        }
    });

    it('every name on the lists cuts its value, as JSON and as a pair, in camel and snake case', () => {
        for (const name of [
            'token',
            'client_secret',
            'passwd',
            'passcode',
            'passphrase',
            'userPwd',
            'apiKey',
            'accessKey',
            'private_key',
            'session',
            'PHPSESSID',
            'jwt',
            'credentials',
            'signature',
            'csrf',
            'X-XSRF',
            'otpCode',
            'one-time-code',
            'smsCode',
            'verification_code',
            'confirmationCode',
            'security-code',
            'mfaCode',
            'twoFaCode',
            'cardNumber',
            'cc_num',
            'auth',
            'sid',
            'pass',
            'mfa',
            '2fa',
            'pin',
            'pincode',
            'masked_pan',
            'csc',
            'totp',
            'cardCVV',
            'cardcvc',
            'cardpin',
            'userpin',
            'user_pass',
            'cardNo',
            'pinCode',
            'pin_value',
            'pinNumber',
            'pinInput',
            'pin-field',
            'pinDigit',
            'pin-digits',
            'pinHash',
            'pin_new',
            'pinOld',
            'pinRepeat',
            'pin_again',
            'pinConfirm',
            'pinConfirmation',
        ]) {
            assert.equal(redactSecrets(`{"${name}":"SYNTH"}`), `{"${name}":${REDACTED}}`);
            assert.equal(redactSecrets(`a=1&${name}=77977&n=1`), `a=1&${name}=${REDACTED}&n=1`);
        }
        for (const label of ['PIN code', 'Card number', 'API key', 'Session id']) {
            assert.equal(redactSecrets(`${label}: 77977 ok`), `${label}: ${REDACTED} ok`);
        }
    });

    it('a long line without an address does not hold the server up', () => {
        for (const line of ['/', '//', '?', '#', '…', '%3F', "')", 'a/', '/a?', '%25'].map((part) =>
            part.repeat(100_000),
        )) {
            const start = performance.now();

            redactSecrets(line);
            assert.ok(performance.now() - start < 2000, line.slice(0, 6));
        }
    });

    for (const [what, part] of LONG) {
        it(`${what}: the time grows with the length, not with its square`, () => {
            // The shorter one first: a slow rule fails here, and does not hang on the longer one.
            for (const length of [50_000, 1_000_000]) {
                const line = `[console.log] ${part.repeat(Math.ceil(length / part.length))}`;
                const start = performance.now();

                redactMarkup(line);

                const took = Math.round(performance.now() - start);

                // Milliseconds in practice; a rule that rescans the line takes minutes for the longer.
                assert.ok(took < (length === 50_000 ? 500 : 5000), `${length}: ${took} ms`);
            }
        });
    }

    it('a secret inside, before or after a very long string is cut like in a short line', () => {
        const long = 'aB3dE5gH7j'.repeat(5_000);

        for (const line of [
            `[console.log] ${long} token=SYNTH1`,
            `[console.log] token=SYNTH2 ${long}`,
            `[console.log] {"image":"${long}","access_token":"SYNTH3"}`,
            `[console.log] {"password":"SYNTH4${long}SYNTH4"}`,
            `[console.log] token: SYNTH5${long}SYNTH5`,
            `[console.log] a=${long}&session=SYNTH6&b=${long}`,
            `[console.log] ${'k=v&'.repeat(50_000)}token=SYNTH7`,
            `[network] 401 GET https://a.example.test/${long}?t=SYNTH8${long}SYNTH8`,
            `[console.log] /${long}?ticket=SYNTH9`,
            `[console.log] ${'a.'.repeat(50_000)}b://user:SYNTH10@a.example.test/in#t=SYNTH10`,
            `[console.log] theme=${long}; sid=SYNTH11; img=${long}`,
            `[console.log] ${long}=1; t=SYNTH12`,
            `[console.log] Authorization: Basic SYNTH13${long}SYNTH13`,
            `[console.log] bearer SYNTH14${long}SYNTH14`,
            `[console.log] ${'eyJ-'.repeat(50_000)}.eyJzdWIi${long}.U1lOVEg1${long}`,
            `[console.log] ${long}.token=SYNTH16`,
            `[console.log] data:image/png;base64,${long}?t=SYNTH17&token=SYNTH17`,
        ]) {
            const what = line.replaceAll(long, '<long>').slice(0, 120);

            // Not `doesNotMatch`: it would print the whole line.
            for (const clean of [redactSecrets(line), redactMarkup(line)]) {
                assert.equal(/SYNTH|U1lOVEg|eyJzdWIi/.exec(clean)?.[0], undefined, what);
            }
        }
    });

    it('ordinary lines stay as they are', () => {
        for (const line of [
            '[console.log] rendered 3 items in 12 ms (/src/app.ts:10:5)',
            '[exception] Error: Invalid input: name (/src/form.ts:4:1)',
            '[console.log] basic setup done',
            '[console.log] {inside: 3, author: Anna}',
            '[network] 404 GET https://cdn.example.test/logo.svg',
            '[console.info] http://localhost:5173 is ready',
            '[console.log] ready? yes. and/or? #42, color #fff, a ?? b',
            '[console.log] 12/24? (see /docs/faq?), done',
            "[console.log] fetch('/api/items') then /api/items/1...",
            '[console.log] Loading… /src/app.ts… 100%',
            '[console.log] mail anna@example.test // todo @anna',
            String.raw`[console.log] {"b":"{\"user\":\"Anna \\\"A\\\"\",\"path\":\"C:\\\\new\"}"}`,
            '[console.log] {"message":"Unexpected token","user":"anna"}',
            // A place in the code and a port are not a value, whatever the file or the host is called.
            '[console.log] (webpack:///src/session.ts:10:5) (/src/auth/token.js:3:1)',
            '[exception] Error: x\n    at f (https://session.example.test:8443/token-a1b2.js:10:5)',
            '[console.log] {"steps":["token","user","page"],"errors":["bad token","retry"]}',
            '[console.log] {0: token, 1: user, 2: page} {name: anna, value: 5}',
            // Words and joined words that only contain a short name: spinner, recvVideo, footprint.
            '[console.log] {spinner: on, opinion: 5, shipping: 300, pinned: 2, mapping: a, span: 3}',
            '[console.log] {recvVideo: 3, recvCount: 4, footprint: 12, hotplug: 1, discScale: 2}',
            '[console.log] {"pinLength":4,"otpSent":1,"cvvError":"empty","cardNotFound":1,"code":404}',
            '[console.log] {postalCode: 720000, countryCode: KG, statusCode: 500, orderNumber: 1024}',
            '[console.log] items: 100 200 300, expand=2&company=acme&japan=1, locale {"fa":"x"}',
            '[console.log] token refreshed, session checkout-delivery-address',
            '[console.log] {"items":{"a":[1,{"b":"x"}]},"user":{"name":"anna"}} a:b:c=1',
            // Harmless names in brackets, lists, selectors, an IPv6 host.
            '[console.log] user[name]=ann&filter[status]=new&items[0][id]=5&card[exp]=12&q[]=1',
            '[console.log] user%5Bname%5D=ann&items%5B0%5D%5Bid%5D=5 b=page%5Bsize%5D%3D20',
            '[console.log] {"user[name]":"ann","page[number]":2,"shipping[code]":7}',
            String.raw`[console.log] {"b":"sort[by]\u003dprice\u0026page[n]\u003d2"}`,
            '[console.log] input[type=password]: 2 found, input[name=pin]: 1, [1, token]: x',
            '[console.info] http://[::1]:5173 is ready, map[spinner] = on, [cart]: loaded',
            // Labels: another word before `code`, or no digits after it.
            '[console.log] status code: 500, error code: 42, order number: 1024, user id: 7',
            '[console.log] PIN code: incorrect, card number: required, session expired, code: 440',
            '[console.log] {number: 12, page: {number: 3}} number: 1024, phone number: +996700000000',
            String.raw`[console.log] {"b":"{\u0022page\u0022:\u0022cart\u0022}"} %7B%22page%22%3A1%7D`,
            '',
        ]) {
            assert.equal(redactSecrets(line), line);
        }
    });

    it('is stable: redacting twice changes nothing more', () => {
        for (const line of [
            ...LEAKY,
            ...[...ADDRESSES, ...NESTED, ...SHAPES, ...CODES, ...BRACKETS].map(([text]) => text),
        ]) {
            const once = redactSecrets(line);

            assert.equal(redactSecrets(once), once);
        }
    });
});

describe('redactMarkup: text and attributes of a page (read_dom)', () => {
    it('a long word is taken for a key by its digits and its case, and an ordinary one stays', () => {
        for (const key of [
            'abcdefghij1234klmnop',
            'ABCDEFGHIJ1234KLMNOP',
            'abcdefghijKlmnopqrs1',
            '0b0cb1d2-aaaa-4000-8000-00000000abcd',
        ]) {
            assert.equal(redactMarkup(`x ${key} y`), `x ${REDACTED} y`);
        }
        for (const word of [
            'abcdefghij123klmnopq',
            'ABCDEFGHIJ123KLMNOPQ',
            'abcdefghijKlmnopqrst',
            '12345678901234567890',
            // Shorter than a key.
            'abcdefghij1234klmno',
        ]) {
            assert.equal(redactMarkup(`x ${word} y`), `x ${word} y`);
        }
    });

    it('cuts all that redactSecrets cuts', () => {
        for (const line of [
            ...LEAKY,
            ...[...ADDRESSES, ...NESTED, ...SHAPES, ...CODES, ...BRACKETS].map(([text]) => text),
        ]) {
            assert.doesNotMatch(redactMarkup(line), /SYNTH|7797|U1lOVEg|eyJ/, line);
        }
    });

    it('also cuts queries of relative addresses and values that look like keys, without a name', () => {
        assert.equal(redactMarkup('open /in?ticket=SYNTH now'), `open /in?${REDACTED} now`);
        assert.equal(redactMarkup('/in#code=SYNTH'), `/in#${REDACTED}`);
        for (const key of [
            'sk_live_SYNTH51Hx9aB2cD3eF4g',
            '9f86d081884c7d659a2feaa0c55ad015',
            '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
            'U1lOVEg/YWJj+GVmZ2hpamtsbW5vcHFyc3R1dnd4eXo9MTIzNA==',
            '/9j/4AAQSkZJRgABAQEASABIAAD+2wBDAAMCAgICAgM=',
        ]) {
            assert.equal(redactMarkup(`key ${key}.`), `key ${REDACTED}.`);
        }
    });

    it('ordinary text, ids and paths stay as they are', () => {
        for (const text of [
            'Your order 1024 is ready, pay by 18:30?',
            'checkout-delivery-address-form',
            'internationalization',
            '/static/images/catalog/summer/shoes.png',
            '/static/images/2026/12/catalog/Summer/shoes.png',
            'width=device-width, initial-scale=1',
            '+996 700 000 000',
        ]) {
            assert.equal(redactMarkup(text), text);
        }
    });
});

describe('redactValue', () => {
    it('a name in any field that names things marks the value next to it', () => {
        for (const field of ['name', 'key', 'id', 'type']) {
            assert.deepEqual(redactValue({ [field]: 'sessionToken', value: 'SYNTH', label: 'a' }), {
                [field]: 'sessionToken',
                value: REDACTED,
                label: 'a',
            });
        }
    });

    it('goes a hundred levels deep; what is below is not shown, and the walk ends', () => {
        const wrap = (levels: number): unknown => {
            let value: unknown = 'SYNTH';

            for (let i = 0; i < levels; i += 1) value = [value];

            return value;
        };

        assert.deepEqual(redactValue(wrap(100)), wrap(100));
        assert.doesNotMatch(JSON.stringify(redactValue(wrap(101))), /SYNTH/);
        assert.match(JSON.stringify(redactValue(wrap(5000))), /nested deeper, not shown/);
    });

    it('a value under a secret name is cut at any depth, its shape stays', () => {
        assert.deepEqual(
            redactValue({
                user: 'Ann',
                token: 'SYNTH1',
                tokens: { access: 'SYNTH2', ttl: 60 },
                otp: 123456,
                list: [{ password: 'SYNTH3' }],
            }),
            {
                user: 'Ann',
                token: REDACTED,
                tokens: { access: REDACTED, ttl: REDACTED },
                otp: REDACTED,
                list: [{ password: REDACTED }],
            },
        );
    });

    it('PINs, one-time codes and card data are cut, what is said about them stays', () => {
        assert.deepEqual(
            redactValue({
                login: { userPin: 1234, otp_code: '123456', '2fa': '123456', user_pwd: 'SYNTH1' },
                card: { cardNumber: '7797 7977 9779 7797', cvv: '123', holder: 'Ann' },
                form: [{ name: 'cvc', value: '123' }],
                pinLength: 4,
                spinner: 'on',
            }),
            {
                login: {
                    userPin: REDACTED,
                    otp_code: REDACTED,
                    '2fa': REDACTED,
                    user_pwd: REDACTED,
                },
                card: { cardNumber: REDACTED, cvv: REDACTED, holder: 'Ann' },
                form: [{ name: 'cvc', value: REDACTED }],
                pinLength: 4,
                spinner: 'on',
            },
        );
    });

    it('names in brackets, names of two words and a card number under `number` are cut', () => {
        assert.deepEqual(
            redactValue({
                'user[auth]': 'SYNTH1',
                'user[name]': 'Ann',
                'card%5Bpin%5D': 1234,
                'Card number': '1234',
                'Order number': 1024,
                'Auth error': 'none',
                card: { number: 7797797797797977, exp: '12/30' },
                cards: [{ number: '7797 7977 9779 7797' }],
                page: { number: 3 },
                body: 'user[password]=SYNTH2&n=1',
            }),
            {
                'user[auth]': REDACTED,
                'user[name]': 'Ann',
                'card%5Bpin%5D': REDACTED,
                'Card number': REDACTED,
                'Order number': 1024,
                'Auth error': 'none',
                card: { number: REDACTED, exp: '12/30' },
                cards: [{ number: REDACTED }],
                page: { number: 3 },
                body: `user[password]=${REDACTED}&n=1`,
            },
        );
    });

    it('whether a secret is there stays visible: null, a boolean, an empty string', () => {
        const value = { token: null, hasToken: true, cookie: '' };

        assert.deepEqual(redactValue(value), value);
    });

    it('JSON inside a string is cut like JSON: a store saved in localStorage', () => {
        const store = JSON.stringify({ login: JSON.stringify({ token: 'SYNTH1' }), page: 2 });

        assert.deepEqual(redactValue({ 'persist:root': store }), {
            'persist:root': JSON.stringify({
                login: JSON.stringify({ token: REDACTED }),
                page: 2,
            }),
        });
        // The parser keeps the last of two equal names; the text had both.
        assert.equal(redactValue('{"token":"SYNTH2","token":null}'), '{"token":null}');
    });

    it('JSON after other text, cut short, or a string in a string is cut too', () => {
        for (const value of [
            `saved ${nested({ token: 'SYNTH1' }, 2)}`,
            nested({ user: 'Ann', token: 'SYNTH2'.repeat(9) }, 2).slice(0, 70),
            JSON.stringify(nested({ token: 'SYNTH3' }, 1)),
        ]) {
            assert.doesNotMatch(JSON.stringify(redactValue({ value })), /SYNTH/, value);
        }
    });

    it('a name and its value side by side: entries, cookies, form fields', () => {
        assert.deepEqual(
            redactValue([
                ['accessToken', 'SYNTH1'],
                ['theme', 'dark'],
            ]),
            [
                ['accessToken', REDACTED],
                ['theme', 'dark'],
            ],
        );
        assert.deepEqual(
            redactValue([
                { name: 'connect.sid', value: 'SYNTH2', path: '/' },
                { type: 'password', value: 'SYNTH3' },
                { name: 'theme', value: 'dark' },
            ]),
            [
                { name: 'connect.sid', value: REDACTED, path: '/' },
                { type: 'password', value: REDACTED },
                { name: 'theme', value: 'dark' },
            ],
        );
    });

    it('strings and names go through the rules of read_dom', () => {
        assert.deepEqual(
            redactValue({
                url: 'https://a.example.test/pay?session=SYNTH1',
                key: 'SYNTH2a1b2c3d4e5f6g7h8i9',
                '3f2504e0-4f89-41d3-9a0c-0305e82c3301': 1,
            }),
            { url: 'https://a.example.test/pay', key: REDACTED, [REDACTED]: 1 },
        );
    });

    it('nesting without an end does not overflow the stack', () => {
        const text = JSON.stringify(redactValue(`${'['.repeat(5000)}"SYNTH"${']'.repeat(5000)}`));

        assert.doesNotMatch(text, /SYNTH/);
        assert.match(text, /not shown/);
    });
});

describe('isSecretLabel', () => {
    it('finds a short secret name as a part of a name in markup, not inside a word', () => {
        for (const name of ['data-otp', 'app-auth', 'user_pwd', 'data-csrf', 'token']) {
            assert.equal(isSecretLabel(name), true, name);
        }
        for (const name of ['data-author', 'sidebar', 'data-inside', 'compass-rose', 'title']) {
            assert.equal(isSecretLabel(name), false, name);
        }
    });

    it('a PIN or a card number is one at the end of a name; a pin and a pan are also actions', () => {
        for (const name of [
            'data-pin',
            'card-pin-input',
            'pin-1',
            'cc-number',
            'cc-csc',
            'cvv-box',
            'otp-input-wrapper',
            'one-time-code',
        ]) {
            assert.equal(isSecretLabel(name), true, name);
        }
        for (const name of ['pin-button', 'pin-chat', 'pan-zoom', 'data-spin', 'spin-code']) {
            assert.equal(isSecretLabel(name), false, name);
        }
    });
});

describe('isSecretName', () => {
    it('knows names of tokens, passwords, keys, sessions and cookies in any spelling', () => {
        for (const name of [
            'token',
            'access_token',
            'accessToken',
            'X-Auth-Token',
            'client_secret',
            'password',
            'passwd',
            'pwd',
            'api_key',
            'x-api-key',
            'Authorization',
            'cookie',
            'connect.sid',
            'PHPSESSID',
            'sessionId',
            'jwt',
            'auth',
            'signature',
            'csrf',
        ]) {
            assert.equal(isSecretName(name), true, name);
        }
    });

    it('knows PINs, one-time codes, passphrases and card data in any spelling', () => {
        for (const name of [
            ...['pin', 'PIN', 'pinCode', 'pincode', 'pin_code', 'pin-code', 'PINCode', 'userPin'],
            ...['user_pin', 'userPIN', 'cardpin', 'newPin', 'pin_confirm', 'confirmPin', 'pin2'],
            ...[
                'cvv',
                'CVV2',
                'cvc',
                'cvcCode',
                'cardCvv',
                'card_cvc',
                'cardcvv',
                'csc',
                'cvv-value',
            ],
            ...['passcode', 'userPasscode', 'pass_code', 'passphrase', 'pass-phrase'],
            ...[
                'otp',
                'otpCode',
                'otp_code',
                'OTP',
                'smsOtp',
                'userOTP',
                'totp',
                'X-Otp',
                'otpcode',
            ],
            ...['one_time_code', 'oneTimeCode', 'one-time-code', 'smsCode', 'verification_code'],
            ...['2fa', '2fa_code', 'twoFaCode', 'mfa', 'mfaCode', 'mfa-code', 'confirmationCode'],
            ...['user_pwd', 'userPwd', 'userpwd', 'pwd_new', 'passwd', 'user-pwd', 'user.pin'],
            ...['cardNumber', 'card_number', 'card-number', 'cardnumber', 'cardNo', 'ccNumber'],
            ...['pan', 'cardPan', 'pan_number', 'securityCode'],
        ]) {
            assert.equal(isSecretName(name), true, name);
        }
    });

    it('a name that only contains a short secret name, or tells about one, is left alone', () => {
        for (const name of [
            ...[
                'spinner',
                'spin',
                'opinion',
                'shipping',
                'pinned',
                'mapping',
                'pinch',
                'shippingCode',
            ],
            ...[
                'isPinned',
                'pinLength',
                'pin_error',
                'pinToTop',
                'typing',
                'unpin',
                'pingInterval',
            ],
            ...['span', 'colSpan', 'expand', 'company', 'japan', 'panel', 'panX', 'lifespan'],
            ...[
                'recvVideo',
                'recvCount',
                'discScale',
                'footprint',
                'hotplug',
                'potpourri',
                'otpSent',
            ],
            ...[
                'code',
                'number',
                'statusCode',
                'countryCode',
                'postal_code',
                'orderNumber',
                'errorCode',
            ],
            ...[
                'card',
                'cardNotFound',
                'cardNode',
                'cardType',
                'cvvError',
                'interfaceCode',
                'fa',
                '',
            ],
        ]) {
            assert.equal(isSecretName(name), false, name);
        }
    });

    it('reads a name in brackets part by part and as a whole, brackets encoded or not', () => {
        for (const name of [
            ...['user[password]', 'a[b][pin]', 'login[auth]', '[sid]', 'tokens[0]', 'pin[]'],
            ...['card[number]', 'sms[code]', 'user%5Bauth%5D', 'a%255Bpin%255D', 'user["pin"]'],
        ]) {
            assert.equal(isSecretName(name), true, name);
        }
        for (const name of ['user[name]', 'items[0][id]', 'page[number]', 'a%5Bb%5D', '[]', '[']) {
            assert.equal(isSecretName(name), false, name);
        }
    });

    it('leaves ordinary names alone', () => {
        for (const name of ['user', 'author', 'inside', 'page', 'expires_in', 'status', 'key']) {
            assert.equal(isSecretName(name), false, name);
        }
    });
});

describe('withoutSecrets', () => {
    it('cuts the query, the fragment and credentials of a page address', () => {
        assert.equal(
            withoutSecrets('https://user:pw@stand.example.test/a?token=s3cret#id_token=x'),
            'https://stand.example.test/a',
        );
        assert.equal(withoutSecrets('/relative?token=s3cret'), '/relative');
    });
});

describe('diagnosticUrl: an address in the library log', () => {
    it('keeps the origin and the path of the web, and hides the rest', () => {
        const page = 'https://ann:SYNTH@h.example.test/a?t=SYNTH#SYNTH';

        assert.equal(diagnosticUrl(page, 'page'), 'https://h.example.test/a');
        assert.equal(diagnosticUrl('http://localhost:3000/', 'page'), 'http://localhost:3000/');
        assert.equal(
            diagnosticUrl('ws://127.0.0.1:9222/devtools/page/1?t=SYNTH', 'socket'),
            'ws://127.0.0.1:9222/devtools/page/1',
        );
        assert.equal(diagnosticUrl('wss://h.example.test/a', 'socket'), 'wss://h.example.test/a');
        for (const [url, kind] of [
            ['data:text/html,SYNTH', 'page'],
            ['javascript:SYNTH', 'page'],
            ['SYNTH', 'page'],
            ['ws://h.example.test/SYNTH', 'page'],
            ['https://h.example.test/SYNTH', 'socket'],
        ] as const) {
            assert.equal(diagnosticUrl(url, kind), '(URL hidden)');
        }
    });
});
