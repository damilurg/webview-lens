// `run_js` of `webview-lens mcp --allow-js`: the agent's code, wrapped so that the page answers with
// JSON whatever the code gives or throws. What the answer may carry is decided in redact.ts. That cut
// is against accidents, not a wall: code can spell a secret in a way no rule knows.

import vm from 'node:vm';

import { type Decoder, rec, str } from '../shared/decode.ts';
import { errorMessage } from '../shared/utils.ts';
import { isSecretLabel } from './redact.ts';

/** What the code gave: `value` (absent for `undefined`), or what it threw. */
export interface JsAnswer {
    value?: unknown;
    error?: string;
    /** More than the page is asked to send. */
    tooLarge?: true;
}

/** Characters the page sends at most; far more than an answer shows. */
const MAX_SENT = 1_000_000;
/** Values looked at before giving up: `window` has no end. */
const MAX_VALUES = 50_000;

/** Why the source does not parse, or `undefined`. It is compiled here, never run here. */
const parseProblem = (source: string): string | undefined => {
    try {
        new vm.Script(source);

        return undefined;
    } catch (error) {
        return errorMessage(error);
    }
};

/** The line breaks keep a comment on the last line of the code from hiding the bracket. */
const asExpression = (code: string): string => `(async () => (\n${code}\n))`;
const asStatements = (code: string): string => `(async () => {\n${code}\n})`;

/** The code as a function: an expression gives its value, statements give what they return. */
const asFunction = (code: string): string => {
    if (parseProblem(asExpression(code)) === undefined) return asExpression(code);

    const problem = parseProblem(asStatements(code));

    if (problem !== undefined) {
        throw new Error(
            `The code does not parse: ${problem}. Pass an expression, or statements that end with return.`,
        );
    }

    return asStatements(code);
};

const withoutTrailingSemicolons = (code: string): string => {
    let clean = code.trim();

    while (clean.endsWith(';')) clean = clean.slice(0, -1).trimEnd();

    return clean;
};

/**
 * The page side: one expression, a promise of JSON. The code runs once, as a script of the page
 * itself does (not through `eval`, which a Content-Security-Policy may forbid). An element is only
 * named: reading it would send what the user typed and the data a framework keeps on it.
 */
export const jsScript = (input: string): string => {
    const code = withoutTrailingSemicolons(input);

    if (!code) throw new Error('code is empty. Pass an expression, for example document.title.');

    return `(async (run) => {
    let seen = 0;
    let tooLarge = false;
    const refuse = () => { tooLarge = true; throw new Error('too large'); };
    const nameOf = (node) => {
        if (node.nodeType !== 1) return '[' + node.nodeName + ']';
        const classes = Array.from(node.classList || []).map((name) => '.' + name).join('');
        return '<' + node.localName + (node.id ? '#' + node.id : '') + classes + '>';
    };
    const plain = (value) => {
        if (typeof value === 'bigint') return value + 'n';
        if (typeof value === 'symbol') return String(value);
        if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
        if (typeof value === 'function') return '[function ' + (value.name || 'anonymous') + ']';
        if (typeof value !== 'object' || value === null) return value;
        if (typeof value.nodeType === 'number' && typeof value.nodeName === 'string') return nameOf(value);
        if (value instanceof Error) return String(value);
        // Map, Set, NodeList, Headers; not an iterator, which reading would use up.
        const isList = typeof value[Symbol.iterator] === 'function' && typeof value.next !== 'function';
        return isList && !Array.isArray(value) ? Array.from(value) : value;
    };
    const toJson = (result) => {
        const open = [];
        return JSON.stringify(result, function (key, value) {
            seen += 1;
            if (seen > ${MAX_VALUES}) refuse();
            while (open.length > 0 && open[open.length - 1].shown !== this) open.pop();
            if (open.some((entry) => entry.value === value)) return '[circular]';
            const shown = plain(value);
            if (typeof shown === 'object' && shown !== null) open.push({ value, shown });
            return shown;
        });
    };
    const messageOf = (error) => {
        try { return String(error); } catch { return 'unknown error'; }
    };
    try {
        const json = toJson(await run());
        if (json === undefined) return '{}';
        if (json.length > ${MAX_SENT}) refuse();
        return '{"value":' + json + '}';
    } catch (error) {
        return JSON.stringify(tooLarge ? { tooLarge } : { error: messageOf(error) });
    }
})(${asFunction(code)})`;
};

/** What `jsScript` answers, parsed; `undefined` for anything else. */
export const decodeJsAnswer: Decoder<JsAnswer> = (input) => {
    const answer = rec(input);
    const error = str(answer?.error);

    if (!answer) return undefined;
    if (answer.tooLarge === true) return { tooLarge: true };
    if (error !== undefined) return { error };

    return 'value' in answer ? { value: answer.value } : {};
};

const WORDS = /[\w-]+/g;

/**
 * The code asks for a secret by name (`localStorage.getItem('token')`, `document.cookie`): the value
 * comes back without the name, so nothing in the value tells what it is.
 */
export const namesSecret = (code: string): boolean =>
    (code.match(WORDS) ?? []).some((word) => word !== 'sessionStorage' && isSecretLabel(word));
