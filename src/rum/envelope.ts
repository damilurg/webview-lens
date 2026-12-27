// The versioned envelope of a RUM event: where it comes from, and what may be in it at all. Built in
// the page, checked again on the server. Pure, no DOM and no Node APIs.
//
// It is opt-in: a reporter without `envelope` sends what it always sent, and the server takes a body
// without `schema` too. It cleans both, unless `scrubLegacy: false` says otherwise.

import {
    CONTEXT_KEY_PATTERN,
    MAX_CONTEXT_KEYS,
    MAX_CONTEXT_VALUE_LENGTH,
} from '../shared/thresholds.ts';
import { oneOf } from '../shared/decode.ts';
import type { ContextInput, WebViewEnv } from './context.ts';
import { scrubText } from './scrub.ts';

/**
 * Marks a body with an envelope. The number changes only when an older server would misread the
 * body; it has a prefix because an error report may already have a `schema` or a `version` of its own.
 */
export const RUM_SCHEMA = 'webview-lens/1';

const SCHEMA_PREFIX = 'webview-lens/';

/**
 * Where an event was measured. The numbers of one are never mixed with those of another: real users
 * (`production`), a stand (`preview`), a developer's computer, a lab run, a scripted visit.
 */
export type RumEnvironment = 'production' | 'preview' | 'development' | 'lab' | 'synthetic';

const ENVIRONMENTS: readonly RumEnvironment[] = [
    'production',
    'preview',
    'development',
    'lab',
    'synthetic',
];

/** Whether the numbers are those of the platform itself or of something that stands in for it. */
export type RumFidelity = 'native' | 'simulated';

const FIDELITIES: readonly RumFidelity[] = ['native', 'simulated'];

const RUNTIMES: readonly WebViewEnv[] = ['android-webview', 'ios-wkwebview', 'browser'];

/** The fields an envelope adds to a vital, a timing or an error. */
export interface RumEnvelope {
    schema: typeof RUM_SCHEMA;
    /** Random for each event, 32 hex digits. It says nothing about the user or the page load. */
    eventId: string;
    environment: RumEnvironment;
    runtime: WebViewEnv;
    release?: string;
    fidelity?: RumFidelity;
}

export interface EnvelopeOptions {
    /** Required, so that a stand is not taken for production. An unknown value sends nothing. */
    environment: RumEnvironment;
    /** Version of the web app: letters, digits and `._+-`, up to 64; other characters become `_`. */
    release?: string;
    /** Default: `detectWebViewEnv()`. */
    runtime?: WebViewEnv;
    /** Set `simulated` for an emulated phone. A page cannot tell, so nothing is sent by default. */
    fidelity?: RumFidelity;
    /** Environments that send. Default: `production`, `lab` and `synthetic`. */
    collect?: readonly RumEnvironment[];
}

/** Data of a developer or a stand is not collected unless asked for. */
export const COLLECTED: readonly RumEnvironment[] = ['production', 'lab', 'synthetic'];

const RELEASE_PATTERN = /^[\w.+-]{1,64}$/;

const RANDOM_ID_PATTERN = /^[0-9a-f]{32}$/;

const MAX_RELEASE_LENGTH = 64;

const environmentOf = oneOf(ENVIRONMENTS);
const runtimeOf = oneOf(RUNTIMES);
const fidelityOf = oneOf(FIDELITIES);

/** 32 random hex digits. `crypto.randomUUID` needs iOS 15.4 and HTTPS; random bytes are everywhere. */
export const createRandomId = (): string => {
    const bytes = new Uint8Array(16);

    // Node 18 has no global `crypto`; there the page is only rendered and nothing is sent.
    if (typeof crypto !== 'undefined') crypto.getRandomValues(bytes);

    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

/** Whether it looks like an id of `createRandomId`. */
export const isRandomId = (value: unknown): value is string =>
    typeof value === 'string' && RANDOM_ID_PATTERN.test(value);

/** The envelope of a new event. */
export const createEnvelope = (
    { environment, release, fidelity }: EnvelopeOptions,
    runtime: WebViewEnv,
): RumEnvelope => {
    const version = String(release ?? '')
        .replace(/[^\w.+-]/g, '_')
        .slice(0, MAX_RELEASE_LENGTH);

    return {
        schema: RUM_SCHEMA,
        eventId: createRandomId(),
        environment,
        runtime,
        ...(version ? { release: version } : {}),
        ...(fidelity ? { fidelity } : {}),
    };
};

/** The envelope of a body: undefined when it has none, null when it is broken or of another version. */
export const parseEnvelope = (input: Record<string, unknown>): RumEnvelope | undefined | null => {
    const { schema, eventId, environment, runtime, release, fidelity } = input;

    if (typeof schema !== 'string' || !schema.startsWith(SCHEMA_PREFIX)) return undefined;
    if (schema !== RUM_SCHEMA) return null;

    const place = environmentOf(environment);
    const container = runtimeOf(runtime);
    const kind = fidelityOf(fidelity);

    if (!isRandomId(eventId)) return null;
    if (place === undefined || container === undefined) return null;
    if (fidelity !== undefined && kind === undefined) return null;
    if (release !== undefined && (typeof release !== 'string' || !RELEASE_PATTERN.test(release))) {
        return null;
    }

    return {
        schema: RUM_SCHEMA,
        eventId,
        environment: place,
        runtime: container,
        ...(release !== undefined ? { release } : {}),
        ...(kind !== undefined ? { fidelity: kind } : {}),
    };
};

/** A part of a template: `:id`, `[id]`, `[...slug]`, `[[...slug]]`. */
const TEMPLATE_PART = /^(?::[\w-]{1,40}|\[{1,2}(?:\.{3})?[\w-]{1,40}\]{1,2})$/;

/** A part without encoded or foreign characters, where a name or an e-mail would be. */
const PLAIN_PART = /^[\w.~-]*$/;

const hasDigit = (part: string): boolean => /\d/.test(part);

/** Whether a part of a path is a value and not a page's name: a number, a key, an e-mail. */
const isValuePart = (part: string): boolean => {
    if (/^\d+$|\d{5}/.test(part)) return true;
    if (TEMPLATE_PART.test(part)) return false;
    if (!PLAIN_PART.test(part) || part.length >= 40) return true;

    const isMixedCase = part !== part.toLowerCase() && part !== part.toUpperCase();

    return hasDigit(part) && (part.length >= 20 || (part.length >= 8 && isMixedCase));
};

/**
 * The path as a route template: parts that look like values become `:id`. A given template stays as it
 * is. A user's name in a path (`/u/anna`) looks like any word: only the app's own template helps.
 */
export const toRouteTemplate = (path: string): string =>
    (path.split(/[?#]/)[0] ?? '')
        .split('/')
        .map((part) => (isValuePart(part) ? ':id' : part))
        .join('/');

/** Names of tags that say who the user is or carry a secret; compared without `_`, `.` and `-`. */
const PRIVATE_TAGS =
    /^(?:id|ip|iin|inn|ssn|dob|pin|otp|pan|sid|auth|name|login|user|customer|client|account|member)$|(?:user|customer|client|account|member|person|profile|visitor|device|session|advertising)(?:id|uid|uuid|name|login)$|(?:first|last|full|middle|sur)name|patronymic|mail|phone|msisdn|passport|birth|address|cardnum|token|secret|passw|pwd|cookie|authorization|credential|signature|csrf|xsrf|apikey|jwt/;

/** `context` for an event with an envelope: no tag that names the user, and values without secrets. */
export const cleanContext = (
    input: ContextInput | undefined,
    scrub: (text: string) => string = scrubText,
): Record<string, string> | undefined => {
    const tags = Object.entries(input ?? {})
        .filter(
            ([key, value]) =>
                value !== undefined &&
                value !== null &&
                CONTEXT_KEY_PATTERN.test(key) &&
                !PRIVATE_TAGS.test(key.toLowerCase().replace(/[_.-]/g, '')),
        )
        .slice(0, MAX_CONTEXT_KEYS)
        .map(([key, value]) => [key, scrub(String(value)).slice(0, MAX_CONTEXT_VALUE_LENGTH)]);

    return tags.length > 0 ? Object.fromEntries(tags) : undefined;
};

const NAVIGATION_TYPES = [
    'navigate',
    'reload',
    'back-forward',
    'back-forward-cache',
    'prerender',
    'restore',
] as const;

/** One of the navigation types `web-vitals` knows, or undefined. */
export const navigationTypeOf = oneOf(NAVIGATION_TYPES);

/** Longer texts of an error; a message, a script's address and a source are cut sooner. */
const MAX_STACK_LENGTH = 4000;

const TEXT_FIELDS = [
    ['source', 100],
    ['message', 1000],
    ['stack', MAX_STACK_LENGTH],
    ['file', 300],
] as const;

const NUMBER_FIELDS = ['line', 'column'] as const;

/**
 * An error report with only the fields the schema knows (`source`, `message`, `stack`, `file`, `line`,
 * `column`), scrubbed. Anything else, a bridge's answer for one, is dropped: tags go to `context`.
 */
export const cleanErrorFields = (
    report: Record<string, unknown>,
    scrub: (text: string) => string = scrubText,
): Record<string, string | number> => {
    const out: Record<string, string | number> = {};

    for (const [name, maxLength] of TEXT_FIELDS) {
        const value = report[name];

        if (typeof value === 'string') out[name] = scrub(value).slice(0, maxLength);
    }
    for (const name of NUMBER_FIELDS) {
        const value = report[name];

        if (typeof value === 'number' && Number.isFinite(value)) out[name] = value;
    }

    return out;
};
