// `webview-lens vitals`: lab Web Vitals from the phone, a Markdown report and CI budgets.

import fs from 'node:fs';
import path from 'node:path';

import { judgeMarks, parseBudgetSpec } from '../../node/mark-budgets.ts';
import { fromGitBashPath } from '../../node/paths.ts';
import { checkBudgets, findUnmeasured, formatMetric, toMarkdown } from '../../node/vitals-lab.ts';
import { METRIC_NAMES } from '../../shared/thresholds.ts';
import type { CliContext } from '../context.ts';
import { vitalsJson } from '../json.ts';
import { terminal } from '../output.ts';
import { measureOnPhone } from '../phone-lab.ts';

const lineOf = ({ path: screen, metric, detail }: Record<'path' | 'metric' | 'detail', string>) =>
    `${screen} ${metric}: ${detail}`;

export const vitals = async (ctx: CliContext): Promise<void> => {
    const { cfg, values } = ctx;
    const cpu = cfg.cpu ?? 1;

    if (!Number.isFinite(cpu) || cpu < 1) {
        throw new Error(`Invalid --cpu "${cpu}". Expected a number >= 1`);
    }

    const budgets = cfg.budget ? parseBudgetSpec(cfg.budget) : undefined;
    const paths = ctx.args.length > 0 ? ctx.args.map(fromGitBashPath) : ['/'];
    const notPath = paths.find((pagePath) => !pagePath.startsWith('/'));

    // Paths are measured on the origin of the page the app has open.
    if (notPath !== undefined) {
        throw new Error(
            `vitals takes paths such as / or /orders, not "${notPath}". The origin is the page the app has open.`,
        );
    }
    const driver = await ctx.selectDriver();
    const result = await measureOnPhone(ctx, {
        driver,
        paths,
        ...(budgets ? { marks: [...budgets.marks.keys()] } : {}),
    });

    fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    fs.writeFileSync(values.out, toMarkdown(result));

    const violations = budgets ? checkBudgets(result, budgets.metrics) : [];
    const markChecks = result.rows.flatMap(({ path: screen, markTimes }) =>
        judgeMarks(markTimes, budgets?.marks ?? new Map()).map((check) => ({
            path: screen,
            ...check,
        })),
    );
    const notMeasured = budgets ? findUnmeasured(result, budgets.metrics) : [];
    const report = vitalsJson(result, violations, { notMeasured, markChecks });

    if (!report.ok) process.exitCode = 1;
    if (values.json) return terminal.json(report);

    terminal.table(
        Object.fromEntries(
            result.rows.map((row) => [
                row.path,
                Object.fromEntries(METRIC_NAMES.map((m) => [m, formatMetric(m, row[m])])),
            ]),
        ),
    );
    terminal.line(`Report: ${path.resolve(values.out)}`);

    if (!budgets) return;
    for (const check of markChecks) {
        if (check.status === 'pass') terminal.line(`  ✓ ${lineOf(check)}`);
    }
    if (report.ok) {
        terminal.line('✓ All performance budgets passed');

        return;
    }

    const failed = markChecks.filter(({ status }) => status === 'fail');
    const over = [
        ...violations.map(
            (v) =>
                `${v.path} ${v.metric}: ${formatMetric(v.metric, v.actual)} > ${formatMetric(v.metric, v.limit)}`,
        ),
        ...failed.filter(({ value }) => value !== null).map(lineOf),
    ];
    const missing = [...notMeasured, ...failed.filter(({ value }) => value === null)].map(lineOf);

    if (over.length > 0) terminal.error('Performance budget exceeded:');
    over.forEach((line) => terminal.error(`  ✗ ${line}`));
    if (missing.length > 0) terminal.error('Not measured, so the budget has not passed:');
    missing.forEach((line) => terminal.error(`  ✗ ${line}`));
};
