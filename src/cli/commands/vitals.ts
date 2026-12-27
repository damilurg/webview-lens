// `webview-lens vitals`: lab Web Vitals from the phone, a Markdown report and CI budgets.

import fs from 'node:fs';
import path from 'node:path';

import { judgeMarks, parseBudgetSpec } from '../../node/mark-budgets.ts';
import { fromGitBashPath } from '../../node/paths.ts';
import { checkBudgets, formatMetric, measureVitals, toMarkdown } from '../../node/vitals-lab.ts';
import { METRIC_NAMES } from '../../shared/thresholds.ts';
import type { CliContext } from '../context.ts';
import { vitalsJson } from '../json.ts';
import { ensureIosProxy, logAdbPath, releaseForwardsOnExit } from '../runtime.ts';
import { terminal } from '../output.ts';
import { isHttpUrl } from '../../shared/utils.ts';

export const vitals = async (ctx: CliContext): Promise<void> => {
    const { cfg, values } = ctx;
    const throttle = cfg.throttle ?? 'none';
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
    const devtoolsPort = ctx.portFor(driver.platform);

    if (driver.platform === 'android') {
        logAdbPath(ctx.progress);
        // An interrupted run is not a pass for CI.
        releaseForwardsOnExit(130);
    }
    if (driver.platform === 'ios') await ensureIosProxy(ctx.progress);

    const result = await measureVitals({
        driver,
        log: ctx.progress,
        ...(devtoolsPort ? { devtoolsPort } : {}),
        paths,
        runs: Number(values.runs),
        cold: values.cold,
        interact: Number(values.interact),
        throttle,
        cpu,
        ...(budgets ? { marks: [...budgets.marks.keys()] } : {}),
        wait: ctx.targetOptions,
        isTarget: (page) =>
            page.type === 'page' &&
            isHttpUrl(page.url) &&
            (!cfg.match || page.url.includes(cfg.match)),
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
    const isKept = violations.length === 0 && markChecks.every(({ status }) => status === 'pass');

    if (!isKept) process.exitCode = 1;
    if (values.json) return terminal.json(vitalsJson(result, violations, markChecks));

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
    for (const { path: screen, metric, status, detail } of markChecks) {
        if (status === 'pass') terminal.line(`  ✓ ${screen} ${metric}: ${detail}`);
    }
    if (isKept) {
        terminal.line('✓ All performance budgets passed');

        return;
    }

    terminal.error('Performance budget exceeded:');
    for (const v of violations) {
        terminal.error(
            `  ✗ ${v.path} ${v.metric}: ${formatMetric(v.metric, v.actual)} > ${formatMetric(v.metric, v.limit)}`,
        );
    }
    for (const { path: screen, metric, status, detail } of markChecks) {
        if (status === 'fail') terminal.error(`  ✗ ${screen} ${metric}: ${detail}`);
    }
};
