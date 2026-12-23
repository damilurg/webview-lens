// `read_dom` of `webview-lens mcp`: the page's elements as an indented outline. The page side only
// lists nodes; what is a secret is decided here, before anything leaves the process. Form values and
// inline scripts never pass, whatever they hold; the rest goes through redact.ts.

import { bool, type Decoder, list, num, rec, str } from '../shared/decode.ts';
import { clip } from '../shared/utils.ts';
import { isSecretLabel, REDACTED, redactMarkup, redactSecrets, withoutSecrets } from './redact.ts';

/** A run of text, or an element; `depth` is its nesting below the element asked for. */
export type DomNode =
    | { depth: number; text: string }
    | {
          depth: number;
          tag: string;
          attributes: (readonly [name: string, value: string])[];
          /** Characters inside that were not read (a script, a style, an editor). */
          skipped?: number;
      };

export interface DomSnapshot {
    url: string;
    /** `false` for a WebView behind another screen of the app. */
    visible: boolean;
    /** Elements that match the selector; the first one is read. */
    matches: number;
    /** Nodes on the page; `nodes` stops at `MAX_NODES` or `MAX_SENT`. */
    total: number;
    nodes: DomNode[];
    /** The page's own message: a selector that is not valid. */
    error?: string;
}

const MAX_NODES = 5000;
/** Characters the page sends at most; far more than an answer shows. */
const MAX_SENT = 1_000_000;
/** A longer text or attribute is not read at all: cutting it here could leave half of a token. */
const MAX_VALUE = 20_000;

/**
 * The children say nothing about the page as seen, or hold code and data that cannot be cleaned.
 * An element with `contenteditable` is skipped too: its text is what the user typed.
 */
const SKIPPED_TAGS = [
    'script',
    'style',
    'noscript',
    'template',
    'textarea',
    'svg',
    'iframe',
    'noembed',
    'noframes',
];

/**
 * The page side: one expression that answers with JSON. It reads the live state of form fields (the
 * attributes keep the initial one) and joins neighbouring text nodes, which React leaves split
 * between a label and its value.
 */
export const domSnapshotScript = (selector?: string): string => `(() => {
    try {
        const selector = ${JSON.stringify(selector ?? null)};
        const SKIPPED = ${JSON.stringify(SKIPPED_TAGS)};
        const found = selector === null ? [document.documentElement] : Array.from(document.querySelectorAll(selector));
        const nodes = [];
        let total = 0;
        let sent = 0;
        const add = (node) => {
            total += 1;
            if (nodes.length >= ${MAX_NODES} || sent >= ${MAX_SENT}) return;
            sent += JSON.stringify(node).length;
            nodes.push(node);
        };
        const read = (value) => value.length > ${MAX_VALUE} ? '(' + value.length + ' characters, not read)' : value;
        const attributesOf = (el, tag) => {
            const isField = tag === 'input' || tag === 'textarea';
            const live = isField && typeof el.value === 'string' ? el.value : null;
            const out = [];
            for (const name of el.getAttributeNames()) {
                if (tag === 'input' && name === 'checked') continue;
                if (tag === 'option' && name === 'selected') continue;
                if (name === 'value' && live !== null) continue;
                out.push([name, read(el.getAttribute(name) || '')]);
            }
            if (live !== null) out.push(['value', read(live)]);
            if (tag === 'input' && el.checked) out.push(['checked', '']);
            if (tag === 'option' && el.selected) out.push(['selected', '']);
            return out;
        };
        const walkChildren = (parent, depth) => {
            let text = '';
            const flush = () => {
                const clean = text.replace(/\\s+/g, ' ').trim();
                text = '';
                if (clean) add({ depth, text: read(clean) });
            };
            for (const child of Array.from(parent.childNodes)) {
                if (child.nodeType === 3) text += child.data;
                if (child.nodeType === 1) { flush(); walk(child, depth); }
            }
            flush();
        };
        const walk = (el, depth) => {
            const tag = el.localName;
            const editable = el.getAttribute('contenteditable');
            const skip = SKIPPED.includes(tag) || (editable !== null && editable !== 'false');
            const skipped = skip && tag !== 'textarea' ? (el.textContent || '').length : 0;
            add({ depth, tag, attributes: attributesOf(el, tag), ...(skipped > 0 ? { skipped } : {}) });
            if (skip) return;
            if (el.shadowRoot) {
                add({ depth: depth + 1, tag: '#shadow-root', attributes: [] });
                walkChildren(el.shadowRoot, depth + 2);
            }
            walkChildren(el, depth + 1);
        };
        if (found[0]) walk(found[0], 0);
        return JSON.stringify({
            url: location.href, visible: document.visibilityState !== 'hidden', matches: found.length, total, nodes,
        });
    } catch (error) {
        return JSON.stringify({ error: String((error && error.message) || error) });
    }
})()`;

const attribute: Decoder<readonly [string, string]> = (input) => {
    const [name, value] = list(str)(input) ?? [];

    return name !== undefined && value !== undefined ? [name, value] : undefined;
};

const domNode: Decoder<DomNode> = (input) => {
    const node = rec(input);
    const depth = num(node?.depth);
    const text = str(node?.text);
    const tag = str(node?.tag);
    const attributes = list(attribute)(node?.attributes);
    const skipped = num(node?.skipped);

    if (depth === undefined) return undefined;
    if (text !== undefined) return { depth, text };
    if (tag === undefined || !attributes) return undefined;

    return { depth, tag, attributes, ...(skipped !== undefined ? { skipped } : {}) };
};

/** What `domSnapshotScript` answers, parsed; `undefined` for anything else. */
export const decodeDomSnapshot: Decoder<DomSnapshot> = (input) => {
    const answer = rec(input);
    const error = str(answer?.error);

    if (error !== undefined) {
        return { url: '', visible: true, matches: 0, total: 0, nodes: [], error };
    }

    const url = str(answer?.url);
    const visible = bool(answer?.visible);
    const matches = num(answer?.matches);
    const total = num(answer?.total);
    const nodes = list(domNode)(answer?.nodes);

    if (url === undefined || visible === undefined || !nodes) return undefined;
    if (matches === undefined || total === undefined) return undefined;

    return { url, visible, matches, total, nodes };
};

type DomElement = Extract<DomNode, { tag: string }>;

const URL_ATTRIBUTES = [
    'href',
    'xlink:href',
    'src',
    'srcset',
    'imagesrcset',
    'action',
    'formaction',
    'poster',
    'cite',
    'data',
    'background',
    'ping',
    'manifest',
];

/** Code or a whole document in an attribute. */
const CODE_ATTRIBUTES = ['srcdoc', 'nonce'];
const CODE_SCHEMES = ['javascript:', 'data:'];

/** `value` is a label or a position there; in every other element it is what the user entered. */
const LABEL_VALUE_TAGS = ['option', 'li', 'progress', 'meter'];
const LABEL_INPUT_TYPES = ['button', 'submit', 'reset'];

/** Attributes that name an element; a secret's name marks what the element holds. */
const NAMING_ATTRIBUTES = ['id', 'name', 'property', 'itemprop', 'http-equiv'];

/** `srcset` and `ping` hold several addresses with spaces between them. */
const redactAddresses = (value: string): string => {
    const start = value.trimStart().toLowerCase();
    const scheme = CODE_SCHEMES.find((prefix) => start.startsWith(prefix));

    if (scheme !== undefined) return `${scheme}${REDACTED}`;

    return redactMarkup(
        value
            .split(' ')
            // `#/route?code=…`: nothing is left once the query and the fragment are cut.
            .map((part) => (part === '' ? part : withoutSecrets(part) || REDACTED))
            .join(' '),
    );
};

const isLabelValue = ({ tag, attributes }: DomElement): boolean =>
    LABEL_VALUE_TAGS.includes(tag) ||
    (tag === 'input' &&
        attributes.some(
            ([name, value]) => name === 'type' && LABEL_INPUT_TYPES.includes(value.toLowerCase()),
        ));

const isNamedSecret = ({ attributes }: DomElement): boolean =>
    attributes.some(([name, value]) => NAMING_ATTRIBUTES.includes(name) && isSecretLabel(value));

const redactAttribute = (element: DomElement, name: string, value: string): string => {
    const isData = name.startsWith('data-');
    const isHidden =
        isSecretLabel(name) ||
        CODE_ATTRIBUTES.includes(name) ||
        name.startsWith('on') ||
        (name === 'value' && !isLabelValue(element)) ||
        (isData && name.endsWith('value')) ||
        ((isData || name === 'value' || name === 'content') && isNamedSecret(element));

    if (value === '') return value;
    if (isHidden) return REDACTED;
    // Generated class names look like keys, and the agent needs them to find the styles.
    if (name === 'class') return redactSecrets(value);
    if (URL_ATTRIBUTES.includes(name)) return redactAddresses(value);

    return redactMarkup(value);
};

const escapeHtml = (value: string): string =>
    value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');

const renderElement = (element: DomElement, maxValue: number): string => {
    const { tag, attributes, skipped } = element;

    if (tag === '#shadow-root') return tag;

    const rendered = attributes.map(([name, value]) => {
        if (value === '' && name !== 'value') return ` ${name}`;

        return ` ${name}="${escapeHtml(clip(redactAttribute(element, name, value), maxValue))}"`;
    });
    const rest = skipped !== undefined ? ` (${skipped} characters, not shown)` : '';

    return `<${tag}${rendered.join('')}>${rest}`;
};

/** The text before ends with `Password:` or `token =`: the value comes next, in its own element. */
const asksForSecret = (text: string): boolean => {
    const label = text.trimEnd();

    return (
        (label.endsWith(':') || label.endsWith('=')) &&
        isSecretLabel(label.slice(0, -1).trimEnd().split(' ').slice(-2).join('-'))
    );
};

export interface RenderDomOptions {
    /** Characters of the whole outline. */
    maxLength?: number;
    /** Characters of one text or attribute. */
    maxValue?: number;
}

/** The outline without secrets: one node per line, nesting as indentation, no closing tags. */
export const renderDom = (
    nodes: readonly DomNode[],
    { maxLength = 40_000, maxValue = 300 }: RenderDomOptions = {},
): { html: string; shown: number } => {
    const lines: string[] = [];
    /** By depth: whether the open element is named after a secret. */
    const secretAt: boolean[] = [];
    let length = 0;
    let previousText = '';

    const redactText = (depth: number, text: string): string => {
        // One word in an element named after a secret is its value; a sentence is a message about it.
        const isValue = secretAt[depth - 1] === true && !text.includes(' ');

        return isValue || asksForSecret(previousText) ? REDACTED : redactMarkup(text);
    };

    for (const node of nodes) {
        const line = `${'  '.repeat(node.depth)}${
            'text' in node
                ? escapeHtml(clip(redactText(node.depth, node.text), maxValue))
                : renderElement(node, maxValue)
        }`;

        if (length + line.length > maxLength) break;

        length += line.length + 1;
        lines.push(line);
        if ('text' in node) previousText = node.text;
        if ('tag' in node) secretAt[node.depth] = isNamedSecret(node);
    }

    return { html: lines.join('\n'), shown: lines.length };
};
