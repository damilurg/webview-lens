// The local server for `webview-lens dev`: the one already running, or one started from a command.

import { type ChildProcess, spawn } from 'node:child_process';
import readline from 'node:readline';

import { sleep } from '../shared/utils.ts';
import { killProcessTree } from './fs-utils.ts';
import { createLogger } from './logger.ts';

export const isServerUp = (url: string): Promise<boolean> =>
    // A server that accepts but never answers (stuck compile, half-open port) counts as down.
    fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5000) }).then(
        () => true,
        () => false,
    );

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
    child.on('exit', (code) => log(`${prefix} stopped (code ${code})`));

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
}

/** ensureServer for the commands, which stop what they started. */
export const waitForServer = async (
    url: string,
    { command, log = serverLog.info, onStart }: WaitForServerOptions = {},
): Promise<StartedServer | undefined> => {
    if (await isServerUp(url)) return undefined;

    const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
    let server: StartedServer | undefined;

    if (command && isLocalhost) {
        log(`Starting the local server: ${command}`);
        server = spawnServer(command, { log });
        onStart?.(server);
    }
    if (!server) {
        log(`… Local server ${url} does not respond: start it (or pass --cmd), waiting`);
    }

    while (!(await isServerUp(url))) {
        if (server && (server.process.exitCode !== null || server.process.signalCode !== null)) {
            throw new Error('The local server did not start: see the [server] output above');
        }
        await sleep(1000);
    }
    log(`Local server ${url} responds`);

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
