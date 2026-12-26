import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { type TestContext, test } from 'node:test';

import { ensureServer, waitForServer } from '../../src/node/server-process.ts';

const local = 'http://localhost';
const quiet = () => undefined;

// No server or shell. Keep the second HEAD in flight until startup settles.
const startup = (t: TestContext) => {
    const child = new ChildProcess();
    const stop = t.mock.fn();
    const start = t.mock.fn(() => ({ process: child, stop }));
    const owned: ChildProcess[] = [];
    let probing: (signal: AbortSignal) => void;
    const pending = new Promise<AbortSignal>((resolve) => {
        probing = resolve;
    });
    let probes = 0;
    const fetchImpl: typeof fetch = async (_url, { signal } = {}) => {
        if (++probes === 1) throw new Error('down');
        assert.ok(signal);
        probing(signal);
        return new Promise<Response>((resolve, reject) => {
            // If cancellation is broken, let the original probe finish and fail the assertion.
            const timer = setTimeout(() => resolve(new Response(null)), 250);
            signal.addEventListener(
                'abort',
                () => {
                    clearTimeout(timer);
                    reject(signal.reason);
                },
                { once: true },
            );
        });
    };
    const ready = waitForServer(
        local,
        { command: 'fixture', log: quiet, onStart: (server) => owned.push(server.process) },
        { start, fetchImpl },
    );

    return { child, stop, start, owned, ready, pending };
};

for (const [event, detail] of [
    ['exit', 'code 7'],
    ['signal', 'SIGTERM'],
    ['error', 'failed to start'],
] as const) {
    test(`child ${event} interrupts a pending probe`, { timeout: 2500 }, async (t) => {
        const { child, ready, pending } = startup(t);
        const signal = await pending;
        if (event === 'exit') child.emit('exit', 7, null);
        if (event === 'signal') child.emit('exit', null, 'SIGTERM');
        if (event === 'error') child.emit('error', new Error('fixture spawn failed'));
        await assert.rejects(
            ready,
            (error) => error instanceof Error && error.message.includes(detail),
        );
        assert.equal(signal.aborted, true);
        assert.equal(child.listenerCount('exit'), 0);
        assert.equal(child.listenerCount('error'), 0);
    });
}

test('the command has the server to stop before it answers, and stopping it ends the wait', async (t) => {
    const { child, stop, start, owned, ready, pending } = startup(t);
    await pending;
    assert.equal(start.mock.callCount(), 1);
    assert.deepEqual(owned, [child]);
    child.emit('exit', null, 'SIGTERM');
    await assert.rejects(ready, /SIGTERM/);
    // It ended by itself: whoever took it over decides about stop().
    assert.equal(stop.mock.callCount(), 0);
});

test('an already running server stays externally owned', async (t) => {
    const probe = t.mock.fn(async () => new Response(null));
    const start = t.mock.fn(() => {
        throw new Error('unexpected launch');
    });
    const lines: string[] = [];
    const server = await waitForServer(
        local,
        { command: 'fixture', log: (line) => lines.push(line) },
        { fetchImpl: probe, start },
    );
    assert.equal(server, undefined);
    assert.equal(probe.mock.callCount(), 1);
    assert.equal(start.mock.callCount(), 0);
    assert.deepEqual(lines, []);
});

test('the public helper still probes once with HEAD and does not follow redirects', async (t) => {
    const probe = t.mock.method(globalThis, 'fetch', async () => new Response(null));
    assert.equal(await ensureServer('data:,fixture'), undefined);
    assert.equal(probe.mock.callCount(), 1);
    const request = probe.mock.calls[0]?.arguments[1];
    assert.equal(request?.method, 'HEAD');
    assert.equal(request?.redirect, 'manual');
});

test('a server that ends between two probes ends the pause at once', { timeout: 900 }, async () => {
    const child = new ChildProcess();
    let calls = 0;
    const ready = waitForServer(
        local,
        { command: 'fixture', log: quiet },
        {
            start: () => ({ process: child, stop: quiet }),
            fetchImpl: async () => {
                if (++calls === 2) setImmediate(() => child.emit('exit', 3, null));
                throw new Error('down');
            },
        },
    );
    await assert.rejects(ready, /did not start \(code 3\)/);
    assert.equal(calls, 2);
});

test('a server that answers is returned running, and the lines omit the command and URL suffix', async (t) => {
    const lines: string[] = [];
    const server = { process: new ChildProcess(), stop: t.mock.fn() };
    const start = t.mock.fn(() => server);
    let probes = 0;
    const fetchImpl = async () => {
        if (++probes === 1) throw new Error('down');
        return new Response(null);
    };
    const ready = await waitForServer(
        local + '/private-path?view=private-query',
        { command: 'private-command', log: (line) => lines.push(line) },
        { start, fetchImpl },
    );

    assert.equal(ready, server);
    assert.equal(start.mock.callCount(), 1);
    assert.deepEqual(lines, ['Starting the local server', 'Local server ' + local + ' responds']);
    assert.equal(server.stop.mock.callCount(), 0);
    assert.equal(server.process.listenerCount('exit'), 0);
    assert.equal(server.process.listenerCount('error'), 0);
});

test('a synchronous spawn failure stops probing immediately', async (t) => {
    const probe = t.mock.fn(async () => {
        throw new Error('down');
    });
    const error = new Error('spawn E2BIG');
    await assert.rejects(
        waitForServer(
            local,
            { command: 'fixture', log: quiet },
            {
                fetchImpl: probe,
                start: () => {
                    throw error;
                },
            },
        ),
        (cause) => cause === error,
    );
    assert.equal(probe.mock.callCount(), 1);
});

test(
    'the owner of the run ends the wait, and stops the server itself',
    { timeout: 900 },
    async (t) => {
        const child = new ChildProcess();
        const stop = t.mock.fn();
        const run = new AbortController();
        let probes = 0;
        const ready = waitForServer(
            local,
            { command: 'fixture', log: quiet, signal: run.signal },
            {
                start: () => ({ process: child, stop }),
                fetchImpl: async () => {
                    if (++probes === 2) setImmediate(() => run.abort(new Error('closed')));
                    throw new Error('down');
                },
            },
        );
        await assert.rejects(ready, /^Error: closed$/);
        assert.equal(probes, 2);
        assert.equal(stop.mock.callCount(), 0);
        assert.equal(child.listenerCount('exit'), 0);
    },
);
