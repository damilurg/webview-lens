// Two versions of a contract: whether a page that was built for the older one still works in an app with the
// newer one, and which version number says so. What the page sends may only get wider, what it reads may only
// get narrower. A property more in an answer breaks nothing: a page does not look at what it does not know.

import {
    BRIDGE_PLATFORMS,
    type BridgeArgument,
    type BridgeCallback,
    type BridgeContract,
    type BridgePlatform,
    compareVersions,
    eventsOf,
    methodsOn,
    parseVersion,
    type PlatformMethod,
    platformName,
} from './contract.ts';
import { valueProblems, type ValueSchema, type ValueType } from './value.ts';

export interface ContractComparison {
    /** What a page built for the older contract can no longer rely on. */
    readonly breaking: readonly string[];
    readonly added: readonly string[];
    /** The rest is another text, such as a description or an example. */
    readonly isSame: boolean;
    /** The lowest version that the newer contract may have. */
    readonly lowest: string;
    /** What is wrong with its version numbers; empty when they fit the changes. */
    readonly problems: readonly string[];
}

/** `sent`: what the page gives; `read`: what it gets. */
type Direction = 'sent' | 'read';

const typesIn = ({ type }: ValueSchema): readonly ValueType[] =>
    type === undefined ? [] : [type].flat();

/** Where `wide` does not take everything that `narrow` allows. */
const notCovered = (
    wide: ValueSchema,
    narrow: ValueSchema,
    at: string,
    direction: Direction,
): string[] => {
    const now = direction === 'sent' ? 'is no longer taken' : 'may come now';

    if (narrow.enum) {
        return narrow.enum
            .filter((value) => valueProblems(wide, value, at).length > 0)
            .map((value) => `${at}: ${JSON.stringify(value)} ${now}`);
    }
    if (wide.enum) {
        return [
            direction === 'sent'
                ? `${at}: only some values are taken now`
                : `${at}: any ${typesIn(narrow).join(' or ')} may come now`,
        ];
    }

    const taken = typesIn(wide);
    const missing = typesIn(narrow).filter(
        (type) => !taken.includes(type) && !(type === 'integer' && taken.includes('number')),
    );

    if (missing.length > 0) return [`${at}: ${missing.join(' or ')} ${now}`];

    const always = narrow.required ?? [];
    const properties = wide.properties ?? {};

    return [
        ...(wide.items && narrow.items
            ? notCovered(wide.items, narrow.items, `${at}[]`, direction)
            : []),
        ...(wide.required ?? [])
            .filter((name) => !always.includes(name))
            .map(
                (name) =>
                    `${at}.${name}: ${direction === 'sent' ? 'is required now' : 'may be missing now'}`,
            ),
        ...Object.entries(narrow.properties ?? {}).flatMap(([name, schema]) => {
            const other = Object.hasOwn(properties, name) ? properties[name] : undefined;

            if (other) return notCovered(other, schema, `${at}.${name}`, direction);

            return direction === 'sent' && wide.additionalProperties === false
                ? [`${at}.${name}: ${now}`]
                : [];
        }),
    ];
};

const describeCallback = (callback: BridgeCallback | undefined): string => {
    if (!callback) return 'nothing';

    const { function: called, argument, event, as = 'value' } = callback;
    const place =
        (called !== undefined && `window.${called}`) ||
        (argument !== undefined && `the function named in "${argument}"`) ||
        `the event "${event}"`;

    return as === 'json' ? `${place} with JSON text` : place;
};

const changesOfArguments = (
    before: readonly BridgeArgument[],
    after: readonly BridgeArgument[],
    { at, isNamed }: { at: string; isNamed: boolean },
): string[] => {
    const places = before.map((argument, index) => ({
        argument,
        // In a message each argument has its name; in a call only its place.
        other: isNamed ? after.find(({ name }) => name === argument.name) : after[index],
        index,
    }));
    const known = isNamed
        ? (argument: BridgeArgument) => before.some(({ name }) => name === argument.name)
        : (_: BridgeArgument, index: number) => index < before.length;

    return [
        ...places.flatMap(({ argument, other, index }) => {
            const { name } = argument;

            if (!other) return [`${at}: argument "${name}" is gone`];
            if (other.name !== name) {
                return [`${at}: argument ${index + 1} was "${name}" and is "${other.name}"`];
            }

            return [
                ...(argument.optional && !other.optional
                    ? [`${at}: argument "${name}" is required now`]
                    : []),
                ...notCovered(other.schema, argument.schema, `${at}(${name})`, 'sent'),
            ];
        }),
        ...after
            .filter((argument, index) => !known(argument, index) && !argument.optional)
            .map(({ name }) => `${at}: argument "${name}" is new and required`),
    ];
};

const changesOfMethod = (
    before: PlatformMethod,
    after: PlatformMethod,
    { at, isNamed }: { at: string; isNamed: boolean },
): string[] => {
    const callbacks = [describeCallback(before.callback), describeCallback(after.callback)];

    return [
        ...(before.name === after.name
            ? []
            : [`${at}: was called ${before.name} and is ${after.name}`]),
        ...(before.mode === after.mode ? [] : [`${at}: was ${before.mode} and is ${after.mode}`]),
        ...(callbacks[0] === callbacks[1]
            ? []
            : [`${at}: answered to ${callbacks[0]}, and now to ${callbacks[1]}`]),
        ...(before.id !== undefined && before.id !== after.id
            ? [`${at}: "${before.id}" does not come back with the answer`]
            : []),
        ...changesOfArguments(before.arguments, after.arguments, { at, isNamed }),
        ...(before.result && !after.result ? [`${at}: there is no result any more`] : []),
        ...(before.result && after.result
            ? notCovered(before.result, after.result, `${at} result`, 'read')
            : []),
    ];
};

/** How the page reaches the app at all, without the order of the keys in the file. */
const wayIn = (contract: BridgeContract, platform: BridgePlatform): string => {
    const { android, ios } = contract;

    return platform === 'android'
        ? JSON.stringify([
              android?.namespace,
              android?.entry,
              android?.envelope?.method,
              android?.envelope?.arguments,
          ])
        : JSON.stringify([
              ios?.handler,
              ios?.envelope?.method,
              ios?.envelope?.arguments,
              ios?.body ?? 'value',
          ]);
};

const lowestAfter = (before: string, hasBreaking: boolean, hasAdded: boolean): string => {
    const [major, minor, patch] = parseVersion(before) ?? [0, 0, 0];

    // Before 1.0.0 the second number is the one that may break, as in SemVer practice.
    if (hasBreaking) return major > 0 ? `${major + 1}.0.0` : `0.${minor + 1}.0`;
    if (hasAdded && major > 0) return `${major}.${minor + 1}.0`;

    return `${major}.${minor}.${patch + 1}`;
};

/** `before` is the contract that pages were built for, `after` the one of the app. */
export const compareContracts = (
    before: BridgeContract,
    after: BridgeContract,
): ContractComparison => {
    const breaking: string[] = [];
    const added: string[] = [];
    const isNew: { at: string; since: string | undefined }[] = [];

    for (const platform of BRIDGE_PLATFORMS) {
        const on = platformName(platform);

        if (!before[platform]) {
            if (after[platform]) added.push(on);
            continue;
        }
        if (!after[platform]) {
            breaking.push(`${on} is gone`);
            continue;
        }
        if (wayIn(before, platform) !== wayIn(after, platform)) {
            breaking.push(`${on}: the page reaches the app in another way ("${platform}")`);
        }

        const isNamed = platform === 'ios' || after.android?.entry !== undefined;
        const older = methodsOn(before, platform);
        const newer = new Map(methodsOn(after, platform).map((method) => [method.key, method]));

        for (const method of older) {
            const other = newer.get(method.key);
            const at = `${method.key} on ${on}`;

            if (!other) {
                breaking.push(`${at} is gone`);
                continue;
            }
            breaking.push(...changesOfMethod(method, other, { at, isNamed }));
            other.arguments
                .filter(({ name }) => !method.arguments.some((one) => one.name === name))
                .filter((argument) => argument.optional)
                .forEach(({ name }) => added.push(`${at}: argument "${name}"`));
        }
        for (const { key } of newer.values()) {
            if (!older.some((method) => method.key === key)) added.push(`${key} on ${on}`);
        }
    }

    const olderEvents = eventsOf(before);
    const newerEvents = eventsOf(after);

    for (const event of olderEvents) {
        const other = newerEvents.find(({ key }) => key === event.key);
        const at = `event ${event.key}`;

        if (!other) {
            breaking.push(`${at} is gone`);
            continue;
        }

        const [was, is] = [describeCallback(event.callback), describeCallback(other.callback)];

        if (was !== is) breaking.push(`${at}: came to ${was}, and now to ${is}`);
        if (event.payload && !other.payload) breaking.push(`${at}: there is no payload any more`);
        if (event.payload && other.payload) {
            breaking.push(...notCovered(event.payload, other.payload, `${at} payload`, 'read'));
        }
    }
    for (const { key, since } of newerEvents) {
        if (olderEvents.some((event) => event.key === key)) continue;
        added.push(`event ${key}`);
        isNew.push({ at: `event ${key}`, since });
    }
    for (const [key, { since }] of Object.entries(after.methods)) {
        if (!Object.hasOwn(before.methods, key)) isNew.push({ at: key, since });
    }

    const { version: was } = before;
    const { version: is } = after;
    const isSame =
        JSON.stringify({ ...before, version: '' }) === JSON.stringify({ ...after, version: '' });
    const lowest = isSame ? was : lowestAfter(was, breaking.length > 0, added.length > 0);

    return {
        breaking,
        added,
        isSame,
        lowest,
        problems: [
            ...(compareVersions(is, lowest) < 0
                ? [
                      `the version is ${is}, and after these changes to ${was} it has to be ${lowest} or later`,
                  ]
                : []),
            // Without it an app with the older contract would seem to have the method.
            ...isNew
                .filter(({ since }) => compareVersions(since ?? '0.0.0', was) <= 0)
                .map(({ at }) => `${at} is new: say so with "since", later than ${was}`),
        ],
    };
};
