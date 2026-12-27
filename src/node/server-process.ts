// The local server for `webview-lens dev`: the one already running, or one started from a command.

import { type ChildProcess, spawn } from 'node:child_process';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

import { killProcessTree } from './fs-utils.ts';
import { createLogger } from './logger.ts';

const probe = async (
    url: string,
    fetchImpl: typeof fetch,
    startup?: AbortSignal,
): Promise<boolean> => {
    const timeout = AbortSignal.timeout(5000);
    const signal = startup ? AbortSignal.any([startup, timeout]) : timeout;

    try {
        await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal });

        return true;
    } catch {
        // A server that accepts but never answers (stuck compile, half-open port) counts as down.
        startup?.throwIfAborted();

        return false;
    }
};

export const isServerUp = (url: string): Promise<boolean> => probe(url, fetch);

export interface StartedServer {
    process: ChildProcess;
    stop(): void;
}

const serverLog = createLogger('server');

/** Runs a shell command, prefixing its output; `stop` kills the whole process tree. */
export const spawnServer = (
    command: string,
    {
        prefix = '[server]',
        log = serverLog.info,
    }: { prefix?: string; log?: (line: string) => void } = {},
): StartedServer => {
    const child = spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });

    for (const stream of [child.stdout, child.stderr]) {
        readline.createInterface({ input: stream }).on('line', (line) => log(`${prefix} ${line}`));
    }
    child.on('error', () => log(`${prefix} failed to start`));
    child.on('exit', (code, signal) => log(`${prefix} stopped (${signal ?? `code ${code}`})`));

    return {
        process: child,
        stop: () => killProcessTree(child),
    };
};

export interface EnsureServerOptions {
    /** Command that starts the server when it does not answer, such as `npm run dev -- -p 3000`. */
    command?: string;
    log?: (line: string) => void;
}

export interface WaitForServerOptions extends EnsureServerOptions {
    /** The server that was started, at once: it must not outlive a command that is stopped meanwhile. */
    onStart?: (server: StartedServer) => void;
    /** Ends the wait with the signal's reason; the server is for the owner to stop. */
    signal?: AbortSignal;
}

interface StartupDeps {
    start?: typeof spawnServer;
    fetchImpl?: typeof fetch;
}

/** ensureServer for the commands, which stop what they started. */
export const waitForServer = async (
    url: string,
    { command, log = serverLog.info, onStart, signal }: WaitForServerOptions = {},
    { start = spawnServer, fetchImpl = fetch }: StartupDeps = {},
): Promise<StartedServer | undefined> => {
    if (await probe(url, fetchImpl, signal)) return undefined;

    const { hostname, origin } = new URL(url);
    const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
    const failure = new AbortController();
    const over = signal ? AbortSignal.any([signal, failure.signal]) : failure.signal;
    // At once, not at the next probe: one that a half-open port holds takes 5 s.
    const onError = (cause: Error) =>
        failure.abort(new Error('The local server failed to start', { cause }));
    const onExit = (code: number | null, endedBy: NodeJS.Signals | null) =>
        failure.abort(
            new Error(
                `The local server did not start (${endedBy ?? `code ${code}`}): see the [server] output above`,
            ),
        );
    let server: StartedServer | undefined;

    if (command && isLocalhost) {
        // Without the command, which can carry a token.
        log('Starting the local server');
        server = start(command, { log });
        server.process.once('error', onError);
        server.process.once('exit', onExit);
        onStart?.(server);
    }
    if (!server) {
        log(`… Local server ${origin} does not respond: start it (or pass --cmd), waiting`);
    }

    try {
        while (!(await probe(url, fetchImpl, over))) {
            await sleep(1000, undefined, { signal: over });
        }
    } catch (error) {
        // The pause wraps the reason in an AbortError of its own.
        over.throwIfAborted();
        throw error;
    } finally {
        server?.process.off('error', onError);
        server?.process.off('exit', onExit);
    }
    log(`Local server ${origin} responds`);

    return server;
};

/**
 * Waits until `url` answers. Starts `command` first when the server is down and the URL is local.
 * Returns the started server (to stop it on exit) or undefined when it was already running.
 */
export const ensureServer = (
    url: string,
    options: EnsureServerOptions = {},
): Promise<StartedServer | undefined> => waitForServer(url, options);
