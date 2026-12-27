// What a value of the bridge looks like: a small part of JSON Schema, with its meaning unchanged, so that the
// schemas of an app can be taken as they are. What is not understood is an error, never ignored: a contract
// that says more than is checked would be a promise that nobody keeps.

import { bool, list, oneOf, rec, str } from '../shared/decode.ts';

const VALUE_TYPES = ['string', 'number', 'integer', 'boolean', 'null', 'object', 'array'] as const;

export type ValueType = (typeof VALUE_TYPES)[number];

export type Scalar = string | number | boolean | null;

export interface ValueSchema {
    readonly description?: string;
    /** `#/$defs/<name>` of the contract. Nothing else stands beside it but a description. */
    readonly $ref?: string;
    /** Several: any of them, such as `["string", "null"]`. */
    readonly type?: ValueType | readonly ValueType[];
    readonly enum?: readonly Scalar[];
    readonly properties?: Readonly<Record<string, ValueSchema>>;
    readonly required?: readonly string[];
    /** `false`: a property that is not named here is a mistake. Default, as in JSON Schema: true. */
    readonly additionalProperties?: boolean;
    readonly items?: ValueSchema;
}

export type Definitions = Readonly<Record<string, ValueSchema>>;

/** Hears what is wrong with a contract, and where. */
export type Report = (at: string, problem: string) => void;

const SCHEMA_KEYS = [
    'description',
    '$ref',
    'type',
    'enum',
    'properties',
    'required',
    'additionalProperties',
    'items',
] as const;

export const REF = '#/$defs/';

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ');

/** A key that is not known is most often a typo, and the part it was meant for would be missing. */
export const refuseUnknownKeys = (
    record: Readonly<Record<string, unknown>>,
    known: readonly string[],
    at: string,
    report: Report,
): void => {
    for (const key of Object.keys(record)) {
        if (!known.includes(key)) report(at, `unknown "${key}", expected ${quoted(known)}`);
    }
};

/** A field that may be left out: its value, or `undefined` and a word about it. */
export const optional = <T>(
    record: Readonly<Record<string, unknown>>,
    key: string,
    decode: (input: unknown) => T | undefined,
    { at, expected, report }: { at: string; expected: string; report: Report },
): T | undefined => {
    if (record[key] === undefined) return undefined;

    const value = decode(record[key]);

    if (value === undefined) report(at === '' ? key : `${at}.${key}`, `expected ${expected}`);

    return value;
};

const isScalar = (value: unknown): value is Scalar =>
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value));

const scalars = list((value: unknown) => (isScalar(value) ? { value } : undefined));
const valueType = oneOf(VALUE_TYPES);
const typesOf = (input: unknown): ValueType | readonly ValueType[] | undefined => {
    const many = list(valueType)(input);

    return many === undefined || many.length === 0 ? valueType(input) : many;
};

/** Rebuilds a schema from what is understood in it. */
export const decodeSchema = (input: unknown, at: string, report: Report): ValueSchema => {
    const record = rec(input);

    if (!record) {
        report(at, 'expected a schema, such as { "type": "string" }');

        return {};
    }
    refuseUnknownKeys(record, SCHEMA_KEYS, at, report);

    const field = { at, report };
    const description = optional(record, 'description', str, { ...field, expected: 'a text' });
    const about = description === undefined ? {} : { description };

    if (record.$ref !== undefined) {
        const ref = str(record.$ref);

        if (!ref?.startsWith(REF)) report(at, `expected "$ref": "${REF}<name>"`);
        if (Object.keys(record).some((key) => key !== '$ref' && key !== 'description')) {
            report(at, 'expected nothing but a description beside "$ref"');
        }

        return { ...about, $ref: ref ?? '' };
    }

    const type = optional(record, 'type', typesOf, {
        ...field,
        expected: `one of ${quoted(VALUE_TYPES)}, or a list of them`,
    });
    const values = optional(record, 'enum', scalars, {
        ...field,
        expected: 'a list of texts, numbers, true, false or null',
    })?.map(({ value }) => value);
    const required = optional(record, 'required', list(str), {
        ...field,
        expected: 'a list of names',
    });
    const additionalProperties = optional(record, 'additionalProperties', bool, {
        ...field,
        expected: 'true or false',
    });
    const given = optional(record, 'properties', rec, { ...field, expected: 'an object' });
    const has = (one: ValueType) => type !== undefined && [type].flat().includes(one);

    if (record.type === undefined && record.enum === undefined) {
        report(at, 'expected "type", "enum" or "$ref"');
    }
    if (values?.length === 0) report(at, 'expected at least one value in "enum"');
    if ((given ?? required ?? additionalProperties) !== undefined && !has('object')) {
        report(at, '"properties", "required" and "additionalProperties" are for "type": "object"');
    }
    if ((record.items !== undefined) !== has('array')) {
        report(at, 'an "array" says what is in it with "items", and nothing else does');
    }
    for (const name of required ?? []) {
        if (!Object.hasOwn(given ?? {}, name)) {
            report(at, `"required" names "${name}", which is not in "properties"`);
        }
    }

    return {
        ...about,
        ...(type === undefined ? {} : { type }),
        ...(values === undefined ? {} : { enum: values }),
        ...(given === undefined
            ? {}
            : {
                  properties: Object.fromEntries(
                      Object.entries(given).map(([name, schema]) => [
                          name,
                          decodeSchema(schema, `${at}.properties.${name}`, report),
                      ]),
                  ),
              }),
        ...(required === undefined ? {} : { required }),
        ...(additionalProperties === undefined ? {} : { additionalProperties }),
        ...(record.items === undefined
            ? {}
            : { items: decodeSchema(record.items, `${at}.items`, report) }),
    };
};

/** The name behind `$ref`. */
export const refName = (ref: string): string => ref.slice(REF.length);

/**
 * The schema with what it refers to in its place. A definition that leads back to itself is reported: such
 * a schema has no end, and no value of a bridge needs one so far.
 */
export const resolveSchema = (
    schema: ValueSchema,
    definitions: Definitions,
    { at, report }: { at: string; report: Report },
    within: readonly string[] = [],
): ValueSchema => {
    if (schema.$ref !== undefined) {
        const name = refName(schema.$ref);
        const found = Object.hasOwn(definitions, name) ? definitions[name] : undefined;

        if (!found) {
            report(at, `"$ref" names "${name}", which is not in "$defs"`);

            return {};
        }
        if (within.includes(name)) {
            report(at, `"${name}" leads back to itself (${[...within, name].join(' → ')})`);

            return {};
        }

        return resolveSchema(found, definitions, { at, report }, [...within, name]);
    }

    const { properties, items } = schema;

    return {
        ...schema,
        ...(properties === undefined
            ? {}
            : {
                  properties: Object.fromEntries(
                      Object.entries(properties).map(([name, one]) => [
                          name,
                          resolveSchema(one, definitions, { at: `${at}.${name}`, report }, within),
                      ]),
                  ),
              }),
        ...(items === undefined
            ? {}
            : { items: resolveSchema(items, definitions, { at: `${at}[]`, report }, within) }),
    };
};

/**
 * What of a value is not as its schema says; empty when all of it is. The schema has no `$ref` left. The
 * value itself is never in the text: it may be a name or a token.
 *
 * It also runs in the page as text (src/bridge/simulator.ts), so it uses nothing from outside itself.
 */
export const valueProblems = (schema: ValueSchema, value: unknown, at: string): string[] => {
    const nameOf = (one: unknown): string => {
        if (one === undefined) return 'nothing';
        if (one === null) return 'null';
        if (Array.isArray(one)) return 'array';
        if (typeof one !== 'number') return typeof one;
        if (!Number.isFinite(one)) return 'a number that JSON does not have';

        return Number.isInteger(one) ? 'integer' : 'number';
    };
    const look = (expected: ValueSchema, one: unknown, place: string): string[] => {
        const got = nameOf(one);
        const types = expected.type === undefined ? [] : [expected.type].flat();
        const fits = types.some((type) => type === got || (type === 'number' && got === 'integer'));

        if (types.length > 0 && !fits) {
            return [`${place}: expected ${types.join(' or ')}, got ${got}`];
        }
        if (expected.enum && !expected.enum.some((allowed) => allowed === one)) {
            return [
                `${place}: expected one of ${expected.enum.map((allowed) => JSON.stringify(allowed)).join(', ')}`,
            ];
        }
        if (Array.isArray(one)) {
            const { items } = expected;

            return items
                ? one.flatMap((item, index) => look(items, item, `${place}[${index}]`))
                : [];
        }
        if (typeof one !== 'object' || one === null) return [];

        const properties = expected.properties ?? {};
        // A property that is `undefined` is not there: JSON leaves it out.
        const given = Object.entries(one).filter(([, inner]) => inner !== undefined);
        const names = given.map(([name]) => name);

        return [
            ...(expected.required ?? [])
                .filter((name) => !names.includes(name))
                .map((name) => `${place}.${name}: is missing`),
            ...given.flatMap(([name, inner]) => {
                const inside = Object.hasOwn(properties, name) ? properties[name] : undefined;

                if (inside) return look(inside, inner, `${place}.${name}`);

                return expected.additionalProperties === false
                    ? [`${place}.${name}: is not in the contract`]
                    : [];
            }),
        ];
    };

    return look(schema, value, at);
};
