// `audit [url] --budget lcp=2500`: whether the page shows itself in time in WebKit on this computer.

import { findProfile } from '../core/device-profile.ts';
import { auditBudget, type BudgetCheck } from '../node/budget-audit.ts';
import { parseBudgetSpec } from '../node/mark-budgets.ts';
import { withoutSecrets } from '../node/redact.ts';
import { collectorFor } from '../node/vitals-lab.ts';
import { describeLab, withLab } from './audit-lab.ts';
import { pageName, reportAudit } from './audit-report.ts';
import type { CliContext } from './context.ts';
import { DEFAULT_DEVICE, openingOf } from './lab-page.ts';
import { describeStart, networkProperty } from './lab-setup.ts';

const MARKS: Readonly<Record<BudgetCheck['status'], string>> = {
    pass: '✓',
    fail: '✗',
    'n/a': '–',
};

const describeCheck = ({ metric, status, detail }: BudgetCheck): string =>
    `  ${MARKS[status]} ${metric}: ${status === 'n/a' ? 'n/a, ' : ''}${detail}`;

/** `vitals` has them, and here they would be a promise that is not kept. */
const refuseForeign = ({ cpu, interact }: CliContext['values']): void => {
    if (cpu !== undefined) {
        throw new Error(
            '--cpu is not supported here: WebKit cannot be slowed down. Measure on a phone with `vitals`',
        );
    }
    if (Number(interact) > 0) {
        throw new Error(
            '--interact is not supported here: nobody taps in a page without a window. Measure on a phone with `vitals`',
        );
    }
};

export const auditSpeed = async (
    ctx: CliContext,
    spec: string,
    address: string | undefined,
): Promise<void> => {
    const { values, cfg, progress } = ctx;

    refuseForeign(values);

    const { metrics, marks } = parseBudgetSpec(spec);
    const initScripts = [collectorFor([...marks.keys()])];
    const opening = openingOf(address, ctx);
    const profile = findProfile(values.device ?? DEFAULT_DEVICE);
    const throttle = cfg.throttle ?? 'none';
    const runs = Number(values.runs);
    const page = pageName(opening.url, values.name);
    const name = ['budget', page, throttle !== 'none' && throttle, profile.name]
        .filter(Boolean)
        .join('-');

    if (Object.keys(metrics).length === 0 && marks.size === 0) {
        throw new Error('Expected --budget with a metric and its limit, such as lcp=2500');
    }

    return reportAudit({ ctx, subject: 'budget', name, url: opening.url }, () =>
        withLab(opening, { ctx, profile, throttle, initScripts }, async (work) => {
            const lab = describeLab(profile, work.lab);
            const network = throttle === 'none' ? '' : `, ${throttle} simulated`;

            progress(`Measuring first visits × ${runs}${network}`);
            if (cfg.cpu !== undefined && cfg.cpu > 1) {
                progress(
                    `"cpu": ${cfg.cpu} of the config is for a phone: nothing is slowed down here`,
                );
            }

            const { ok, row, checks } = await auditBudget({
                url: opening.url,
                open: work.open,
                budgets: metrics,
                marks,
                runs,
                log: progress,
                signal: work.signal,
            });

            checks.forEach((check) => progress(describeCheck(check)));
            progress(
                `Result: ${checks.filter(({ status }) => status === 'fail').length} over budget (✗). It is the speed of this computer, not of an iPhone: measure there with \`vitals\``,
            );

            return {
                ok,
                details: {
                    lab,
                    setup: describeStart({ throttle, setup: undefined }),
                    options: { runs, cold: true },
                    row: { ...row, path: new URL(withoutSecrets(opening.url)).pathname },
                    checks,
                },
                cases: checks.map(({ metric, status, detail }) => ({
                    of: page,
                    name: metric,
                    status,
                    detail,
                })),
                properties: { ...lab, ...networkProperty({ throttle, setup: undefined }) },
            };
        }),
    );
};
