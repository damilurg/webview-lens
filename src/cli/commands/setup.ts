// Setup commands: `doctor` (what blocks the connection), `cert` (iOS Root CA profile), `init`.

import { describeMissingAdb, findAdb, type FindAdbResult } from '../../node/adb.ts';
import { defaultCertDir, listRootCas, removeRootCas } from '../../node/drivers/ios/certs.ts';
import { writeStarterConfig } from '../../node/config.ts';
import { detectLanAddresses } from '../../node/drivers/ios/network.ts';
import type { DoctorReport, Platform, PlatformSelection } from '../../node/drivers/types.ts';
import { renderQrTerminal } from '../../node/qr.ts';
import { diagnosticUrl } from '../../node/redact.ts';
import { unbracketHost } from '../../shared/utils.ts';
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

/** `cert remove`: the certificate of one stand, or with --all of every one, and its key off this computer. */
const removeCert = ({ remoteOrigin, values }: CliContext, dir: string): void => {
    if (!values.all && !remoteOrigin) {
        const names = listRootCas(dir);

        throw new Error(
            `Which certificate? cert remove --remote <https://stand.example.com>, or --all. On this computer: ${names.join(', ') || 'none'}`,
        );
    }

    const removed = removeRootCas({
        dir,
        ...(values.all || !remoteOrigin
            ? {}
            : { host: unbracketHost(new URL(remoteOrigin).hostname) }),
    });

    if (removed.length === 0) {
        terminal.line(`Nothing to remove in ${dir}`);

        return;
    }
    terminal.line(`Removed from this computer, with the key: ${removed.join(', ')}`);
    terminal.line(
        'The iPhone keeps its profile until you remove it there: Settings → General → VPN & Device Management → the profile with that name → Remove Profile.',
    );
};

export const cert = async (ctx: CliContext, certDir = defaultCertDir()): Promise<void> => {
    const [action] = ctx.args;

    if (action === 'remove') {
        removeCert(ctx, certDir);

        return;
    }
    if (action !== undefined) throw new Error(`Unknown: cert ${action}. There is cert remove`);
    if (!ctx.remoteOrigin) {
        throw new Error(
            'The certificate is made for one stand: cert --remote <https://stand.example.com>, or "remote" in webview-lens.config.json',
        );
    }

    const proxy = await startAskingProxy({
        remote: ctx.remoteOrigin,
        local: 'http://127.0.0.1:3000',
        port: ctx.proxyPort,
        logger: requestLog,
        certDir,
    });

    registerCleanup(() => {
        void proxy.close();
    });

    const lanIp = detectLanAddresses()[0] ?? 'localhost';
    const profileUrl = `http://${lanIp}:${proxy.port}/webview-lens.mobileconfig`;

    terminal.line(`The certificate for ${ctx.remoteOrigin} and its key are in: ${certDir}`);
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
