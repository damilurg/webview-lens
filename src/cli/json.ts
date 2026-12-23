// `--json`: what doctor and vitals found, as one JSON document for scripts, CI and coding agents.
// Pure: a report in, a plain object out. The shape is public: adding a field is fine, renaming or
// removing one needs a new schemaVersion.

import type { DoctorCheck, DoctorReport, Platform } from '../node/drivers/types.ts';
import type { BudgetViolation, LabResult } from '../node/vitals-lab.ts';

export const JSON_SCHEMA_VERSION = 1;

export const JSON_COMMANDS: readonly string[] = ['doctor', 'vitals'];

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

export interface DoctorJson {
    schemaVersion: number;
    command: 'doctor';
    /** Every check passed. */
    ok: boolean;
    platform: Platform;
    checks: DoctorCheck[];
    targets: { id: string; type: string; url: string }[];
}

/** Some checks quote a page's address (an iPhone app on an old one): the same cut applies there. */
const cleanMessage = (message: string, targets: readonly { url: string }[]): string =>
    targets.reduce((text, { url }) => text.replaceAll(url, () => withoutSecrets(url)), message);

export const doctorJson = ({ platform, checks, targets }: DoctorReport): DoctorJson => ({
    schemaVersion: JSON_SCHEMA_VERSION,
    command: 'doctor',
    ok: checks.length > 0 && checks.every((check) => check.ok),
    platform,
    checks: checks.map(({ ok, message }) => ({ ok, message: cleanMessage(message, targets) })),
    targets: targets.map(({ id, type, url }) => ({ id, type, url: withoutSecrets(url) })),
});

export interface VitalsJson extends Pick<LabResult, 'origin' | 'device' | 'options' | 'rows'> {
    schemaVersion: number;
    command: 'vitals';
    /** No budget exceeded (true without --budget). */
    ok: boolean;
    violations: BudgetViolation[];
}

export const vitalsJson = (
    { origin, device, options, rows }: LabResult,
    violations: BudgetViolation[],
): VitalsJson => ({
    schemaVersion: JSON_SCHEMA_VERSION,
    command: 'vitals',
    ok: violations.length === 0,
    origin,
    device,
    options,
    rows,
    violations,
});
