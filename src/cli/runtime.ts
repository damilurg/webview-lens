// What the long-running commands share: cleanup on exit, the "wait for a page, stream its logs,
// wait again" loop, and the helpers around adb and ios_webkit_debug_proxy.

import { fileURLToPath } from 'node:url';

import { releaseForwards, resolveAdb } from '../node/adb.ts';
import { cancelAdbCalls } from '../node/adb-async.ts';
import type { ProjectConfig } from '../node/config.ts';
import { ensureIwdp } from '../node/drivers/ios/iwdp.ts';
import { readPackageJson } from '../node/fs-utils.ts';
import { fromGitBashPath } from '../node/paths.ts';
import { str } from '../shared/decode.ts';
import { errorMessage, sleep } from '../shared/utils.ts';
import { terminal } from './output.ts';

/** Runs `cleanup` once on exit, Ctrl+C or SIGTERM. `interruptCode`: the exit code of the last two. */
export const registerCleanup = (cleanup: () => void, interruptCode = 0): void => {
    let cleaned = false;
    const runOnce = () => {
        if (cleaned) return;
        cleaned = true;
        cancelAdbCalls();
        cleanup();
    };

    process.on('exit', runOnce);
    process.on('SIGINT', () => {
        runOnce();
        process.exit(interruptCode);
    });
    process.on('SIGTERM', () => {
        runOnce();
        process.exit(interruptCode);
    });
};

/** The installed version. dist/cli/ and src/cli/ both sit two levels below package.json. */
export const installedVersion = (): string | undefined =>
    str(readPackageJson(fileURLToPath(new URL('../..', import.meta.url)))?.version);

/** Keeps a command alive until Ctrl+C. */
export const forever = (): Promise<never> => new Promise<never>(() => undefined);

/** --remote-base, --local-base and --bypass as override options (Git Bash paths undone). */
export const basePathOptions = (cfg: ProjectConfig) => ({
    ...(cfg.remoteBase ? { remoteBase: fromGitBashPath(cfg.remoteBase) } : {}),
    ...(cfg.localBase ? { localBase: fromGitBashPath(cfg.localBase) } : {}),
    ...(cfg.bypass ? { bypassPrefixes: cfg.bypass.map(fromGitBashPath) } : {}),
});

export interface TelemetryLoopOptions<T extends { url: string; title?: string }> {
    waitTarget: () => Promise<T>;
    attach: (target: T) => Promise<{ closed: Promise<void>; detach: () => void }>;
    streamLogs: boolean;
    onTarget?: (target: T) => void;
    idleDelayMs?: number;
}

/** Waits for a page, streams its logs until it closes, then waits for the next one. */
export const runTelemetryLoop = async <T extends { url: string; title?: string }>({
    waitTarget,
    attach,
    streamLogs,
    onTarget,
    idleDelayMs = 5000,
}: TelemetryLoopOptions<T>): Promise<never> => {
    for (;;) {
        const target = await waitTarget();

        onTarget?.(target);
        if (!streamLogs) {
            await sleep(idleDelayMs);
            continue;
        }
        try {
            const { closed, detach } = await attach(target);

            terminal.line(`Live logs attached to ${target.url}`);
            await closed;
            detach();
        } catch (error) {
            terminal.error(errorMessage(error));
            await sleep(2000);
        }
    }
};

/** Frees the ports forwarded to the phone when the command ends. */
export const releaseForwardsOnExit = (interruptCode?: number): void =>
    registerCleanup(releaseForwards, interruptCode);

export const logAdbPath = (log: (line: string) => void = terminal.line): void => {
    try {
        // Driver selection may have resolved adb already, so print the path rather than rely on
        // resolveAdb's first-time callback.
        log(`adb: ${resolveAdb()}`);
    } catch {
        // waitForPage prints where it looked.
    }
};

/** iOS: every command that talks to the page needs ios_webkit_debug_proxy; start it if it is down. */
export const ensureIosProxy = async (
    log: (line: string) => void = terminal.line,
): Promise<void> => {
    const iwdpProc = await ensureIwdp({ log });

    if (iwdpProc) registerCleanup(iwdpProc.stop);
};
