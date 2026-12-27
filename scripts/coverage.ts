// Branch coverage of the tests, measured by Node itself: `npm run coverage`.
//
// It runs the whole suite, then prints how many branches of `src` the tests take: in all, in the core
// and in the security policies, next to the goals for 1.0. A goal that is not reached is printed and
// is not an error: a gate would be met by tests that check nothing. A failed test is an error.
//
// CI adds `--least`, which fails below what 1.0 needs, or, for the security policies, below what the
// tests take already: new code without tests does not go unnoticed.
//
// A branch that is taken is not a branch that is checked. Before you trust a number, break the code of
// a rule and see that a test fails.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface FileBranches {
    file: string;
    taken: number;
    total: number;
    /** Lines with a branch that no test takes. */
    missed: number[];
}

/** Branches by file, out of an LCOV report; files by their path from the repository, with `/`. */
export const parseBranches = (lcov: string): FileBranches[] => {
    const files: FileBranches[] = [];

    for (const line of lcov.split(/\r?\n/)) {
        if (line.startsWith('SF:')) {
            const file = path.relative(root, path.resolve(root, line.slice(3)));

            files.push({ file: file.split(path.sep).join('/'), taken: 0, total: 0, missed: [] });
        }

        const branch = line.match(/^BRDA:(\d+),[^,]*,[^,]*,(\d+|-)$/);
        const current = files.at(-1);

        if (!branch || !current) continue;
        current.total += 1;
        if (Number(branch[2]) > 0) {
            current.taken += 1;
            continue;
        }
        current.missed.push(Number(branch[1]));
    }

    return files;
};

/** Who may connect, where a device may go, how much is taken on, and what is cut before it leaves. */
export const SECURITY_FILES: readonly string[] = [
    'src/cli/approve.ts',
    'src/cli/ios-proxy.ts',
    'src/node/devtools-frontend.ts',
    'src/node/dom-snapshot.ts',
    'src/node/drivers/ios/mitm-access.ts',
    'src/node/drivers/ios/mitm-limits.ts',
    'src/node/drivers/ios/mitm-proxy.ts',
    'src/node/drivers/playwright/cookies.ts',
    'src/node/lab-picture.ts',
    'src/node/override.ts',
    'src/node/redact.ts',
    'src/node/screenshot.ts',
    'src/node/ws-server.ts',
    'src/rum/envelope.ts',
    'src/rum/guard.ts',
    'src/rum/scrub.ts',
];

const CORE = /^src\/(?:core|application|shared)\//;

interface Part {
    name: string;
    goal: number;
    /** With `--least`: fewer per cent than this is an error. */
    least: number;
    has: (file: string) => boolean;
}

const PARTS: readonly Part[] = [
    { name: 'all of src', goal: 85, least: 85, has: () => true },
    {
        name: 'core (core, application, shared)',
        goal: 95,
        least: 95,
        has: (file) => CORE.test(file),
    },
    {
        name: 'security policies',
        goal: 100,
        least: 94,
        has: (file) => SECURITY_FILES.includes(file),
    },
];

const countOf = ({ has }: Part, files: readonly FileBranches[]) => {
    const own = files.filter(({ file }) => has(file));

    return {
        taken: own.reduce((sum, file) => sum + file.taken, 0),
        total: own.reduce((sum, file) => sum + file.total, 0),
    };
};

/** Rounded down: 99.99 % is not 100 %. */
const percent = (taken: number, total: number): string =>
    (Math.floor((taken / total) * 10_000) / 100).toFixed(2);

/** The parts with their goals, then the lines of the security policies that no test takes. */
export const summarize = (files: readonly FileBranches[]): string[] => {
    const parts = PARTS.map((part) => {
        const { name, goal } = part;
        const { taken, total } = countOf(part, files);

        // No branches means that nothing was measured, not that all of them are taken.
        if (total === 0) return `${name}: not measured`;

        return `${name}: ${percent(taken, total)} % of branches (${taken} of ${total}), goal ${goal} %`;
    });
    const missed = files
        .filter(({ file, missed: lines }) => SECURITY_FILES.includes(file) && lines.length > 0)
        .map(({ file, missed: lines }) => `  ${file}: ${[...new Set(lines)].join(', ')}`);

    return missed.length > 0 ? [...parts, 'Not taken in the security policies:', ...missed] : parts;
};

/** The parts with fewer branches taken than `--least` asks for. Nothing measured is too few. */
export const tooFew = (files: readonly FileBranches[]): string[] =>
    PARTS.filter((part) => {
        const { taken, total } = countOf(part, files);

        return total === 0 || taken * 100 < part.least * total;
    }).map(({ name, least }) => `${name}: below ${least} %, add tests for the new branches`);

const main = (args: readonly string[]): number => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webview-lens-coverage-'));
    const report = path.join(dir, 'lcov.info');

    try {
        const { status } = spawnSync(
            process.execPath,
            [
                '--test',
                '--experimental-test-coverage',
                '--test-coverage-include=src/**',
                '--test-reporter=dot',
                '--test-reporter-destination=stdout',
                '--test-reporter=lcov',
                `--test-reporter-destination=${report}`,
                'test/**/*.test.ts',
            ],
            { cwd: root, stdio: 'inherit' },
        );
        const files = parseBranches(fs.readFileSync(report, 'utf8'));

        const missing = args.includes('--least') ? tooFew(files) : [];

        process.stdout.write(`\n${[...summarize(files), ...missing].join('\n')}\n`);

        return status === 0 && missing.length > 0 ? 1 : (status ?? 1);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = main(process.argv.slice(2));
}
