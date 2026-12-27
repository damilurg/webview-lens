// `--json`: what doctor, vitals, devices, audit, rum and reproduce found, as one JSON document for scripts, CI
// and coding agents.
// Pure: a report in, a plain object out. The shape is public: adding a field is fine, renaming or
// removing one needs a new schemaVersion.

import type { DeviceListReport } from '../node/device-list.ts';
import type { DoctorCheck, DoctorReport, Platform } from '../node/drivers/types.ts';
import type { MarkCheck } from '../node/mark-budgets.ts';
import { withoutSecrets } from '../node/redact.ts';
import type { BudgetViolation, LabResult, UnmeasuredBudget } from '../node/vitals-lab.ts';

export { withoutSecrets };

export const JSON_SCHEMA_VERSION = 1;

export const JSON_COMMANDS: readonly string[] = [
    'doctor',
    'vitals',
    'devices',
    'audit',
    'rum',
    'reproduce',
];

export interface DoctorJson {
    schemaVersion: number;
    command: 'doctor';
    /** Every check passed. */
    ok: boolean;
    platform: Platform;
    checks: DoctorCheck[];
    targets: { id: string; type: string; url: string }[];
}

/** A check can quote a target address. Replace the longest first when two share a prefix. */
export const doctorDetails = (
    { checks, targets }: DoctorReport,
    display: (url: string) => string,
) => {
    const addresses = targets
        .map(({ url }) => url)
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);
    const cleanMessage = (message: string) =>
        addresses.reduce((text, url) => text.replaceAll(url, () => display(url)), message);

    return {
        checks: checks.map(({ ok, message }) => ({ ok, message: cleanMessage(message) })),
        targets: targets.map(({ id, type, url }) => ({ id, type, url: display(url) })),
    };
};

export const doctorJson = (report: DoctorReport): DoctorJson => ({
    schemaVersion: JSON_SCHEMA_VERSION,
    command: 'doctor',
    ok: report.checks.length > 0 && report.checks.every((check) => check.ok),
    platform: report.platform,
    ...doctorDetails(report, withoutSecrets),
});

/** The budget of a mark on one screen. */
export interface ScreenMarkCheck extends MarkCheck {
    path: string;
}

export interface VitalsJson extends Pick<LabResult, 'origin' | 'device' | 'options' | 'rows'> {
    schemaVersion: number;
    command: 'vitals';
    /** No budget exceeded, and everything that the budget names was measured (true without --budget). */
    ok: boolean;
    /** Web Vitals over their budget. */
    violations: BudgetViolation[];
    /** Web Vitals of the budget without a value on this phone. Only when there are any. */
    notMeasured?: readonly UnmeasuredBudget[];
    /** Every mark of the budget, passed or not. Only when the budget has one. */
    markChecks?: readonly ScreenMarkCheck[];
}

export const vitalsJson = (
    { origin, device, options, rows }: LabResult,
    violations: BudgetViolation[],
    {
        notMeasured = [],
        markChecks = [],
    }: Partial<Pick<VitalsJson, 'notMeasured' | 'markChecks'>> = {},
): VitalsJson => ({
    schemaVersion: JSON_SCHEMA_VERSION,
    command: 'vitals',
    ok:
        violations.length === 0 &&
        notMeasured.length === 0 &&
        markChecks.every(({ status }) => status === 'pass'),
    origin,
    device,
    options,
    rows,
    violations,
    ...(notMeasured.length > 0 ? { notMeasured } : {}),
    ...(markChecks.length > 0 ? { markChecks } : {}),
});

export interface DevicesJson extends DeviceListReport {
    schemaVersion: number;
    command: 'devices';
    /** At least one phone is ready for the other commands. */
    ok: boolean;
}

export const devicesJson = ({ devices, problems }: DeviceListReport): DevicesJson => ({
    schemaVersion: JSON_SCHEMA_VERSION,
    command: 'devices',
    ok: devices.some(({ ready }) => ready),
    devices,
    problems,
});
