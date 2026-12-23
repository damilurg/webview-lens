// Secrets out of text that leaves the process for a coding agent (`webview-lens mcp`): page logs,
// exceptions, failed requests and the DOM carry tokens, cookies and sign-in links. Pure: a string in, a string
// out. It errs on the side of cutting too much; an agent needs where and what failed, not the value.

import { parseJson } from '../shared/decode.ts';

export const REDACTED = '[redacted]';

/** A page address without its query, fragment and credentials: sign-in links carry tokens there. */
export const withoutSecrets = (url: string): string => {
    if (!URL.canParse(url)) return url.split('#', 1).join('').split('?', 1).join('');

    const parsed = new URL(url);

    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';

    return parsed.href;
};

/** Parts of a field, header or cookie name that mark its value secret, case and separators ignored. */
const SECRET_PARTS = [
    'token',
    'secret',
    'passw',
    'apikey',
    'accesskey',
    'privatekey',
    'session',
    'sessid',
    'jwt',
    'authorization',
    'cookie',
    'credential',
    'signature',
    'csrf',
    'xsrf',
];

/** Short names that are secret only on their own (`auth`, `connect.sid`), not inside a word. */
const SECRET_NAMES = ['auth', 'sid', 'pwd', 'pass', 'otp'];

/** Whether a value under this name (a JSON field, a header, a cookie, a query key) is a secret. */
export const isSecretName = (name: string): boolean => {
    const key = name.toLowerCase().replaceAll('-', '').replaceAll('_', '');
    const last = key.split('.').pop() ?? key;

    return SECRET_NAMES.includes(last) || SECRET_PARTS.some((part) => key.includes(part));
};

/*
 * A page logs words of any length (base64url, a hex dump), so no rule may start over at each character
 * of one: that takes the square of its length. A rule that could start in the middle of a word checks,
 * once it has matched a start, that there is no earlier one: the rest of the word is the same for both,
 * so a later start finds nothing the first did not. The check is lazy and stops at the nearest start.
 */

/**
 * Absolute addresses, from the `://` on (the scheme is the group); cut to `withoutSecrets` when they
 * carry a query, fragment or credentials. Here and below, a `)` or `'` inside a value
 * (`?f=fn(1)&t=…`) does not end the address.
 */
const URLS = /:\/\/(?<=(\b[a-z][\w+.-]*):\/\/)(?:[^\s"'<>)]|[')](?=[\w&%=]))+/gi;

/** Credentials in an address without a scheme, or in one that does not parse: `//user:pw@host`. */
const CREDENTIALS = /\/\/[^\s"'<>/?#@]+@/g;

/** A query or fragment with a value, whatever stands before it: `/in?ticket=…`, `#access_token=…`. */
const QUERIES = /([?#])[^\s"'<>)=?#]+=(?:[^\s"'<>)]|[')](?=[\w&%=]))*/g;

/**
 * All that follows the path of an address: a query without a name (`/reset?…`), and the end of a long
 * one that a logged object shows without its middle (`https://a.test/ca…et=…`), `?` included.
 */
const PATH_TAILS = /([?#…])(?<=\/[^\s"'<>?#…]*.)(?![.,:;!?…[\]}])(?:[^\s"'<>)]|[')](?=[\w&%=]))+/g;

/** The same query percent-encoded, once or more, as part of another address: `%3Fticket%3D…`. */
const ENCODED_QUERIES = /(%(?:25)*(?:3f|23))[\w.~+-]+%(?:25)*3d(?:[^\s"'<>)]|[')](?=[\w&%=]))*/gi;

/** `Authorization` and `Cookie` / `Set-Cookie`: the value runs to the end of the line or quote. */
const HEADERS = /\b(authorization|cookie)(["']?\s*[:=]\s*["']?)[^"'\r\n,}]+/gi;

const BEARER = /\bbearer\s+[\w~+/.=-]+/gi;

const JWTS = /\beyJ(?<!\beyJ[\w-]*?eyJ)[\w-]+\.[\w-]+\.[\w-]*/g;

/** Two or more `name=value` joined by `;`: a cookie string (`document.cookie`). */
const COOKIE_LISTS = /(?<![\w.-])[\w.-]+=(?<![\w.-]=[^;\s]*?=)[^;\s]*(?:;\s*[\w.-]+=[^;\s]*)+/g;

/** `name: value`, `name=value`, `"name":"value"`; the value is cut when the name is a secret's. */
const PAIRS =
    /(["']?)([a-z_$](?<![a-z_$][\w$.-]*?.)[\w$.-]*)\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"'&;,)}\][][^\s"'&;,)}\]]*)/gi;

/** The text with tokens, cookies, credentials and address queries replaced by `[redacted]`. */
export const redactSecrets = (text: string): string =>
    text
        .replace(URLS, (rest, scheme: string) =>
            ['?', '#', '@'].some((mark) => rest.includes(mark))
                ? withoutSecrets(`${scheme}${rest}`).slice(scheme.length)
                : rest,
        )
        .replace(
            HEADERS,
            (_match, name: string, separator: string) => `${name}${separator}${REDACTED}`,
        )
        .replace(BEARER, REDACTED)
        .replace(JWTS, REDACTED)
        .replace(COOKIE_LISTS, REDACTED)
        // After the cookies: a `?` or `#` in a cookie's value would break their list up.
        .replace(CREDENTIALS, '//')
        .replace(QUERIES, `$1${REDACTED}`)
        .replace(PATH_TAILS, `$1${REDACTED}`)
        .replace(ENCODED_QUERIES, `$1${REDACTED}`)
        .replace(PAIRS, (match, quote: string, name: string, separator: string) =>
            isSecretName(name) ? `${quote}${name}${quote}${separator}${REDACTED}` : match,
        );

/**
 * `isSecretName` for names in markup, where a short secret name is often one part of a longer one:
 * `data-otp`, `app-auth`, `user_pwd`.
 */
export const isSecretLabel = (name: string): boolean =>
    isSecretName(name) ||
    name
        .split('-')
        .flatMap((part) => part.split('_'))
        .some(isSecretName);

/** Standard base64; not after a `/`, `.` or `:`, where it would be a part of an address. */
const BASE64 = /(?<![\w.:/+-])[\w+/]{32,}={0,2}/g;

/** A word long enough for a key, a session id or a UUID. */
const LONG_WORDS = /[\w-]{20,}/g;

/** Letters with digits, in mixed case or with several digits: made by a machine, not a word. */
const looksRandom = (word: string): boolean => {
    const digits = [...word].filter((char) => char >= '0' && char <= '9').length;
    const hasLower = word !== word.toUpperCase();
    const hasUpper = word !== word.toLowerCase();

    return digits > 0 && (hasLower || hasUpper) && ((hasLower && hasUpper) || digits >= 4);
};

const redactRandom = (word: string): string => (looksRandom(word) ? REDACTED : word);

/** A path from the root (`/static/2026/…`) is made of the same characters as base64. */
const redactBase64 = (word: string): string =>
    word.startsWith('/') && !word.includes('+') && !word.endsWith('=') ? word : redactRandom(word);

/**
 * `redactSecrets` for text and attributes of a page. A log line names what it prints; markup often
 * does not (`data-key="sk_live_…"`, a reset link), so values that look like keys are cut as well.
 */
export const redactMarkup = (text: string): string =>
    redactSecrets(text).replace(BASE64, redactBase64).replace(LONG_WORDS, redactRandom);

/** Deeper values are not shown: a JSON text can nest without an end, and the walk is recursive. */
const MAX_DEPTH = 100;

/** Fields that name what the `value` next to them is: a cookie, a form field, a storage entry. */
const NAMING_FIELDS = ['name', 'key', 'id', 'type'];

const isSecretWord = (value: unknown): boolean => typeof value === 'string' && isSecretLabel(value);

/**
 * `redactMarkup` for a value as JSON has it. The names in it are read as names, so a secret is found
 * at any depth, also in JSON kept inside a string, where the quotes of a name are escaped. Under a
 * secret's name every text and number is cut; whether something is there stays visible.
 */
export const redactValue = (value: unknown, isSecret = false, depth = 0): unknown => {
    const next = depth + 1;

    if (typeof value === 'number') return isSecret ? REDACTED : value;
    if (typeof value === 'string') {
        if (value === '') return value;
        if (isSecret) return REDACTED;

        const start = value.trimStart();
        const parsed =
            start.startsWith('{') || start.startsWith('[') ? parseJson(value) : undefined;

        return parsed === undefined
            ? redactMarkup(value)
            : JSON.stringify(redactValue(parsed, false, next));
    }
    if (typeof value !== 'object' || value === null) return value;
    if (depth >= MAX_DEPTH) return '(nested deeper, not shown)';
    if (Array.isArray(value)) {
        // `Object.entries(localStorage)`: a name, then its value.
        const isEntry = value.length === 2 && isSecretWord(value[0]);

        return value.map((item, index) =>
            isEntry && index === 0 ? item : redactValue(item, isSecret || isEntry, next),
        );
    }

    const fields = Object.entries(value);
    const isNamed = fields.some(
        ([name, item]) => NAMING_FIELDS.includes(name) && isSecretWord(item),
    );

    return Object.fromEntries(
        fields.map(([name, item]) => [
            redactMarkup(name),
            redactValue(
                item,
                isSecret || isSecretLabel(name) || (isNamed && name === 'value'),
                next,
            ),
        ]),
    );
};
