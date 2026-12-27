// What `audit` leaves for a CI job: one JSON document (`--json`), and with `--artifacts <dir>` a folder
// of its own with report.json, junit.xml and pictures. All of it goes out with the job, so addresses and
// texts are cut by the rules of src/node/redact.ts. An audit that could not run is reported as well.

import fs from 'node:fs';
import path from 'node:path';

import { type CheckCase, junitXml } from '../core/check-report.ts';
import { redactMarkup, redactSecrets, withoutSecrets } from '../node/redact.ts';
import { errorMessage } from '../shared/utils.ts';
import type { CliContext } from './context.ts';
import { JSON_SCHEMA_VERSION } from './json.ts';
import { terminal } from './output.ts';

const MAX_NAME = 80;

/** Letters and digits of any language with `-` between them, fit for a file on every system. */
export const fileName = (text: string): string =>
    text
        // macOS writes an accent as a letter of its own.
        .normalize()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .slice(0, MAX_NAME)
        .trim()
        .replaceAll(' ', '-');

const readablePath = (url: string): string => {
    try {
        return decodeURIComponent(new URL(url).pathname);
    } catch {
        // `%` on its own is no error in an address.
        return new URL(url).pathname;
    }
};

/** `--name`, or the path of the page without its query and what looks like a key. */
export const pageName = (url: string, given: string | undefined): string => {
    const name = fileName(given ?? redactMarkup(readablePath(url)));

    if (given !== undefined && name === '') {
        throw new Error(`Invalid --name "${given}". Expected letters or digits`);
    }

    return name || 'index';
};

export interface AuditFile {
    name: string;
    data: Buffer;
}

/** What an audit found, for every form of the report. */
export interface AuditOutcome {
    ok: boolean;
    /** The fields of the JSON that belong to this audit. */
    details: object;
    cases: readonly CheckCase[];
    properties: Readonly<Record<string, string>>;
    /** Written with `--artifacts` only. */
    files?: readonly AuditFile[];
}

export interface AuditReportOptions {
    ctx: Pick<CliContext, 'values' | 'progress'>;
    subject: 'keyboard' | 'screen' | 'budget';
    /** Of the folder and the test suite. Runs with the same name replace each other's report. */
    name: string;
    /** `undefined`: a page on a phone, found later. */
    url?: string;
}

/** Only what a run before has written there under this name. */
const prepare = (dir: string): void => {
    fs.mkdirSync(dir, { recursive: true });
    for (const file of fs.readdirSync(dir)) {
        if (file === 'report.json' || file === 'junit.xml' || file.endsWith('.png')) {
            fs.rmSync(path.join(dir, file));
        }
    }
};

/**
 * Runs an audit and reports how it went, also when it throws: the error goes on to the entry point
 * then, which prints it. The exit code is 1 when a check has failed.
 */
export const reportAudit = async (
    { ctx: { values, progress }, subject, name, url }: AuditReportOptions,
    audit: () => Promise<AuditOutcome>,
): Promise<void> => {
    const dir = values.artifacts === undefined ? undefined : path.resolve(values.artifacts, name);
    const startedAt = new Date();
    const start = performance.now();

    const write = (outcome: AuditOutcome, error?: string): void => {
        const { ok, details, cases, properties, files = [] } = outcome;
        const report = {
            schemaVersion: JSON_SCHEMA_VERSION,
            command: 'audit',
            subject,
            name,
            ok,
            page: url === undefined ? null : withoutSecrets(url),
            /** Nothing was checked, and why. */
            error: error ?? null,
            ...details,
            files: dir === undefined ? [] : files.map((file) => file.name),
        };

        if (values.json) terminal.json(report);
        if (dir === undefined) return;

        for (const file of files) fs.writeFileSync(path.join(dir, file.name), file.data);
        fs.writeFileSync(path.join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
        fs.writeFileSync(
            path.join(dir, 'junit.xml'),
            junitXml({
                name,
                properties,
                cases,
                ...(error === undefined ? {} : { error }),
                startedAt,
                seconds: (performance.now() - start) / 1000,
            }),
        );
        progress(`Report: ${dir}`);
    };

    // At once: a run that is stopped must not leave the result of the one before.
    if (dir !== undefined) prepare(dir);

    let outcome: AuditOutcome;

    try {
        outcome = await audit();
    } catch (error) {
        const nothing = { ok: false, details: {}, cases: [], properties: {} };

        write(nothing, redactSecrets(errorMessage(error)));
        // The entry point ends the process at once.
        await terminal.flush();
        throw error;
    }
    write(outcome);
    if (!outcome.ok) process.exitCode = 1;
};
