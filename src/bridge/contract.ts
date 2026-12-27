// The contract of a bridge: what the page may ask of the app, and what the app answers. It is data, a JSON
// file that both teams read: nothing in it is ever run as code. What it cannot describe or describes
// wrongly is said with its place, all of it at once.

import { list, oneOf, rec, str } from '../shared/decode.ts';
import {
    decodeSchema,
    type Definitions,
    optional,
    refuseUnknownKeys,
    type Report,
    resolveSchema,
    valueProblems,
    type ValueSchema,
} from './value.ts';

/** The form of the file. Another one is another way to read it, never a guess. */
export const BRIDGE_SCHEMA = 'webview-lens/bridge-1';

export const BRIDGE_PLATFORMS = ['android', 'ios'] as const;

export type BridgePlatform = (typeof BRIDGE_PLATFORMS)[number];

const CALL_MODES = ['sync', 'async', 'callback'] as const;

/**
 * How the answer comes. `sync`: the call returns it; `async`: the call returns a promise (only
 * `WKScriptMessageHandlerWithReply` on iOS does); `callback`: the app calls the page back later.
 */
export type CallMode = (typeof CALL_MODES)[number];

export const ANSWERS = ['success', 'error', 'cancel'] as const;

export type AnswerName = (typeof ANSWERS)[number];

interface CallbackForm {
    /** `json`: the page gets a text to parse. Default: `value`. */
    readonly as?: 'value' | 'json';
}

/** Where the app hands an answer or an event over: exactly one of the three. */
export type BridgeCallback = CallbackForm &
    (
        | { readonly function: string; readonly argument?: never; readonly event?: never }
        | { readonly argument: string; readonly function?: never; readonly event?: never }
        | { readonly event: string; readonly function?: never; readonly argument?: never }
    );

export interface BridgeArgument {
    readonly name: string;
    readonly description?: string;
    /** The call may leave it out. Only at the end. */
    readonly optional?: boolean;
    readonly schema: ValueSchema;
}

/** Examples of what the app answers. A value as `result` says, or a call that fails. */
export type BridgeAnswer = unknown;

export type BridgeAnswers = Readonly<Partial<Record<AnswerName, BridgeAnswer>>>;

/** Where a method differs on one platform. */
export interface BridgeMethodSide {
    /** The name in the app, when it is another one. */
    readonly name?: string;
    readonly mode?: CallMode;
    readonly callback?: BridgeCallback;
    readonly answers?: BridgeAnswers;
}

export interface BridgeMethod extends BridgeMethodSide {
    readonly description?: string;
    /** The version of the contract that added it. Default: it has always been there. */
    readonly since?: string;
    readonly mode: CallMode;
    readonly arguments?: readonly BridgeArgument[];
    /** What the call or the callback gives. Without it there is no answer to read. */
    readonly result?: ValueSchema;
    /** The argument that comes back in the field of the same name of each answer. */
    readonly id?: string;
    /** `false`: the app has no such method there. */
    readonly android?: false | BridgeMethodSide;
    readonly ios?: false | BridgeMethodSide;
}

/** What the app tells the page without being asked. */
export interface BridgeEvent {
    readonly description?: string;
    readonly since?: string;
    readonly callback: BridgeCallback;
    readonly payload?: ValueSchema;
    /** Of the payload. */
    readonly example?: unknown;
}

/** The names of the fields when all methods go through one message. */
export interface BridgeEnvelope {
    readonly method: string;
    /** `null`: the arguments stand beside the name of the method. */
    readonly arguments: string | null;
}

export interface AndroidBridge {
    /** The name given to `addJavascriptInterface`. */
    readonly namespace: string;
    /** The one method that takes all calls as JSON text, such as `postMessage`. Default: a method each. */
    readonly entry?: string;
    readonly envelope?: BridgeEnvelope;
}

export interface IosBridge {
    /** The one message handler that takes all calls. Default: a handler for each method. */
    readonly handler?: string;
    readonly envelope?: BridgeEnvelope;
    /** `json`: the handlers take a JSON text. Default: `value`, the object itself. */
    readonly body?: 'value' | 'json';
}

export interface BridgeContract {
    /** For editors, which read the schema of a JSON file there. It is not used here. */
    readonly $schema?: string;
    readonly schema: typeof BRIDGE_SCHEMA;
    readonly name: string;
    /** Of the contract, as 1.2.0. */
    readonly version: string;
    readonly android?: AndroidBridge;
    readonly ios?: IosBridge;
    readonly $defs?: Definitions;
    readonly methods: Readonly<Record<string, BridgeMethod>>;
    readonly events?: Readonly<Record<string, BridgeEvent>>;
}

/** A method as one platform has it, with nothing left to look up. */
export interface PlatformMethod {
    /** In the contract. */
    readonly key: string;
    /** In the app. */
    readonly name: string;
    readonly description?: string;
    readonly since?: string;
    readonly mode: CallMode;
    readonly arguments: readonly BridgeArgument[];
    readonly result?: ValueSchema;
    readonly callback?: BridgeCallback;
    readonly id?: string;
    readonly answers: BridgeAnswers;
}

export interface PlatformEvent extends BridgeEvent {
    readonly key: string;
}

export const DEFAULT_ENVELOPE: BridgeEnvelope = { method: 'method', arguments: 'arguments' };

/** The part that is said where a call fails: an exception of the app, or a rejected promise. */
const THROWS = '$throws';

/** The text of an answer that is a failed call; `undefined`: it is a value. */
export const failureOf = (answer: BridgeAnswer): string | undefined => {
    const record = rec(answer);

    return record && Object.keys(record).length === 1 ? str(record[THROWS]) : undefined;
};

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** Those that an object has by itself, such as `constructor`. */
const isBuiltIn = (name: string): boolean => name in {};

/** Functions of a browser that run a text or go to one: the app never calls the page back there. */
const NO_CALLBACK: ReadonlySet<string> = new Set([
    'eval',
    'execScript',
    'Function',
    'open',
    'setInterval',
    'setTimeout',
]);

const identifier = (input: unknown): string | undefined => {
    const name = str(input);

    return name !== undefined && IDENTIFIER.test(name) && !isBuiltIn(name) ? name : undefined;
};

export const callbackName = (input: unknown): string | undefined => {
    const name = identifier(input);

    return name === undefined || NO_CALLBACK.has(name) ? undefined : name;
};

const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

export type Version = readonly [major: number, minor: number, patch: number];

export const parseVersion = (text: string): Version | undefined => {
    const [, major, minor, patch] = VERSION.exec(text) ?? [];

    return major === undefined ? undefined : [Number(major), Number(minor), Number(patch)];
};

/** Below 0: `a` is the older one. A text that is no version counts as 0.0.0; the contract has none. */
export const compareVersions = (a: string, b: string): number => {
    const [left, right] = [parseVersion(a) ?? [0, 0, 0], parseVersion(b) ?? [0, 0, 0]];

    return (
        left.map((part, at) => part - (right[at] ?? 0)).find((difference) => difference !== 0) ?? 0
    );
};

const version = (input: unknown): string | undefined => {
    const text = str(input);

    return text !== undefined && parseVersion(text) ? text : undefined;
};

const NAME = 'a name as in JavaScript: letters, digits, "_" and "$"';
const VERSION_TEXT = 'a version such as "1.2.0"';

const decodeCallback = (input: unknown, at: string, report: Report): BridgeCallback | undefined => {
    const record = rec(input);
    const expected = 'exactly one of "function", "argument" and "event"';

    if (!record) {
        report(at, `expected ${expected}`);

        return undefined;
    }
    refuseUnknownKeys(record, ['function', 'argument', 'event', 'as'], at, report);

    const as = optional(record, 'as', oneOf(['value', 'json']), {
        at,
        expected: '"value" or "json"',
        report,
    });
    const form = as === undefined ? {} : { as };
    const [kind, ...others] = (['function', 'argument', 'event'] as const).filter(
        (one) => record[one] !== undefined,
    );

    if (kind === undefined || others.length > 0) {
        report(at, `expected ${expected}`);

        return undefined;
    }
    if (kind === 'event') {
        const event = str(record.event);

        if (event) return { ...form, event };
        report(`${at}.event`, 'expected the type of an event of the window');

        return undefined;
    }

    const name = kind === 'function' ? callbackName(record.function) : identifier(record.argument);

    if (name === undefined) {
        report(
            `${at}.${kind}`,
            `expected ${NAME}${kind === 'function' ? ', of a function of the page' : ''}`,
        );

        return undefined;
    }

    return kind === 'function' ? { ...form, function: name } : { ...form, argument: name };
};

const decodeEnvelope = (input: unknown, at: string, report: Report): BridgeEnvelope => {
    const record = rec(input) ?? {};

    if (!rec(input)) report(at, 'expected an object');
    refuseUnknownKeys(record, ['method', 'arguments'], at, report);

    const field = { at, expected: 'the name of a field', report };

    return {
        method: optional(record, 'method', str, field) ?? DEFAULT_ENVELOPE.method,
        arguments:
            record.arguments === null
                ? null
                : (optional(record, 'arguments', str, field) ?? DEFAULT_ENVELOPE.arguments),
    };
};

/** One way in for all methods needs an envelope, and a way in for each has none. */
const envelopeIn = (
    record: Readonly<Record<string, unknown>>,
    wayIn: string | undefined,
    { at, key, report }: { at: string; key: string; report: Report },
): { envelope?: BridgeEnvelope } => {
    if (wayIn !== undefined) {
        return {
            envelope:
                record.envelope === undefined
                    ? DEFAULT_ENVELOPE
                    : decodeEnvelope(record.envelope, `${at}.envelope`, report),
        };
    }
    if (record.envelope !== undefined) report(`${at}.envelope`, `is only used with "${key}"`);

    return {};
};

const decodeAndroid = (input: unknown, report: Report): AndroidBridge => {
    const at = 'android';
    const record = rec(input) ?? {};
    const namespace = identifier(record.namespace);

    refuseUnknownKeys(record, ['namespace', 'entry', 'envelope'], at, report);
    if (namespace === undefined) report(`${at}.namespace`, `expected ${NAME}`);

    const entry = optional(record, 'entry', identifier, { at, expected: NAME, report });

    return {
        namespace: namespace ?? '',
        ...(entry === undefined ? {} : { entry }),
        ...envelopeIn(record, entry, { at, key: 'entry', report }),
    };
};

const decodeIos = (input: unknown, report: Report): IosBridge => {
    const at = 'ios';
    const record = rec(input) ?? {};

    if (!rec(input)) report(at, 'expected an object: {} for a message handler of each method');
    refuseUnknownKeys(record, ['handler', 'envelope', 'body'], at, report);

    const handler = optional(record, 'handler', identifier, { at, expected: NAME, report });
    const body = optional(record, 'body', oneOf(['value', 'json']), {
        at,
        expected: '"value" or "json"',
        report,
    });

    return {
        ...(handler === undefined ? {} : { handler }),
        ...envelopeIn(record, handler, { at, key: 'handler', report }),
        ...(body === undefined ? {} : { body }),
    };
};

const decodeAnswers = (input: unknown, at: string, report: Report): BridgeAnswers => {
    const record = rec(input) ?? {};

    if (!rec(input)) report(at, 'expected an object');
    refuseUnknownKeys(record, ANSWERS, at, report);

    return Object.fromEntries(
        ANSWERS.filter((name) => record[name] !== undefined).map((name) => [name, record[name]]),
    );
};

const SIDE_KEYS = ['name', 'mode', 'callback', 'answers'] as const;

const decodeSide = (
    record: Readonly<Record<string, unknown>>,
    at: string,
    report: Report,
): BridgeMethodSide => {
    const name = optional(record, 'name', identifier, { at, expected: NAME, report });
    const mode = optional(record, 'mode', oneOf(CALL_MODES), {
        at,
        expected: '"sync", "async" or "callback"',
        report,
    });
    const callback =
        record.callback === undefined
            ? undefined
            : decodeCallback(record.callback, `${at}.callback`, report);

    return {
        ...(name === undefined ? {} : { name }),
        ...(mode === undefined ? {} : { mode }),
        ...(callback === undefined ? {} : { callback }),
        ...(record.answers === undefined
            ? {}
            : { answers: decodeAnswers(record.answers, `${at}.answers`, report) }),
    };
};

const decodeArgument = (input: unknown, at: string, report: Report): BridgeArgument => {
    const record = rec(input) ?? {};
    const name = identifier(record.name);
    const field = { at, report };

    refuseUnknownKeys(record, ['name', 'description', 'optional', 'schema'], at, report);
    if (name === undefined) report(`${at}.name`, `expected ${NAME}`);

    const description = optional(record, 'description', str, { ...field, expected: 'a text' });

    if (record.optional !== undefined && typeof record.optional !== 'boolean') {
        report(`${at}.optional`, 'expected true or false');
    }

    return {
        name: name ?? '',
        ...(description === undefined ? {} : { description }),
        ...(record.optional === true ? { optional: true } : {}),
        schema: decodeSchema(record.schema, `${at}.schema`, report),
    };
};

const decodeMethod = (input: unknown, at: string, report: Report): BridgeMethod => {
    const record = rec(input) ?? {};
    const field = { at, report };

    refuseUnknownKeys(
        record,
        ['description', 'since', ...SIDE_KEYS, 'arguments', 'result', 'id', ...BRIDGE_PLATFORMS],
        at,
        report,
    );
    if (record.mode === undefined) report(`${at}.mode`, 'expected "sync", "async" or "callback"');

    const { mode = 'sync', ...side } = decodeSide(record, at, report);
    const description = optional(record, 'description', str, { ...field, expected: 'a text' });
    const since = optional(record, 'since', version, { ...field, expected: VERSION_TEXT });
    const id = optional(record, 'id', str, { ...field, expected: 'the name of an argument' });
    const given = optional(
        record,
        'arguments',
        list((one) => ({ one })),
        {
            ...field,
            expected: 'a list',
        },
    );
    const sideOn = (platform: BridgePlatform): Pick<BridgeMethod, 'android' | 'ios'> => {
        const own = record[platform];

        if (own === undefined) return {};
        if (own === false) return { [platform]: false };

        const place = `${at}.${platform}`;
        const other = rec(own);

        if (!other) report(place, 'expected false, or what is different there');
        refuseUnknownKeys(other ?? {}, SIDE_KEYS, place, report);

        return { [platform]: decodeSide(other ?? {}, place, report) };
    };

    return {
        ...(description === undefined ? {} : { description }),
        ...(since === undefined ? {} : { since }),
        mode,
        ...side,
        ...(given === undefined
            ? {}
            : {
                  arguments: given.map(({ one }, index) =>
                      decodeArgument(one, `${at}.arguments[${index}]`, report),
                  ),
              }),
        ...(record.result === undefined
            ? {}
            : { result: decodeSchema(record.result, `${at}.result`, report) }),
        ...(id === undefined ? {} : { id }),
        ...sideOn('android'),
        ...sideOn('ios'),
    };
};

const decodeEvent = (input: unknown, at: string, report: Report): BridgeEvent => {
    const record = rec(input) ?? {};
    const field = { at, report };

    refuseUnknownKeys(
        record,
        ['description', 'since', 'callback', 'payload', 'example'],
        at,
        report,
    );

    const description = optional(record, 'description', str, { ...field, expected: 'a text' });
    const since = optional(record, 'since', version, { ...field, expected: VERSION_TEXT });
    const callback = decodeCallback(record.callback, `${at}.callback`, report);

    if (callback?.argument !== undefined) {
        report(`${at}.callback`, 'an event has no arguments: expected "function" or "event"');
    }

    return {
        ...(description === undefined ? {} : { description }),
        ...(since === undefined ? {} : { since }),
        callback: callback ?? { event: '' },
        ...(record.payload === undefined
            ? {}
            : { payload: decodeSchema(record.payload, `${at}.payload`, report) }),
        ...(record.example === undefined ? {} : { example: record.example }),
    };
};

const decodeNamed = <T>(
    input: unknown,
    at: string,
    report: Report,
    decode: (one: unknown, at: string, report: Report) => T,
): Record<string, T> => {
    const record = rec(input) ?? {};

    if (!rec(input)) report(at, 'expected an object with a name for each');

    return Object.fromEntries(
        Object.entries(record).map(([name, one]) => {
            if (identifier(name) === undefined) report(`${at}.${name}`, `expected ${NAME}`);

            return [name, decode(one, `${at}.${name}`, report)];
        }),
    );
};

const silent: Report = () => undefined;

/** The methods that a platform has, by their names in the contract, with every schema resolved. */
export const methodsOn = (
    { methods, $defs = {}, ...contract }: BridgeContract,
    platform: BridgePlatform,
    report: Report = silent,
): readonly PlatformMethod[] =>
    contract[platform] === undefined
        ? []
        : Object.entries(methods).flatMap(([key, method]) => {
              const { android, ios, answers = {}, result, ...shared } = method;
              const own = { android, ios }[platform] ?? {};
              const at = `methods.${key}`;

              if (own === false) return [];

              // The way back belongs to the way the call is made.
              const { callback, ...rest } = shared;
              const isOther = own.mode !== undefined && own.mode !== shared.mode;

              return [
                  {
                      ...rest,
                      ...(callback === undefined || isOther ? {} : { callback }),
                      ...own,
                      key,
                      name: own.name ?? shared.name ?? key,
                      arguments: (shared.arguments ?? []).map((argument, index) => ({
                          ...argument,
                          schema: resolveSchema(argument.schema, $defs, {
                              at: `${at}.arguments[${index}].schema`,
                              report,
                          }),
                      })),
                      ...(result === undefined
                          ? {}
                          : {
                                result: resolveSchema(result, $defs, {
                                    at: `${at}.result`,
                                    report,
                                }),
                            }),
                      answers: { ...answers, ...own.answers },
                  },
              ];
          });

export const eventsOf = (
    { events = {}, $defs = {} }: BridgeContract,
    report: Report = silent,
): readonly PlatformEvent[] =>
    Object.entries(events).map(([key, { payload, ...event }]) => ({
        ...event,
        key,
        ...(payload === undefined
            ? {}
            : {
                  payload: resolveSchema(payload, $defs, { at: `events.${key}.payload`, report }),
              }),
    }));

const PLATFORM_NAMES: Readonly<Record<BridgePlatform, string>> = {
    android: 'Android',
    ios: 'iOS',
};

export const platformName = (platform: BridgePlatform): string => PLATFORM_NAMES[platform];

/** What an answer has to look like where the method is called this way; the problems with it. */
export const answerProblems = (
    { mode, result }: Pick<PlatformMethod, 'mode' | 'result'>,
    answer: BridgeAnswer,
    at: string,
): string[] => {
    if (failureOf(answer) !== undefined) {
        return mode === 'callback'
            ? [`${at}: a call that is answered by a callback does not fail with "${THROWS}"`]
            : [];
    }
    if (!result) return [`${at}: the method has no "result"`];

    return valueProblems(result, answer, at);
};

/** Rules of one platform: what its WebView cannot do, and what does not fit together. */
const checkMethod = (method: PlatformMethod, platform: BridgePlatform, report: Report): void => {
    const { key, mode, callback, id, result, answers } = method;
    const at = `methods.${key}`;
    const on = platformName(platform);
    const names = method.arguments.map(({ name }) => name);

    if (platform === 'android' && mode === 'async') {
        report(at, `a method on ${on} cannot return a promise: expected "sync" or "callback"`);
    }
    if (platform === 'ios' && mode === 'sync' && result) {
        report(at, `a message on ${on} returns nothing: expected "async" or "callback"`);
    }
    if (mode === 'callback' && !callback) report(at, `"callback" is missing on ${on}`);
    if (mode !== 'callback' && callback) {
        report(at, `"callback" is only for "mode": "callback" (${on})`);
    }
    if (callback?.argument !== undefined) {
        const argument = method.arguments.find(({ name }) => name === callback.argument);

        if (argument?.schema.type !== 'string') {
            report(
                `${at}.callback`,
                `"${callback.argument}" is no argument with "type": "string" that could hold the name of a function`,
            );
        }
    }
    if (id !== undefined && (!names.includes(id) || !Object.hasOwn(result?.properties ?? {}, id))) {
        report(`${at}.id`, `"${id}" has to be an argument and a property of the result`);
    }
    if (result && answers.success === undefined) {
        report(`${at}.answers.success`, `is missing: an example of the result (${on})`);
    }
    for (const name of ANSWERS) {
        const answer = answers[name];

        if (answer === undefined) continue;
        for (const problem of answerProblems(method, answer, `${at}.answers.${name}`)) {
            report('', problem);
        }
    }
};

const checkArguments = (key: string, given: readonly BridgeArgument[], report: Report): void => {
    given.forEach(({ name, optional: mayMiss }, index) => {
        const at = `methods.${key}.arguments[${index}]`;
        const before = given[index - 1];

        if (given.findIndex((other) => other.name === name) < index) {
            report(at, `"${name}" is there twice`);
        }
        if (before?.optional && !mayMiss) {
            report(at, `"${name}" comes after "${before.name}", which may be left out`);
        }
    });
};

const refuseLater = (
    all: Readonly<Record<string, { readonly since?: string }>>,
    { at, version: last, report }: { at: string; version: string; report: Report },
): void => {
    for (const [key, { since }] of Object.entries(all)) {
        if (since !== undefined && compareVersions(since, last) > 0) {
            report(`${at}.${key}.since`, `${since} is later than the contract itself, ${last}`);
        }
    }
};

/** What does not fit together, once every part of the contract was understood. */
const checkContract = (contract: BridgeContract, report: Report): void => {
    const { methods, events = {}, version: last } = contract;
    const platforms = BRIDGE_PLATFORMS.filter((platform) => contract[platform] !== undefined);

    if (platforms.length === 0) report('', 'expected "android", "ios" or both');
    if (Object.keys(methods).length === 0) report('methods', 'expected at least one');
    refuseLater(methods, { at: 'methods', version: last, report });
    refuseLater(events, { at: 'events', version: last, report });

    for (const [key, method] of Object.entries(methods)) {
        checkArguments(key, method.arguments ?? [], report);
        for (const platform of BRIDGE_PLATFORMS) {
            if (method[platform] && contract[platform] === undefined) {
                report(`methods.${key}.${platform}`, `the contract has no "${platform}"`);
            }
        }
        if (platforms.every((platform) => method[platform] === false)) {
            report(`methods.${key}`, 'no platform has it');
        }
    }
    for (const platform of platforms) {
        const called = new Map<string, string>();

        for (const method of methodsOn(contract, platform, report)) {
            const { key, name } = method;

            if (called.has(name)) {
                report(
                    `methods.${key}`,
                    `"${name}" is "${called.get(name)}" already on ${platformName(platform)}`,
                );
            }
            called.set(name, key);
            checkMethod(method, platform, report);
        }
    }
    for (const { key, payload, example } of eventsOf(contract, report)) {
        const at = `events.${key}.example`;

        if (payload && example === undefined) report(at, 'is missing: an example of the payload');
        if (!payload && example !== undefined) report(at, 'the event has no "payload"');
        if (payload && example !== undefined) {
            valueProblems(payload, example, at).forEach((problem) => report('', problem));
        }
    }
};

export type DecodedContract =
    | { readonly contract: BridgeContract; readonly problems?: never }
    | { readonly contract?: never; readonly problems: readonly string[] };

const FORM = /^webview-lens\/bridge-\d+$/;

/** Reads a contract. Either all of it is right, or every problem is said, each with its place. */
export const decodeContract = (input: unknown): DecodedContract => {
    const found = new Set<string>();
    // Both platforms look at the same method: once is enough.
    const report: Report = (at, problem) =>
        void found.add(at === '' ? problem : `${at}: ${problem}`);
    const record = rec(input);

    if (!record) return { problems: ['expected an object'] };
    if (record.schema !== BRIDGE_SCHEMA) {
        const isNewer = FORM.test(str(record.schema) ?? '');

        return {
            problems: [
                `schema: expected "${BRIDGE_SCHEMA}"${isNewer ? `, got another form of the contract: update webview-lens, or write the contract in this one` : ''}`,
            ],
        };
    }
    refuseUnknownKeys(
        record,
        ['$schema', 'schema', 'name', 'version', 'android', 'ios', '$defs', 'methods', 'events'],
        'contract',
        report,
    );

    const name = str(record.name);
    const given = version(record.version);

    if (!name) report('name', 'expected a text');
    if (given === undefined) report('version', `expected ${VERSION_TEXT}`);

    const contract: BridgeContract = {
        schema: BRIDGE_SCHEMA,
        name: name ?? '',
        version: given ?? '0.0.0',
        ...(record.android === undefined ? {} : { android: decodeAndroid(record.android, report) }),
        ...(record.ios === undefined ? {} : { ios: decodeIos(record.ios, report) }),
        ...(record.$defs === undefined
            ? {}
            : { $defs: decodeNamed(record.$defs, '$defs', report, decodeSchema) }),
        methods: decodeNamed(record.methods, 'methods', report, decodeMethod),
        ...(record.events === undefined
            ? {}
            : { events: decodeNamed(record.events, 'events', report, decodeEvent) }),
    };

    // A part that was not understood is empty here, and would be blamed for that a second time.
    if (found.size === 0) checkContract(contract, report);

    return found.size > 0 ? { problems: [...found] } : { contract };
};

/** The contract, or an error that names everything that is wrong with it. */
export const defineBridge = (input: unknown): BridgeContract => {
    const { contract, problems } = decodeContract(input);

    if (contract) return contract;

    throw new Error(`The contract of the bridge is not right:\n  ${problems.join('\n  ')}`);
};
