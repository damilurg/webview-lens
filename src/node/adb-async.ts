// adb without blocking the process: a call to a phone that is gone hangs until its timeout, and
// meanwhile the DevTools link, the local server's output and Ctrl+C have to go on working.
//
// Internal for now: the public API keeps its synchronous AdbRunner.

import { type ChildProcess, execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
    ADB_TIMEOUT_MS,
    type AdbProcessOptions,
    type AdbRunner,
    type AdbSteps,
    adbTimeoutError,
    createAdbProcess,
    createAdbRunner,
    resolveAdb,
} from './adb.ts';
import { createLogger } from './logger.ts';

const log = createLogger('adb');
const execFileAsync = promisify(execFile);

/** While the process exits nothing can be awaited, and a stuck adb must not hold the exit for long. */
const EXIT_TIMEOUT_MS = 3000;

export interface AdbCallOptions {
    /** Ends the call at once: adb is killed and the call rejects with the signal's reason. */
    signal?: AbortSignal;
}

/** Runs adb and gives its stdout. An AdbRunner fits as well: await takes both. */
export type AsyncAdbRunner = (args: string[], options?: AdbCallOptions) => string | Promise<string>;

const running = new Set<ChildProcess>();

/** Ends the calls in flight, so that none sets anything up on the phone after a cleanup. */
export const cancelAdbCalls = (): void => {
    for (const child of running) child.kill('SIGKILL');
};

/** An adb left behind by a process that exits would wait for the phone on its own. */
const track = (child: ChildProcess): (() => void) => {
    if (running.size === 0) process.on('exit', cancelAdbCalls);
    running.add(child);

    return () => {
        running.delete(child);
        if (running.size === 0) process.off('exit', cancelAdbCalls);
    };
};

/** An AsyncAdbRunner over the real executable, started without a shell. See createAdbProcess. */
export const createAsyncAdbProcess =
    ({ resolve = resolveAdb, timeoutMs = ADB_TIMEOUT_MS, input = '' }: AdbProcessOptions = {}): ((
        args: string[],
        options?: AdbCallOptions,
    ) => Promise<string>) =>
    async (args, { signal } = {}) => {
        signal?.throwIfAborted();

        const started = Date.now();
        const call = execFileAsync(resolve(), args, { encoding: 'utf8' });
        const { child } = call;
        const untrack = track(child);
        const limit = AbortSignal.timeout(timeoutMs);
        const stop = () => {
            child.kill('SIGKILL');
            // A process that adb started may hold them open, and the call would wait for it.
            child.stdout?.destroy();
            child.stderr?.destroy();
        };

        signal?.addEventListener('abort', stop);
        limit.addEventListener('abort', stop);
        // adb may end without reading it: that failure is the exit code, not a broken pipe.
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(input);

        try {
            const { stdout } = await call;

            log.debug(`adb ${args.join(' ')}`, { ms: Date.now() - started, bytes: stdout.length });

            return stdout;
        } catch (error) {
            const what = signal?.aborted ? 'cancelled' : 'failed';

            log.debug(`adb ${args.join(' ')} ${what}`, { ms: Date.now() - started });
            signal?.throwIfAborted();
            if (limit.aborted) throw adbTimeoutError(timeoutMs, error);
            throw error;
        } finally {
            signal?.removeEventListener('abort', stop);
            limit.removeEventListener('abort', stop);
            untrack();
        }
    };

export const runAdbAsync = createAsyncAdbProcess();

/** Work with adb (see AdbSteps) without blocking. Rejects with the signal's reason once aborted. */
export const runStepsAsync = async <T>(
    steps: AdbSteps<T>,
    run: AsyncAdbRunner,
    { signal }: AdbCallOptions = {},
): Promise<T> => {
    let step = steps.next();

    while (!step.done) {
        let output: string;

        try {
            signal?.throwIfAborted();
            output = await run(step.value, signal ? { signal } : {});
        } catch (error) {
            // Also when aborted: the steps let go of what they hold.
            step = steps.throw(error);
            continue;
        }
        step = steps.next(output);
    }
    signal?.throwIfAborted();

    return step.value;
};

/** adb as the commands use it. */
export interface Adb {
    run: AsyncAdbRunner;
    /** For the cleanup while the process exits, where only a synchronous call gets through. */
    atExit: AdbRunner;
}

export const processAdb: Adb = {
    run: runAdbAsync,
    atExit: createAdbProcess({ timeoutMs: EXIT_TIMEOUT_MS }),
};

/** A caller's own AdbRunner, used for everything. */
export const syncAdb = (run: AdbRunner): Adb => ({ run, atExit: run });

/** The same adb for one phone (`-s <serial>`), as createAdbRunner does it. */
export const adbFor = (serial: string | undefined, { run, atExit }: Adb): Adb => {
    if (!serial) return { run, atExit };

    return {
        run: (args, options) =>
            run(args[0] === 'devices' ? args : ['-s', serial, ...args], options),
        atExit: createAdbRunner(serial, atExit),
    };
};
