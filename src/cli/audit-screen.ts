// `audit screen`: which kept picture belongs to the page, and what the comparison with it means.

import fs from 'node:fs';
import path from 'node:path';

import { findProfile } from '../core/device-profile.ts';
import type { Picture } from '../core/picture.ts';
import { decodePng } from '../node/png.ts';
import { redactSecrets } from '../node/redact.ts';
import { auditScreen, type ScreenAudit } from '../node/screen-audit.ts';
import { errorMessage } from '../shared/utils.ts';
import { describeLab, inLab } from './audit-lab.ts';
import { type AuditFile, fileName, pageName, reportAudit } from './audit-report.ts';
import type { CliContext } from './context.ts';
import { DEFAULT_DEVICE, openingOf } from './lab-page.ts';
import { labStartOf } from './lab-setup.ts';

const DEFAULT_BASELINE = 'webview-lens-baseline';

/** `0.5`: half a percent of the pixels. */
const allowedShareOf = (given: string | undefined): number => {
    const percent = Number(given ?? '0');

    if (given?.trim() === '' || !(percent >= 0 && percent < 100)) {
        throw new Error(
            `Invalid --max-diff "${given}". Expected percent of the pixels, from 0 to below 100`,
        );
    }

    return percent / 100;
};

/** Says which file: with Git LFS it may be a line of text where the job did not fetch it. */
const readKept = (file: string): { data: Buffer; picture: Picture } => {
    const data = fs.readFileSync(file);

    try {
        return { data, picture: decodePng(data) };
    } catch (error) {
        throw new Error(`${file}: ${errorMessage(error)}`, { cause: error });
    }
};

/** The kept pictures of the same page, for other systems, engines and devices. */
const othersOf = (dir: string, name: string): string[] => {
    try {
        return fs
            .readdirSync(dir)
            .filter((file) => file.startsWith(`${name}.`) && file.endsWith('.png'));
    } catch {
        return [];
    }
};

const describeSize = ({ width, height }: ScreenAudit['size']): string => `${width}x${height}`;

const describeChange = ({ size, expectedSize, difference }: ScreenAudit): string => {
    if (!difference || !expectedSize) return 'there is nothing to compare with';
    if (describeSize(size) !== describeSize(expectedSize)) {
        return `it is ${describeSize(size)} px, and was ${describeSize(expectedSize)}`;
    }

    const { pixels, share, area } = difference;
    const where = area
        ? `, all in ${area.width}x${area.height} px at ${area.x},${area.y} from the top left`
        : '';

    // A share that is not 0 never reads as 0.
    return `${pixels} px differ (${Math.max(share * 100, 0.01).toFixed(2)} %)${where}`;
};

type ScreenStatus = Exclude<ScreenAudit['status'], 'new'> | 'updated' | 'no-baseline';

const statusOf = ({ status }: ScreenAudit, isUpdate: boolean): ScreenStatus => {
    if (status !== 'new') return status;

    return isUpdate ? 'updated' : 'no-baseline';
};

interface Compared {
    found: ScreenAudit;
    dir: string;
    /** Of the page, the same for every system. */
    name: string;
    /** Of the kept picture. */
    file: string;
    expected: Buffer | undefined;
}

const DESCRIBE: Readonly<Record<ScreenStatus, (compared: Compared) => string>> = {
    same: ({ dir, file }) => `The page looks as in ${path.join(dir, file)}`,
    changed: ({ found, dir, file }) =>
        `The page does not look as in ${path.join(dir, file)}: ${describeChange(found)}`,
    updated: ({ dir, file }) => `Kept as ${path.join(dir, file)}: look at it before you commit it`,
    'no-baseline': ({ dir, name, file }) => {
        const others = othersOf(dir, name).filter((other) => other !== file);
        const hint =
            others.length > 0
                ? ` (there is ${others.join(', ')}: another system, engine or device draws differently)`
                : '';

        return `There is no ${path.join(dir, file)}, so nothing was compared${hint}. Keep one with --update-baseline, or copy it from the --artifacts of this run`;
    },
};

const filesOf = (status: ScreenStatus, { found, file, expected }: Compared): AuditFile[] => {
    // Under the name it has to have, so that it only needs to be copied.
    if (status === 'no-baseline') return [{ name: file, data: found.picture }];
    if (status !== 'changed') return [];

    return [
        { name: 'actual.png', data: found.picture },
        ...(expected ? [{ name: 'expected.png', data: expected }] : []),
        ...(found.drawn ? [{ name: 'difference.png', data: found.drawn }] : []),
    ];
};

export const auditPicture = async (ctx: CliContext, address: string | undefined): Promise<void> => {
    const { values, progress } = ctx;
    const { element } = values;
    const opening = openingOf(address, ctx);
    const profile = findProfile(values.device ?? DEFAULT_DEVICE);
    const allowedShare = allowedShareOf(values['max-diff']);
    const start = labStartOf(ctx);
    const isUpdate = values['update-baseline'] ?? false;
    const dir = values.baseline ?? DEFAULT_BASELINE;
    const page = pageName(opening.url, values.name);
    // A page in another state looks different, so it has a picture of its own.
    const parts = values.name === undefined ? [fileName(element ?? ''), start.state] : [];
    const name = [page, ...parts].filter(Boolean).join('-');
    const report = {
        ctx,
        subject: 'screen',
        name: `screen-${name}-${profile.name}`,
        url: opening.url,
    } as const;

    return reportAudit(report, () =>
        inLab(opening, {
            ctx,
            profile,
            start,
            look: async (opened, engine, signal) => {
                const lab = describeLab(profile, engine);
                // Engines and the fonts of a system draw differently, so each has a picture of its own.
                const file = `${name}.${lab.device}.${lab.os}.webkit-${lab.webkit}.png`;
                const kept = path.join(dir, file);
                const expected = !isUpdate && fs.existsSync(kept) ? readKept(kept) : undefined;
                const found = await auditScreen({
                    page: opened,
                    ...(element === undefined ? {} : { element }),
                    ...(expected ? { expected: expected.picture } : {}),
                    allowedShare,
                    signal,
                });

                return { found, lab, file, kept, expected: expected?.data };
            },
            tell: ({ found, lab, file, kept, expected }) => {
                const status = statusOf(found, isUpdate);
                const compared = { found, dir, name, file, expected };
                const detail = DESCRIBE[status](compared);
                const files = filesOf(status, compared);
                const ok = status === 'same' || status === 'updated';

                if (status === 'updated') {
                    fs.mkdirSync(dir, { recursive: true });
                    fs.writeFileSync(kept, found.picture);
                }
                progress(`${ok ? '✓' : '✗'} ${detail}`);
                if (status === 'changed' && values.artifacts === undefined) {
                    progress('Add --artifacts <dir> to see what is different');
                }
                progress(
                    'The same look here is not the same look on an iPhone: check that on a phone',
                );

                return {
                    ok,
                    details: {
                        lab,
                        element: element ?? null,
                        status,
                        baseline: kept.split(path.sep).join('/'),
                        size: found.size,
                        expectedSize: found.expectedSize ?? null,
                        difference: found.difference ?? null,
                        allowedShare,
                    },
                    cases: [
                        {
                            of: name,
                            name: 'screen',
                            status: ok ? 'pass' : 'fail',
                            detail: redactSecrets(detail),
                            files: files.map((picture) => picture.name),
                        },
                    ],
                    properties: lab,
                    files,
                };
            },
        }),
    );
};
