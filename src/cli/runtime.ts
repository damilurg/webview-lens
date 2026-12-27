// What the long-running commands share: cleanup on exit, the "wait for a page, stream its logs,
// wait again" loop, and the helpers around adb and ios_webkit_debug_proxy.

import { fileURLToPath } from 'node:url';

import { createSession, type SessionDevice, type SessionOptions } from '../core/session.ts';
import { pause, type Scope } from '../core/scope.ts';
import { releaseForwards, resolveAdb } from '../node/adb.ts';
import { cancelAdbCalls } from '../node/adb-async.ts';
import type { ProjectConfig } from '../node/config.ts';
import type { InspectorPort, PageFollower } from '../node/drivers/ports.ts';
import type { InspectableTarget } from '../node/drivers/types.ts';
import { defaultSpawnIwdp, ensureIwdp } from '../node/drivers/ios/iwdp.ts';
import { readPackageJson } from '../node/fs-utils.ts';
import { createLogger } from '../node/logger.ts';
import { fromGitBashPath } from '../node/paths.ts';
import { str } from '../shared/decode.ts';
import { errorMessage } from '../shared/utils.ts';
import { pageLog, terminal } from './output.ts';

const sessionLog = createLogger('session');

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

/** What a session says of itself, for --verbose. */
export const sessionReports: Required<
    Pick<SessionOptions<SessionDevice, unknown>, 'onChange' | 'onReleaseError'>
> = {
    onReleaseError: (error) => sessionLog.warn(`release failed: ${errorMessage(error)}`),
    onChange: ({ status, failures }) => sessionLog.debug(status, { failures }),
};

/** Runs a session (see createSession) until the command ends, which closes it. */
export const runSession = <Device extends SessionDevice, Page>(
    steps: SessionOptions<Device, Page>,
): Promise<void> => {
    const session = createSession({
        onAttachError: (error) => terminal.error(errorMessage(error)),
        ...sessionReports,
        ...steps,
    });

    registerCleanup(() => {
        void session.close();
    });
    // Its end is in `finished`.
    void session.connect().catch(() => undefined);

    return session.finished;
};

/** Attaching for logs and measurements only: the page has nothing to load meanwhile. */
export const ATTACH_TIMEOUT_MS = 15_000;

export interface TelemetryLoopOptions {
    pages: PageFollower;
    /** What it opens is handed over to `scope`. */
    attach: (target: InspectableTarget, scope: Scope) => Promise<{ closed: Promise<void> }>;
    streamLogs: boolean;
    onTarget?: (target: InspectableTarget) => void;
    idleDelayMs?: number;
}

/** The logs of a page through its provider's session, which `scope` closes. */
export const attachLogs = async (
    inspector: Pick<InspectorPort, 'inspect'>,
    target: InspectableTarget,
    { own }: Scope,
): Promise<{ closed: Promise<void> }> => {
    const session = await inspector.inspect(target);

    // First of all: a page on iOS takes one inspector, and one left open keeps the next one out.
    own(session.close);
    own(await session.attachTelemetry(pageLog));

    return { closed: session.closed };
};

/** Waits for a page, streams its logs until it closes, then waits for the next one of that phone. */
export const runTelemetryLoop = ({
    pages,
    attach,
    streamLogs,
    onTarget,
    idleDelayMs = 5000,
}: TelemetryLoopOptions): Promise<void> =>
    runSession({
        findDevice: pages.findDevice,
        findPage: pages.findPage,
        attach: async (target, scope) => {
            onTarget?.(target);
            if (!streamLogs) return { ended: pause(idleDelayMs, scope.signal) };

            const { closed } = await attach(target, scope);

            terminal.line(`Live logs attached to ${target.url}`);

            return { ended: closed };
        },
        attachTimeoutMs: ATTACH_TIMEOUT_MS,
    });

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

/**
 * iOS: every command that talks to the page needs ios_webkit_debug_proxy; start it if it is down.
 * `own`: who stops it. Default: the end of the command.
 */
export const ensureIosProxy = async (
    log: (line: string) => void = terminal.line,
    own: (stop: () => void) => void = registerCleanup,
): Promise<void> => {
    await ensureIwdp({
        log,
        // At once: the command may be stopped before the proxy answers.
        spawnIwdp: (bin, args) => {
            const started = defaultSpawnIwdp(bin, args);

            own(started.stop);

            return started;
        },
    });
};
