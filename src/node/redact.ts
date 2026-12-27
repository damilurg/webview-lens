// Secrets out of text that leaves the process for a coding agent (`webview-lens mcp`): page logs,
// exceptions, failed requests and the DOM carry tokens, cookies and sign-in links. Pure: a string in, a string
// out. It errs on the side of cutting too much; an agent needs where and what failed, not the value.

import { parseJson } from '../shared/decode.ts';

export const REDACTED = '[redacted]';

/** Only network addresses have an origin and path suitable for diagnostics. */
export const diagnosticUrl = (value: string, kind: 'page' | 'socket'): string => {
    const url = URL.parse(value);
    const protocols = kind === 'page' ? ['http:', 'https:'] : ['ws:', 'wss:'];

    if (!url || !protocols.includes(url.protocol)) return '(URL hidden)';

    return url.origin + url.pathname;
};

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
    'passcode',
    'passphrase',
    'pwd',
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
    // Codes and card data, by names that no other word is made of.
    'otpcode',
    'onetimecode',
    'smscode',
    'verificationcode',
    'confirmationcode',
    'securitycode',
    // `mfaCode`, `2fa_code`, `twoFaCode`.
    'facode',
    'cardnum',
    'ccnum',
];

/** Short names that are secret only on their own (`auth`, `connect.sid`), not inside a word. */
const SECRET_NAMES = ['auth', 'sid', 'pass', 'mfa', '2fa'];

/**
 * Short names that are secret as the last word of a longer one too: `cardPin`, `masked_pan`. Letters
 * alone do not tell: `spinner`, `spinCode`, `company`.
 */
const SECRET_WORDS = ['pin', 'pincode', 'pan', 'csc'];

/**
 * The same, also at the end of a word (`cardcvv`, `totp`), which no ordinary word has. Not in the
 * middle of a name: `recvVideo`, `recvCount`, `footprint`.
 */
const SECRET_ENDS = ['otp', 'cvv', 'cvc', 'cardpin', 'userpin', 'userpass', 'cardno'];

/** Words after a short secret name that still name its value; after others (`pinLength`) it is not one. */
const VALUE_WORDS = [
    'code',
    'value',
    'number',
    'input',
    'field',
    'digit',
    'digits',
    'hash',
    'new',
    'old',
    'repeat',
    'again',
    'confirm',
    'confirmation',
];

/** Between the words of a name: `card-pin`, `cardPin`, `PINCode`, `pin2`. */
const WORD_BREAKS = /[^A-Za-z]+|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;

/** A name's end is enough to tell, and a page logs words of any length. */
const MAX_NAME_END = 64;

/** Whether a name ends with a short secret name: `userPin`, `otp_code`, `cvv2`. */
const endsWithSecret = (name: string): boolean => {
    const words = name
        .slice(-MAX_NAME_END)
        .split(WORD_BREAKS)
        .map((word) => word.toLowerCase());
    const last = words.findLastIndex((word) => word !== '' && !VALUE_WORDS.includes(word));
    const end = words.slice(0, last + 1).join('');

    return (
        SECRET_WORDS.includes(words[last] ?? '') || SECRET_ENDS.some((part) => end.endsWith(part))
    );
};

/** Between the parts of a name in brackets: `user[password]`, `a["b"]`, percent-encoded `user%5Bpin%5D`. */
const BRACKETS = /(?:[[\]"'\\]|%(?:25)*5[bcd])+/i;

/**
 * Whether a name in brackets is secret: by one part, since all under a secret's name is one
 * (`tokens[access]`), or by all of them together (`card[number]`).
 */
const isSecretInBrackets = (name: string): boolean => {
    const parts = name.split(BRACKETS);
    const words = parts.filter((part) => part !== '');

    return parts.length > 1 && (words.some(isSecretName) || isSecretName(words.join('_')));
};

/** Whether a value under this name (a JSON field, a header, a cookie, a query key) is a secret. */
export const isSecretName = (name: string): boolean => {
    // The shortest secret name has three letters, and a page logs many shorter ones.
    if (name.length < 3) return false;
    if (isSecretInBrackets(name)) return true;

    const key = name.toLowerCase().replaceAll('-', '').replaceAll('_', '');
    const last = key.split('.').pop() ?? key;

    return (
        SECRET_NAMES.includes(last) ||
        SECRET_PARTS.some((part) => key.includes(part)) ||
        endsWithSecret(name)
    );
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

/**
 * Credentials in an address without a scheme, or in one that does not parse: `//user:pw@host`. In
 * JSON the slashes may be escaped (`\/\/`).
 */
const CREDENTIALS = /(\/\\*\/)[^\s"'<>/?#@]+@/g;

/** A query or fragment with a value, whatever stands before it: `/in?ticket=…`, `#access_token=…`. */
const QUERIES = /([?#])[^\s"'<>)=?#]+=(?:[^\s"'<>)]|[')](?=[\w&%=]))*/g;

/**
 * All that follows the path of an address: a query without a name (`/reset?…`), and the end of a long
 * one that a logged object shows without its middle (`https://a.test/ca…et=…`), `?` included.
 */
const PATH_TAILS = /([?#…])(?<=\/[^\s"'<>?#…]*.)(?![.,:;!?…[\]}])(?:[^\s"'<>)]|[')](?=[\w&%=]))+/g;

/** The same query percent-encoded, once or more, as part of another address: `%3Fticket%3D…`. */
const ENCODED_QUERIES = /(%(?:25)*(?:3f|23))[\w.~+-]+%(?:25)*3d(?:[^\s"'<>)]|[')](?=[\w&%=]))*/gi;

/*
 * JSON kept in a string has a backslash before each of its quotes, and JSON inside that has three:
 * `{"a":"{\"b\":\"{\\\"token\\\":…}\"}"}`. So a quote below is `\\*["']`, a value without quotes does not
 * take the backslashes of the quote after it, and a word may follow an escaped line break (`\n`). Some
 * serializers write such a quote as `\u0022`, with the same count of backslashes.
 */

/** `Authorization` and `Cookie` / `Set-Cookie` without quotes: the value runs to the end of the line. */
const HEADERS =
    /(?:\b|(?<=\\[nrt]))(authorization|cookie)((?:\\*["'])?\s*[:=](?!\s*\[redacted\])\s*)(?:[^"'\\\r\n,}]|\\+(?!["'\\]))+/gi;

const BEARER = /(?:\b|(?<=\\[nrt]))(?:bearer\s+)+(?:[\w~+/.=-]|\\+\/)+/gi;

const JWTS = /(?:\b|(?<=\\[nrt]))eyJ(?<!(?:\b|(?<=\\[nrt]))eyJ[\w-]*?eyJ)[\w-]+\.[\w-]+\.[\w-]*/g;

/** Two or more `name=value` joined by `;`: a cookie string (`document.cookie`). */
const COOKIE_LISTS = /(?<![\w.-])[\w.-]+=(?<![\w.-]=[^;\s]*?=)[^;\s]*(?:;\s*[\w.-]+=[^;\s]*)+/g;

/**
 * Up to the value of `name: value`, `name=value`, `"name":value`, `name => value`. A name in brackets
 * (`user[password]=…`) is found by its last bracket and read back from there (`nameInBrackets`).
 */
const NAMES =
    /(?:([a-z_$](?<![a-z_$][\w$.-]*?.)[\w$.-]*)|\]|%(?:25)*5d)(?:(\\*)(?:["']|(?<=\\)u002[27]))?\s*(?:[:=]>?|\\+u003[ad])\s*/gi;

/** Up to the value of a list of two, a name and its value: `["accessToken","…"]`. */
const ENTRIES = /\[\s*(\\*)(["']|(?<=\\)u002[27])([^\s"'\\]*)\1\2\s*,\s*/g;

/** The same in fields, `{"name":"sid","value":"…"}`, and in a list as a page prints it: `{0: sid, 1: …}`. */
const FIELDS =
    /(?:(?:\b|(?<=\\u0022))(?:name|key|id|type)|\{0)(?:\\*["']|\\+u0022)?\s*:\s*(?:\\*["']|\\+u0022)?([^\s"'\\,]{1,99})(?:\\*["']|\\+u0022)?\s*,\s*(?:\\*["']|\\+u0022)?(?:value|1)(?:(\\*)(?:["']|(?<=\\)u0022))?\s*:\s*/g;

/** Up to the value of a pair that is percent-encoded, once or more: `%22token%22%3A…`, `token%3D…`. */
const ENCODED_NAMES =
    /(?:([a-z_$](?<![a-z_$][\w$.-]*?.)[\w$.-]*)|\]|%(?:25)*5d)(?:(?:%(?:25)*5c){0,31}%(?:25)*2[27](?:%(?:25)*20|\+)*(?:%(?:25)*3[ad]|[:=])|%(?:25)*3[ad])/gi;

/** Up to the word after a name: `console.log('token', token)` prints `token …`. */
const SPACED_NAMES = /(?:([a-z_$](?<![a-z_$][\w$.-]*?.)[\w$.-]*)|\]|%(?:25)*5d)\s+/gi;

/** What opens a value that ends at its own closing mark. */
const OPENING = /(\\*)(["']|(?<=\\)u002[27]|[[{])/y;

/** A value without quotes. */
const BARE_VALUE =
    /(?:[^\s"'&;,)}\][\\]|\\+(?!["'\\]|u002[267]))(?:[^\s"'&;,)}\]\\]|\\+(?!["'\\]|u002[267]))*/y;

/** A card number or a code as people write it, in groups: `4111 1111 1111 1111`, `123 456`. */
const DIGIT_GROUPS = /\d{3,6}(?: \d{3,6}\b)+/y;

/** The rest of a percent-encoded word: where its value ends is encoded as well. */
const ENCODED_VALUE = /(?:[^\s"'<>)]|[')]{1,99}(?=[\w&%=]))+/y;

/** A word as long as a key. */
const KEY = /[\w+-]{16,}[\w.~+/=-]*/y;

/** What a name in brackets is made of, up to the end of a text. */
const BEFORE_BRACKET = /$(?<=([\w$.%[\]"'\\-]+))/;

/** How far back a name in brackets is read: a page can log `]=` over and over after a long word. */
const MAX_BRACKETS = 128;

/** Between two pairs, where `=`, `:` and `&` are encoded: `a\u0026b[c]\u003d…`, `a%26b%5Bc%5D%3D…`. */
const ENCODED_BREAKS = /\\+u00(?:26|3[ad])|%(?:25)*(?:26|3[ad])/i;

const OPENING_BRACKET = /\[|%(?:25)*5b/i;

/**
 * The name in brackets whose last bracket is at `index`, without that bracket: `user[password`. Empty
 * when the bracket closes something else, a list or a selector.
 */
const nameInBrackets = (text: string, index: number): string => {
    const before = text.slice(Math.max(0, index - MAX_BRACKETS), index);
    const name = BEFORE_BRACKET.exec(before)?.[1]?.split(ENCODED_BREAKS).pop() ?? '';

    return OPENING_BRACKET.test(name) ? name : '';
};

/** Second words of a label, `PIN code: 1234`, whose first word says what the value is. */
const LABEL_WORDS = ['code', 'number', 'key', 'id'];

/** The last word of a text, with the spaces after it. */
const LAST_WORD = /$(?<=(?<![\w-])([\w-]{2,32}) {1,3})/;

/** More than the longest `LAST_WORD`, so that a longer word is not taken for its end. */
const MAX_WORD = 40;

/** Whether a name is the second word of a secret's label: `PIN code`, `Card number`, `API key`. */
const isSecretLabelAt = (text: string, index: number, name: string): boolean => {
    if (!LABEL_WORDS.includes(name.toLowerCase())) return false;

    const word = LAST_WORD.exec(text.slice(Math.max(0, index - MAX_WORD), index))?.[1];

    if (word === undefined) return false;

    return isSecretAt(text, text.lastIndexOf(word, index - 1), `${word}_${name}`);
};

/** A payment card number: 13 to 19 digits, in groups or not. */
const CARD_NUMBER = /(?:\\*["']|\\+u002[27])?\d(?:[ -]?\d){12,18}(?!\d)/y;

/** `card: {number: 4111…}`: the name is neutral, the length of the value is not. */
const isCardNumber = (name: string, text: string, start: number): boolean =>
    name.toLowerCase() === 'number' && endOfMatch(text, start, CARD_NUMBER) !== undefined;

/**
 * `isSecretName` for a name found in a text: in `\npwd=…` and `%7Bpwd%3D…` it starts with a code's end,
 * and `2fa` is found without its digit.
 */
const isSecretAt = (text: string, index: number, name: string): boolean =>
    isSecretName(name) ||
    (text[index - 1] === '2' && isSecretName(`2${name}`)) ||
    (text[index - 1] === '\\' && isSecretName(name.slice(name.startsWith('u00') ? 5 : 1))) ||
    (text[index - 1] === '%' && isSecretName(name.slice(2))) ||
    (text[index - 2] === '%' && isSecretName(name.slice(1)));

/** Where the backslashes before `at` start. */
const startOfSlashes = (text: string, start: number, at: number): number => {
    let first = at;

    while (first > start && text[first - 1] === '\\') first -= 1;

    return first;
};

/**
 * Where a quoted value ends: after the quote that closes it, or before the one that closes a string
 * around it (the value was cut short). A quote inside the value has more backslashes than the one that
 * opened it. Without either the rest of the text is the value.
 */
const endOfQuoted = (text: string, start: number, slashes: number, quote: string): number => {
    const isCode = quote.startsWith('u');
    // What an escaped backslash of the value takes here: 2, in JSON inside a string 4, one deeper 8.
    const period = 2 ** (33 - Math.clz32(slashes));
    const quotes = isCode ? /"|(?<=\\)u002[27]/g : /["']/g;

    quotes.lastIndex = start;
    for (let match = quotes.exec(text); match !== null; match = quotes.exec(text)) {
        const [found] = match;
        const isOuter = found === '"' && isCode;

        if (found !== quote && !isOuter) continue;

        const first = startOfSlashes(text, start, match.index);
        const before = match.index - first;

        if (isOuter || before < slashes) return first;
        // The value itself may end with backslashes, each of them escaped.
        if ((before - slashes) % period === 0) return quotes.lastIndex;
    }

    return text.length;
};

/**
 * Where an object or a list ends that starts at `start`: after the bracket that closes it, or before a
 * quote with fewer backslashes than its name's has, which closes the string around it.
 */
const endOfGroup = (text: string, start: number, slashes: number): number => {
    const marks = /[[\]{}"']|(?<=\\)u002[27]/g;
    let depth = 0;

    marks.lastIndex = start;
    for (let match = marks.exec(text); match !== null; match = marks.exec(text)) {
        const [mark] = match;

        if (mark === '{' || mark === '[') {
            depth += 1;
            continue;
        }
        if (mark === '}' || mark === ']') {
            depth -= 1;
            if (depth === 0) return marks.lastIndex;
            continue;
        }

        const first = startOfSlashes(text, start, match.index);
        const before = match.index - first;

        if (before < slashes) return first;
        // Not a quote inside a word: an object printed without quotes has apostrophes (`note: don't`).
        if ('[{:,=>( \t\r\n'.includes(text[first - 1] ?? '')) {
            marks.lastIndex = endOfQuoted(text, marks.lastIndex, before, mark);
        }
    }

    return text.length;
};

/** Where a quoted value, an object or a list at `start` ends; `slashes` are those of its name's quote. */
const endOfOpened = (text: string, start: number, slashes: number): number | undefined => {
    OPENING.lastIndex = start;

    const [, before = '', mark = ''] = OPENING.exec(text) ?? [];

    if (mark === '') return undefined;
    if (mark === '{' || mark === '[') return endOfGroup(text, start, slashes);

    return endOfQuoted(text, OPENING.lastIndex, before.length, mark);
};

const endOfMatch = (text: string, start: number, value: RegExp): number | undefined => {
    value.lastIndex = start;

    return value.test(text) ? value.lastIndex : undefined;
};

const endOfBare = (text: string, start: number): number | undefined =>
    endOfMatch(text, start, DIGIT_GROUPS) ?? endOfMatch(text, start, BARE_VALUE);

/**
 * Cuts the values that follow the matches of `starts`. `endOf` says where the value ends; without an
 * end nothing is cut and the value is searched, since it may hold JSON, a form body or another pair.
 */
const cutAfter = (
    text: string,
    starts: RegExp,
    endOf: (match: RegExpExecArray, start: number) => number | undefined,
): string => {
    let clean = '';
    let from = 0;

    starts.lastIndex = 0;
    for (let match = starts.exec(text); match !== null; match = starts.exec(text)) {
        const start = starts.lastIndex;
        const end = endOf(match, start);

        if (end === undefined) continue;

        clean += text.slice(from, start) + REDACTED;
        from = end;
        starts.lastIndex = end;
    }

    return clean + text.slice(from);
};

/** Quoted values, objects and lists under a secret's name, also in JSON inside a string. */
const redactOpened = (text: string): string =>
    cutAfter(
        text,
        NAMES,
        ({ index, 1: name = nameInBrackets(text, index), 2: slashes = '' }, start) =>
            isSecretAt(text, index, name) ||
            isSecretLabelAt(text, index, name) ||
            isCardNumber(name, text, start)
                ? endOfOpened(text, start, slashes.length)
                : undefined,
    );

/**
 * Where a value ends that stands next to its name, not under it. A comma after it means a longer list,
 * of names for one: `["token","user","page"]`.
 */
const endOfListed = (text: string, start: number, slashes: number): number | undefined => {
    const end = endOfOpened(text, start, slashes) ?? endOfBare(text, start);

    return end !== undefined && text[end] === ',' ? undefined : end;
};

const redactEntries = (text: string): string =>
    cutAfter(text, ENTRIES, ({ 1: slashes = '', 3: name = '' }, start) =>
        isSecretName(name) ? endOfListed(text, start, slashes.length) : undefined,
    );

const redactFields = (text: string): string =>
    cutAfter(text, FIELDS, ({ 0: whole, 1: name = '', 2: slashes = '' }, start) => {
        if (!isSecretName(name)) return undefined;
        if (whole.startsWith('{0')) return endOfListed(text, start, slashes.length);

        return endOfOpened(text, start, slashes.length) ?? endOfBare(text, start);
    });

/** Files whose name stands before a line number: `session.ts:10:5`. */
const SOURCE_FILES = [
    '.js',
    '.mjs',
    '.cjs',
    '.jsx',
    '.ts',
    '.mts',
    '.tsx',
    '.vue',
    '.svelte',
    '.html',
];

/** A line in a file or a port of a host (`//session.example.test:8443`), not a value under a name. */
const isPlace = (text: string, index: number, name: string, start: number): boolean =>
    text[start - 1] === ':' &&
    '0123456789'.includes(text[start] ?? ' ') &&
    (text.startsWith('//', index - 2) || SOURCE_FILES.some((end) => name.endsWith(end)));

/** Values without quotes under a secret's name. */
const redactBare = (text: string): string =>
    cutAfter(text, NAMES, ({ index, 1: name = nameInBrackets(text, index) }, start) => {
        if (isSecretAt(text, index, name) || isCardNumber(name, text, start)) {
            return isPlace(text, index, name, start) ? undefined : endOfBare(text, start);
        }
        if (!isSecretLabelAt(text, index, name)) return undefined;

        const end = endOfBare(text, start);

        // A label often stands before a message: `PIN code: incorrect`.
        return end !== undefined && /\d/.test(text.slice(start, end)) ? end : undefined;
    });

const redactEncoded = (text: string): string =>
    cutAfter(text, ENCODED_NAMES, ({ index, 1: name = nameInBrackets(text, index) }, start) =>
        isSecretAt(text, index, name) ? endOfMatch(text, start, ENCODED_VALUE) : undefined,
    );

/** Letters with digits, in mixed case or with several digits: made by a machine, not a word. */
const looksRandom = (word: string): boolean => {
    const digits = [...word].filter((char) => char >= '0' && char <= '9').length;
    const hasLower = word !== word.toUpperCase();
    const hasUpper = word !== word.toLowerCase();

    return digits > 0 && (hasLower || hasUpper) && ((hasLower && hasUpper) || digits >= 4);
};

/** A word that looks like a key after a secret's name and a space; an ordinary word stays. */
const redactSpaced = (text: string): string =>
    cutAfter(text, SPACED_NAMES, ({ index, 1: name = nameInBrackets(text, index) }, start) => {
        const end = isSecretAt(text, index, name) ? endOfMatch(text, start, KEY) : undefined;

        return end !== undefined && looksRandom(text.slice(start, end)) ? end : undefined;
    });

/** The text with tokens, cookies, credentials and address queries replaced by `[redacted]`. */
export const redactSecrets = (text: string): string => {
    // Values with an end of their own first: the rules after them stop at a quote, also at one inside.
    const clean = redactFields(redactEntries(redactOpened(text)))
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
        .replace(CREDENTIALS, '$1')
        .replace(QUERIES, `$1${REDACTED}`)
        .replace(PATH_TAILS, `$1${REDACTED}`)
        .replace(ENCODED_QUERIES, `$1${REDACTED}`);

    return redactSpaced(redactBare(redactEncoded(clean)));
};

/** In markup these are actions too (`pin-chat`, `pan-zoom`): secret only where `isSecretName` says so. */
const ACTIONS = ['pin', 'pan'];

/**
 * `isSecretName` for names in markup, where a short secret name is often one part of a longer one:
 * `data-otp`, `app-auth`, `user_pwd`.
 */
export const isSecretLabel = (name: string): boolean =>
    isSecretName(name) ||
    name
        .split('-')
        .flatMap((part) => part.split('_'))
        .some((part) => !ACTIONS.includes(part.toLowerCase()) && isSecretName(part));

const LETTERS = /\p{L}/u;

/**
 * Whether a text next to a secret's name can be its value: one word, or digits in groups. Words with
 * spaces are a message about it (`Wrong password, try again`).
 */
export const isOneValue = (text: string): boolean => !text.includes(' ') || !LETTERS.test(text);

/** Standard base64; not after a `/`, `.` or `:`, where it would be a part of an address. */
const BASE64 = /(?<![\w.:/+-])[\w+/]{32,}={0,2}/g;

/** A word long enough for a key, a session id or a UUID. */
const LONG_WORDS = /[\w-]{20,}/g;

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

const isPlain = (value: unknown): value is string | number =>
    typeof value === 'string' || typeof value === 'number';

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
                isSecret ||
                    // `Card number` is a name of two words here.
                    isSecretName(name.replaceAll(' ', '_')) ||
                    isSecretLabel(name) ||
                    (isPlain(item) && isCardNumber(name, `${item}`, 0)) ||
                    (isNamed && name === 'value'),
                next,
            ),
        ]),
    );
};
