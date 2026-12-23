// Secrets out of text that leaves the process for a coding agent (`webview-lens mcp`): page logs,
// exceptions and failed requests carry tokens, cookies and sign-in links. Pure: a string in, a string
// out. It errs on the side of cutting too much; an agent needs where and what failed, not the value.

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

/** Absolute addresses; cut to `withoutSecrets` when they carry a query, fragment or credentials. */
const URLS = /\b[a-z][\w+.-]*:\/\/[^\s"'<>)]+/gi;

/** `Authorization` and `Cookie` / `Set-Cookie`: the value runs to the end of the line or quote. */
const HEADERS = /\b(authorization|cookie)(["']?\s*[:=]\s*["']?)[^"'\r\n,}]+/gi;

const BEARER = /\bbearer\s+[\w~+/.=-]+/gi;

const JWTS = /\beyJ[\w-]+\.[\w-]+\.[\w-]*/g;

/** Two or more `name=value` joined by `;`: a cookie string (`document.cookie`). */
const COOKIE_LISTS = /[\w.-]+=[^;\s]*(?:;\s*[\w.-]+=[^;\s]*)+/g;

/** `name: value`, `name=value`, `"name":"value"`; the value is cut when the name is a secret's. */
const PAIRS =
    /(["']?)([a-z_$][\w$.-]*)\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"'&;,)}\][][^\s"'&;,)}\]]*)/gi;

/** The text with tokens, cookies, credentials and address queries replaced by `[redacted]`. */
export const redactSecrets = (text: string): string =>
    text
        .replace(URLS, (url) =>
            ['?', '#', '@'].some((mark) => url.includes(mark)) ? withoutSecrets(url) : url,
        )
        .replace(
            HEADERS,
            (_match, name: string, separator: string) => `${name}${separator}${REDACTED}`,
        )
        .replace(BEARER, REDACTED)
        .replace(JWTS, REDACTED)
        .replace(COOKIE_LISTS, REDACTED)
        .replace(PAIRS, (match, quote: string, name: string, separator: string) =>
            isSecretName(name) ? `${quote}${name}${quote}${separator}${REDACTED}` : match,
        );
