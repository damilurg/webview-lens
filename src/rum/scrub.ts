// What must not be stored, out of text a page reports: errors, stacks and context tags carry
// addresses with a query, tokens, e-mails, phone and card numbers, and data a native bridge returned.
//
// It runs in the page before sending and again on the server, so it is small and keeps to what
// Chrome 80 and iOS 13.4 can parse: no lookbehind, no `replaceAll` (a test checks it). The server
// adds the rules of `redactSecrets` (../node/redact.ts), which need newer engines. A name or an
// address of a person in plain words cannot be recognised.

export const SCRUBBED = '[redacted]';

/** A page can report a text of any length; the rest of a longer one is dropped. */
const MAX_TEXT = 8000;

/** Where an object or a list starts: JSON, JSON in a string, or as a page prints it (`{name: …`). */
const DATA = /\{\s*(?:\\*["'{[]|[\w$]+\s*:)|\[\s*(?:\\*["'{[]|(?:-?\d[\d.]*|true|false|null)\s*,)/g;

/** What a browser quotes of the text that was not JSON: from the first quote to the last. */
const QUOTED = /"[\s\S]*"/;

/** The query between a script and its line and column, which stay: `app.js?v=…:10:5`. */
const FRAME_QUERIES =
    /(\.(?:[cm]?[jt]sx?|vue|svelte))\?[^\s"'<>()?]*?(:\d{1,7}:\d{1,7})(?=[)\s]|$)/gi;

/** A query or fragment after a path. A `)` or `'` inside a value (`?f=fn(1)&t=…`) does not end it. */
const QUERIES = /([\w/.~%\]-])[?#](?=[^\s.?#"'<>)])(?:[^\s"'<>)]|[')](?=[\w&%=]))*/g;

/** A query or fragment on its own, with a value: `?code=…`, `#access_token=…`. */
const BARE_QUERIES = /[?#][\w.~%[\]-]+=(?:[^\s"'<>)]|[')](?=[\w&%=]))*/g;

/** The same percent-encoded, once or more, inside another address. */
const ENCODED_QUERIES = /%(?:25)*(?:3f|23)(?:[^\s"'<>)]|[')](?=[\w&%=]))*/gi;

/** `//user:password@host`. */
const CREDENTIALS = /(\/\/)[^\s"'<>/]+@/g;

/** Headers whose value runs to the end of the line. */
const HEADERS = /(authorization|cookies?)["'\\]{0,4}\s{0,3}[:=][^\n]*/gi;

const BEARER = /\bbearer\s+[^\s"',;)]+/gi;

/** A JWT, also one that was cut short. */
const JWTS = /(^|[^\w-])eyJ[\w-]{4,}[\w.-]*/g;

/** A value under a secret's name: `accessToken=…`, `password: "…"`. */
const NAMED =
    /((?:token|secret|passw|passcode|passphrase|pwd|session|sessid|jwt|credential|signature|csrf|xsrf|(?:api|access|private)[_-]?key)[\w-]{0,40}["'\\\]]{0,4}\s{0,3}[:=]>?\s{0,3})(?!\[redacted\])(?:"[^"\n]*"?|'[^'\n]*'?|[^\s"'&;,)}\]]+)/gi;

/** The same for short names, which are secret only as a word of their own: not `spinner`. */
const SHORT_NAMED =
    /((?:^|[^a-z])(?:pin|otp|cvv2?|cvc2?|csc|pan|sid|pass|auth|mfa|2fa)(?:[_ -]?code)?["'\\\]]{0,4}\s{0,3}[:=]>?\s{0,3})(?!\[redacted\])(?:"[^"\n]*"?|'[^'\n]*'?|[^\s"'&;,)}\]]+)/gi;

/** `@` may be percent-encoded. A package with its version (`react@19.2.0`) is not an e-mail. */
const EMAILS = /[\p{L}\p{N}._%+-]{1,64}(?:@|%(?:25)*40)[\p{L}\p{N}.-]{1,253}\.\p{L}{2,24}/gu;

const UUIDS = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;

/** Nine digits or more, in groups or not: a phone, a card, an account, a national id. */
const LONG_NUMBERS = /\+?\d(?:[ ()-]{0,2}\d){8,}/g;

/** Numbers in a path, the ids of a page's address: `/orders/900123`. Not the version in `Chrome/126`. */
const PATH_NUMBERS = /(\/[\w.~%:[\]-]+)(?:\/\d+)+(?=[/\s"'),;:]|\.(?!\w)|$)/g;

const endOfLine = (text: string, start: number): number => {
    const end = text.indexOf('\n', start);

    return end < 0 ? text.length : end;
};

/** After the bracket that closes the one at `start`; without one the rest of the text is the value. */
const endOfData = (text: string, start: number): number => {
    let depth = 0;
    let isQuoted = false;

    for (let index = start; index < text.length; index += 1) {
        const char = text.charAt(index);

        if (char === '\\') {
            index += 1;
            continue;
        }
        if (char === '"') isQuoted = !isQuoted;
        if (isQuoted) continue;
        if (char === '{' || char === '[') depth += 1;
        if (char !== '}' && char !== ']') continue;
        depth -= 1;
        if (depth === 0) return index + 1;
    }

    return text.length;
};

/** Objects and lists: a bridge's answer, a response body, a store. What was in them is not told. */
const cutData = (text: string): string => {
    let clean = '';
    let from = 0;

    DATA.lastIndex = 0;
    for (let match = DATA.exec(text); match !== null; match = DATA.exec(text)) {
        const end = endOfData(text, match.index);

        clean += text.slice(from, match.index) + SCRUBBED;
        // Only in plain JSON a bracket inside a value is surely quoted; otherwise the line goes too.
        from = match[0].endsWith('"') && !match[0].includes('\\') ? end : endOfLine(text, end);
        DATA.lastIndex = from;
    }

    return clean + text.slice(from);
};

/** `Unexpected token 'A', "Anna, 500"... is not valid JSON`: the browser quotes the text itself. */
const cutParserQuote = (text: string): string =>
    text.includes('is not valid JSON') || text.includes('JSON Parse error')
        ? text.replace(QUOTED, SCRUBBED)
        : text;

/** At most `MAX_TEXT` characters, without the word that would be cut in two. */
const clipWords = (text: string): string => {
    if (text.length <= MAX_TEXT) return text;

    const clipped = text.slice(0, MAX_TEXT);
    const end = Math.max(clipped.lastIndexOf(' '), clipped.lastIndexOf('\n'), 0);

    return `${clipped.slice(0, end)}…`;
};

/**
 * The text without data, queries, credentials, tokens, e-mails and long numbers. Error names, words of
 * the message, scripts, lines and columns stay.
 */
export const scrubText = (text: string): string =>
    cutData(cutParserQuote(clipWords(text)))
        .replace(FRAME_QUERIES, '$1$2')
        .replace(QUERIES, '$1')
        .replace(BARE_QUERIES, '')
        .replace(ENCODED_QUERIES, '')
        .replace(CREDENTIALS, '$1')
        .replace(HEADERS, `$1: ${SCRUBBED}`)
        .replace(BEARER, SCRUBBED)
        .replace(JWTS, `$1${SCRUBBED}`)
        .replace(NAMED, `$1${SCRUBBED}`)
        .replace(SHORT_NAMED, `$1${SCRUBBED}`)
        .replace(EMAILS, SCRUBBED)
        .replace(UUIDS, SCRUBBED)
        .replace(PATH_NUMBERS, '$1/:id')
        .replace(LONG_NUMBERS, SCRUBBED);
