import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
    AdbNotFoundError,
    forwardSteps,
    PortTakenError,
    readPackagesByPid,
    releaseForwards,
    runSteps,
} from '../src/node/adb.ts';
import {
    type Adb,
    adbFor,
    type AsyncAdbRunner,
    cancelAdbCalls,
    createAsyncAdbProcess,
    runStepsAsync,
} from '../src/node/adb-async.ts';
import { waitForPageWithAdb } from '../src/node/device.ts';
import { sleep, withTimeout } from '../src/shared/utils.ts';

const HANG = ['-e', 'setInterval(() => {}, 1000)'];

/** The promise's value; one that never settles fails the test instead of hanging it. */
const soon = async <T>(promise: Promise<T>, timeoutMs = 5000): Promise<T> => {
    const result = await withTimeout(promise, timeoutMs);

    if (result.timedOut) throw new Error('still waiting');

    return result.value;
};

const until = async (isDone: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5000;

    while (!isDone()) {
        if (Date.now() > deadline) throw new Error('still waiting');
        await sleep(5);
    }
};

const isAlive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};

describe('createAsyncAdbProcess', () => {
    // Node stands in for adb: a real child process, so the timeout and the kill are real too.
    const resolve = () => process.execPath;

    /** A call that hangs, and the pid of its process once it runs. */
    const hanging = async (start: (args: string[]) => Promise<string>) => {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-adb-')), 'pid');
        const script = `fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)`;
        const call = start(['-e', script, file]);

        // The test asserts on it later.
        call.catch(() => undefined);
        await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== '');

        const pid = Number(fs.readFileSync(file, 'utf8'));

        fs.rmSync(path.dirname(file), { recursive: true });
        assert.ok(isAlive(pid));

        return { call, pid };
    };

    it('returns stdout, and the process goes on working meanwhile', async () => {
        let ticks = 0;
        const timer = setInterval(() => (ticks += 1), 5);
        const script = 'setTimeout(() => process.stdout.write("ok"), 200)';

        assert.equal(await createAsyncAdbProcess({ resolve })(['-e', script]), 'ok');
        clearInterval(timer);
        assert.ok(ticks > 5, `${ticks} ticks`);
    });

    it('a hanging adb is killed with the message of the synchronous call', async () => {
        const run = createAsyncAdbProcess({ resolve, timeoutMs: 3000 });
        const { call, pid } = await hanging((args) => run(args));

        await assert.rejects(soon(call), /adb did not answer in 3 s.*adb kill-server/);
        await until(() => !isAlive(pid));
    });

    it('an aborted call rejects with the reason, and its adb is killed', async () => {
        const stop = new AbortController();
        const run = createAsyncAdbProcess({ resolve });
        const { call, pid } = await hanging((args) => run(args, { signal: stop.signal }));

        stop.abort(new Error('not needed any more'));
        await assert.rejects(soon(call, 2000), /^Error: not needed any more$/);
        await until(() => !isAlive(pid));
    });

    it('aborted before the call: adb is not started', async () => {
        const run = createAsyncAdbProcess({ resolve: () => assert.fail('started') });

        await assert.rejects(run(['devices'], { signal: AbortSignal.abort() }), {
            name: 'AbortError',
        });
    });

    it('a process that adb started and that holds its output does not hold the call', async () => {
        const script = `child_process.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit' })`;
        const run = createAsyncAdbProcess({ resolve, timeoutMs: 700 });

        await assert.rejects(soon(run(['-e', script]), 2500), /did not answer/);
    });

    it('cancelAdbCalls ends every call in flight, and nothing is left on `exit`', async () => {
        const listeners = process.listenerCount('exit');
        const run = createAsyncAdbProcess({ resolve });
        const calls = [run(HANG), run(HANG)];

        assert.equal(process.listenerCount('exit'), listeners + 1);
        cancelAdbCalls();
        for (const { status } of await soon(Promise.allSettled(calls))) {
            assert.equal(status, 'rejected');
        }
        assert.equal(process.listenerCount('exit'), listeners);
    });

    it('arguments reach adb as they are: there is no shell', async () => {
        const args = ['$(echo no)', 'a b', '"; exit 1', '*', '%PATH%'];
        const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
        const output = await createAsyncAdbProcess({ resolve })(['-e', script, ...args]);

        assert.deepEqual(JSON.parse(output), args);
    });

    it('other failures keep their own error, with what adb said', async () => {
        const script = 'console.log("on stdout"); console.error("on stderr"); process.exitCode = 3';

        await assert.rejects(createAsyncAdbProcess({ resolve })(['-e', script]), {
            code: 3,
            stdout: 'on stdout\n',
            message: /^Command failed: .*\non stderr/s,
        });
        await assert.rejects(
            createAsyncAdbProcess({
                resolve: () => {
                    throw new AdbNotFoundError(['PATH']);
                },
            })(['devices']),
            AdbNotFoundError,
        );
    });

    it('writes `input` to stdin; without it stdin is empty, and an adb that does not read it is fine', async () => {
        const cat = ['-e', 'process.stdin.pipe(process.stdout)'];
        const input = 'x'.repeat(500_000);

        assert.equal(await createAsyncAdbProcess({ resolve, input: 'one\n' })(cat), 'one\n');
        assert.equal(await createAsyncAdbProcess({ resolve })(cat), '');
        assert.equal(await createAsyncAdbProcess({ resolve, input })(['-e', '0']), '');
    });
});

const SOCKET = 'localabstract:webview_devtools_remote_10';

/** An adb server with several phones and one table of forwards; `hangs` holds the calls that match. */
const createServer = (hangs: (call: string) => boolean = () => false) => {
    const table = new Map<string, { serial: string; remote: string }>();
    const calls: string[] = [];
    const answer = (args: string[]): string => {
        const [serial, rest] = args[0] === '-s' ? [args[1] ?? '', args.slice(2)] : ['A', args];
        const key = rest.join(' ');

        calls.push(args.join(' '));
        if (key === 'devices') return 'List of devices attached\nA\tdevice\nB\tdevice\n';
        if (key === 'shell cat /proc/net/unix') return '@webview_devtools_remote_10\n';
        if (key === 'forward --list') {
            return [...table].map(([l, f]) => `${f.serial} ${l} ${f.remote}\n`).join('');
        }
        if (rest[0] === 'forward' && rest[1] === '--remove') table.delete(rest[2] ?? '');
        if (rest[0] === 'forward' && rest.length === 3 && rest[1] !== '--remove') {
            table.set(rest[1] ?? '', { serial, remote: rest[2] ?? '' });
        }

        return '';
    };
    // Each answer takes a moment, so that two sessions really overlap.
    const run: AsyncAdbRunner = async (args, { signal } = {}) => {
        const output = answer(args);

        await sleep(2);
        if (hangs(args.join(' '))) {
            signal?.throwIfAborted();
            await new Promise((_resolve, reject) => {
                signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
        }

        return output;
    };
    const adb: Adb = { run, atExit: answer };

    return { table, calls, adb };
};

const forwardTo = (adb: Adb, serial: string, port: number, signal?: AbortSignal) => {
    const phone = adbFor(serial, adb);

    return runStepsAsync(
        forwardSteps(port, { serial, release: phone.atExit }),
        phone.run,
        signal ? { signal } : {},
    );
};

afterEach(releaseForwards);

describe('one set of steps for both runners', () => {
    it('both make the same calls, see the same output and the same failures', async () => {
        const run = (calls: string[]) => (args: string[]) => {
            calls.push(args.join(' '));
            if (args.includes('-A')) throw new Error('bad option: -A');

            return 'USER PID PPID VSIZE RSS WCHAN PC NAME\nu0_a85 13510 512 1 1 0 0 S com.example.app\n';
        };
        const blocking: string[] = [];
        const free: string[] = [];
        const expected = new Map([[13510, 'com.example.app']]);

        assert.deepEqual(runSteps(readPackagesByPid(), run(blocking)), expected);
        assert.deepEqual(
            await runStepsAsync(readPackagesByPid(), async (args) => run(free)(args)),
            expected,
        );
        assert.deepEqual(free, blocking);
    });

    it('steps that shrug off a failure do not hide an abort', async () => {
        const stop = new AbortController();
        const calls: string[] = [];
        const steps = runStepsAsync(
            readPackagesByPid(),
            async (args) => {
                calls.push(args.join(' '));
                stop.abort(new Error('stop'));
                throw new Error('failed');
            },
            { signal: stop.signal },
        );

        await assert.rejects(steps, /^Error: stop$/);
        assert.equal(calls.length, 1);
    });
});

describe('several phones in one process', () => {
    it('at once, each on its own port: both work, and release frees both', async () => {
        const { adb, table } = createServer();

        await Promise.all([forwardTo(adb, 'A', 9223), forwardTo(adb, 'B', 9224)]);
        assert.deepEqual(
            [...table].map(([port, { serial }]) => [port, serial]),
            [
                ['tcp:9223', 'A'],
                ['tcp:9224', 'B'],
            ],
        );
        releaseForwards();
        assert.equal(table.size, 0);
    });

    it('at once on the same port: one gets it, the other is refused, although adb lists nothing yet', async () => {
        const { adb, table } = createServer();
        const [a, b] = await Promise.allSettled([
            forwardTo(adb, 'A', 9223),
            forwardTo(adb, 'B', 9223),
        ]);

        assert.equal(a.status, 'fulfilled');
        assert.ok(b.status === 'rejected' && b.reason instanceof PortTakenError);
        assert.match(b.reason.message, /another phone \(A\).*--port 9224/);
        assert.equal(table.get('tcp:9223')?.serial, 'A');
    });

    it('a phone that left takes its forward along: the next one gets the port, and only that is released', async () => {
        const { adb, table, calls } = createServer();

        await forwardTo(adb, 'A', 9223);
        table.clear();
        await forwardTo(adb, 'B', 9223);
        assert.equal(table.get('tcp:9223')?.serial, 'B');
        releaseForwards();
        assert.equal(table.size, 0);
        assert.deepEqual(
            calls.filter((call) => call.includes('--remove')),
            ['-s B forward --remove tcp:9223'],
        );
    });

    it('a forward that was cancelled may have got through: release frees the port', async () => {
        const isForward = (call: string) => call.includes(`forward tcp:9223 ${SOCKET}`);
        const { adb, table, calls } = createServer(isForward);
        const stop = new AbortController();
        const forwarding = forwardTo(adb, 'A', 9223, stop.signal);

        forwarding.catch(() => undefined);
        await until(() => calls.some(isForward));
        stop.abort(new Error('cancelled'));
        await assert.rejects(soon(forwarding), /cancelled/);
        assert.equal(table.size, 1);
        releaseForwards();
        assert.equal(table.size, 0);
        // The port is not held by the cancelled call either.
        assert.ok(await forwardTo(createServer().adb, 'B', 9223));
    });
});

describe('waitForPageWithAdb: cancel', () => {
    const waiting = (hangs: (call: string) => boolean, intervalMs: number) => {
        const { adb, calls } = createServer(hangs);
        const stop = new AbortController();
        const hints: string[] = [];
        const page = waitForPageWithAdb(9223, undefined, {
            adb,
            serial: 'A',
            intervalMs,
            signal: stop.signal,
            listPages: () => Promise.resolve([]),
            log: (line) => hints.push(line),
        });

        page.catch(() => undefined);

        return { calls, hints, page, stop };
    };

    it('ends an adb call that hangs, and is no hint about the phone', async () => {
        const { calls, hints, page, stop } = waiting((call) => call.includes('/proc/net/unix'), 1);

        await until(() => calls.length > 0);
        stop.abort(new Error('phone lost'));
        await assert.rejects(soon(page, 1000), /phone lost/);
        assert.deepEqual(hints, []);
    });

    it('ends the pause between two looks', async () => {
        const { hints, page, stop } = waiting(() => false, 60_000);

        await until(() => hints.length > 0);
        stop.abort(new Error('phone lost'));
        await assert.rejects(soon(page, 1000), /phone lost/);
    });
});
