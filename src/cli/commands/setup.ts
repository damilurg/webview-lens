// Setup commands: `doctor` (what blocks the connection), `cert` (iOS Root CA profile), `init`.

import { describeMissingAdb, findAdb, type FindAdbResult } from '../../node/adb.ts';
import { defaultCertDir, ensureRootCa } from '../../node/drivers/ios/certs.ts';
import { writeStarterConfig } from '../../node/config.ts';
import { detectLanAddresses } from '../../node/drivers/ios/network.ts';
import type { DoctorReport, Platform, PlatformSelection } from '../../node/drivers/types.ts';
import { renderQrTerminal } from '../../node/qr.ts';
import { diagnosticUrl } from '../../node/redact.ts';
import type { CliContext } from '../context.ts';
import { startAskingProxy } from '../ios-proxy.ts';
import { doctorDetails, doctorJson } from '../json.ts';
import { forever, registerCleanup, releaseForwardsOnExit } from '../runtime.ts';
import { requestLog, terminal } from '../output.ts';

/**
 * Whether the phone's page is out of reach: the exit code. On an iPhone whose page was found, what
 * can still fail concerns `dev` over Wi-Fi (no network address here, a page at another local one),
 * and `devtools` and logs work without that.
 */
export const isConnectionBlocked = (report: DoctorReport): boolean => {
    if (report.platform === 'ios' && report.targets.length > 0) return false;

    return !doctorJson(report).ok;
};

/**
 * Without --platform `doctor` checks one platform and says nothing about the other. When adb is
 * missing, that would hide why an Android phone is not seen, or send an iPhone's owner after adb.
 */
export const otherPlatformLine = (
    selection: PlatformSelection,
    checked: Platform,
    { adb, checked: places }: FindAdbResult,
): string | undefined => {
    if (selection !== 'auto' || adb) return undefined;
    if (checked === 'android') {
        return 'No iPhone was found either. To check for one: webview-lens doctor --platform ios';
    }

    return `Android was not checked, an iPhone does not need it. ${describeMissingAdb(places)}`;
};

const printReport = (report: DoctorReport): void => {
    const { checks, targets } = doctorDetails(report, (url) => diagnosticUrl(url, 'page'));

    for (const { ok, message } of checks) terminal.line(`${ok ? '✓' : '✗'} ${message}`);
    for (const { type, url } of targets) terminal.line(`    ${type} ${url}`);
};

export const doctor = async (
    ctx: CliContext,
    findAdbTool: () => FindAdbResult = findAdb,
): Promise<void> => {
    const driver = await ctx.selectDriver();
    const port = ctx.portFor(driver.platform);

    if (driver.platform === 'android') releaseForwardsOnExit(130);

    const report = await driver.doctor({ ...(port ? { port } : {}), ...ctx.targetOptions });
    const otherPlatform = otherPlatformLine(
        ctx.cfg.platform ?? 'auto',
        report.platform,
        findAdbTool(),
    );

    if (isConnectionBlocked(report)) process.exitCode = 1;
    if (ctx.values.json) terminal.json(doctorJson(report));
    if (!ctx.values.json) printReport(report);
    // Not a check, so not in the document: with --json it goes to stderr.
    if (otherPlatform) ctx.progress(otherPlatform);
};

export const cert = async (ctx: CliContext): Promise<void> => {
    const certDir = defaultCertDir();
    const proxy = await startAskingProxy({
        remote: ctx.remoteOrigin ?? 'https://webview-lens.local',
        local: 'http://127.0.0.1:3000',
        port: ctx.proxyPort,
        logger: requestLog,
        ca: ensureRootCa(certDir),
    });

    registerCleanup(() => {
        void proxy.close();
    });

    const lanIp = detectLanAddresses()[0] ?? 'localhost';
    const profileUrl = `http://${lanIp}:${proxy.port}/webview-lens.mobileconfig`;

    terminal.line(`Root CA stored in: ${certDir}`);
    terminal.line(`Open on your iPhone in Safari: http://${lanIp}:${proxy.port}/`);
    terminal.line(`Direct profile URL:            ${profileUrl}`);
    terminal.line('');
    terminal.line(renderQrTerminal(profileUrl));
    terminal.line('');
    terminal.line(
        'After installing, enable trust in: Settings → General → About → Certificate Trust Settings. Ctrl+C exits.',
    );

    return forever();
};

export const init = async ({ values }: CliContext): Promise<void> => {
    const written = writeStarterConfig({
        ...(values.config ? { configPath: values.config } : {}),
        force: values.force,
        ...(values.remote ? { remote: values.remote } : {}),
        ...(values.app ? { app: values.app } : {}),
    });

    terminal.line(`Created ${written}`);
    terminal.line('Next steps:');
    terminal.line('  1. npx webview-lens doctor');
    terminal.line('  2. npx webview-lens dev');
};
