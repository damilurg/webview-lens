// A page measured on a phone, for `vitals` and `reproduce`: finds the page of the app, opens the paths on its
// origin and leaves no port forward behind.

import type { DeviceDriver } from '../node/drivers/types.ts';
import { type LabResult, measureVitals } from '../node/vitals-lab.ts';
import { isHttpUrl } from '../shared/utils.ts';
import type { CliContext } from './context.ts';
import { ensureIosProxy, logAdbPath, releaseForwardsOnExit } from './runtime.ts';

export const measureOnPhone = async (
    ctx: CliContext,
    {
        driver,
        paths,
        marks = [],
    }: { driver: DeviceDriver; paths: readonly string[]; marks?: readonly string[] },
): Promise<LabResult> => {
    const { cfg, values, progress } = ctx;
    const devtoolsPort = ctx.portFor(driver.platform);

    if (driver.platform === 'android') {
        logAdbPath(progress);
        // An interrupted run is not a pass for CI.
        releaseForwardsOnExit(130);
    }
    if (driver.platform === 'ios') await ensureIosProxy(progress);

    return measureVitals({
        driver,
        log: progress,
        ...(devtoolsPort ? { devtoolsPort } : {}),
        paths,
        runs: Number(values.runs),
        cold: values.cold,
        interact: Number(values.interact),
        throttle: cfg.throttle ?? 'none',
        cpu: cfg.cpu ?? 1,
        marks,
        wait: ctx.targetOptions,
        isTarget: (page) =>
            page.type === 'page' &&
            isHttpUrl(page.url) &&
            (!cfg.match || page.url.includes(cfg.match)),
    });
};
