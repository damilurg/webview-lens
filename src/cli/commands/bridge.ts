// `bridge check`: whether the contract of a native bridge is right, and whether pages that were built for
// another version of it still work. It reads files only: no phone, no app.

import fs from 'node:fs';

import { compareContracts } from '../../bridge/compat.ts';
import {
    BRIDGE_PLATFORMS,
    type BridgeContract,
    decodeContract,
    methodsOn,
    platformName,
} from '../../bridge/contract.ts';
import { readJson } from '../../shared/decode.ts';
import { errorMessage } from '../../shared/utils.ts';
import type { CliContext } from '../context.ts';
import { terminal } from '../output.ts';

const USAGE = 'Expected webview-lens bridge check <contract.json> [--against <older.json>]';

/** A JSON file that a person has written: what is wrong with it names the file. */
export const readJsonFile = (file: string): unknown => {
    let text: string;

    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        throw new Error(`${file} cannot be read: ${errorMessage(error)}`, { cause: error });
    }

    // Editors on Windows write a mark at the start that is no JSON.
    const read = readJson(text.startsWith('\uFEFF') ? text.slice(1) : text);

    if (!read.ok) throw new Error(`${file} is no JSON: ${read.error}`);

    return read.value;
};

export const readContract = (file: string): BridgeContract => {
    const { contract, problems } = decodeContract(readJsonFile(file));

    if (contract) return contract;

    throw new Error(
        [`✗ ${file}: this contract cannot be used`, ...problems.map((one) => `  ${one}`)].join(
            '\n',
        ),
    );
};

const count = (amount: number, one: string): string => `${amount} ${one}${amount === 1 ? '' : 's'}`;

const describeContract = (contract: BridgeContract): string => {
    const { name, version, methods, events = {} } = contract;
    const sides = BRIDGE_PLATFORMS.filter((platform) => contract[platform]).map(
        (platform) => `${platformName(platform)} ${methodsOn(contract, platform).length}`,
    );

    return `${name} ${version}: ${count(Object.keys(methods).length, 'method')} (${sides.join(', ')}), ${count(Object.keys(events).length, 'event')}`;
};

const check = ({ values }: CliContext, file: string): void => {
    const contract = readContract(file);

    terminal.line(`✓ ${describeContract(contract)}`);
    if (values.against === undefined) return;

    const older = readContract(values.against);

    if (older.name !== contract.name) {
        throw new Error(
            `${values.against} is the contract of "${older.name}", not of "${contract.name}"`,
        );
    }

    const { breaking, added, isSame, problems } = compareContracts(older, contract);

    terminal.line(`Compared with ${older.version}:`);
    breaking.forEach((change) => terminal.line(`  - ${change}`));
    added.forEach((change) => terminal.line(`  + ${change}`));
    if (isSame) terminal.line('  nothing has changed');
    if (!isSame && breaking.length + added.length === 0) {
        terminal.line('  only descriptions or examples have changed');
    }
    if (breaking.length > 0) {
        terminal.line(
            `Pages built for ${older.version} may not work in an app with ${contract.version}`,
        );
    }
    problems.forEach((problem) => terminal.line(`✗ ${problem}`));
    if (problems.length > 0) {
        process.exitCode = 1;

        return;
    }
    terminal.line('✓ The version numbers fit the changes');
};

export const bridge = async (ctx: CliContext): Promise<void> => {
    const [action, file, ...rest] = ctx.args;

    if (action !== 'check' || file === undefined || rest.length > 0) throw new Error(USAGE);

    check(ctx, file);
};
