// The session of a command with a page on a phone: its states as a table, and the steps run by
// createSession with doubles that count what stays open.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createScope, pause, type Scope, untilAborted } from '../src/core/scope.ts';
import {
    createSession,
    NEW_SESSION,
    nextSession,
    retryDelayMs,
    type Session,
    type SessionDevice,
    type SessionEvent,
    type SessionOptions,
    type SessionState,
    type SessionStatus,
} from '../src/core/session.ts';
import { sleep, withTimeout } from '../src/shared/utils.ts';

const soon = async <T>(promise: Promise<T>): Promise<T> => {
    const result = await withTimeout(promise, 2000);

    if (result.timedOut) throw new Error('still waiting');

    return result.value;
};

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

describe('nextSession', () => {
    const STATUSES: SessionStatus[] = [
        'discovered',
        'pairing',
        'connected',
        'active',
        'reconnecting',
        'closed',
        'failed',
    ];
    const EVENTS: SessionEvent[] = [
        { type: 'start' },
        { type: 'paired' },
        { type: 'found' },
        { type: 'attached' },
        { type: 'lost' },
        { type: 'close' },
        { type: 'fail' },
    ];
    const at = (status: SessionStatus): SessionState => ({ status, failures: 0 });

    it('allows these moves and no others', () => {
        const moves = STATUSES.map(
            (from) =>
                `${from}: ${EVENTS.flatMap((event) => {
                    const to = nextSession(at(from), event)?.status;

                    return to ? [`${event.type} → ${to}`] : [];
                }).join(', ')}`,
        );

        assert.deepEqual(moves, [
            'discovered: start → pairing, close → closed, fail → failed',
            'pairing: paired → connected, close → closed, fail → failed',
            'connected: found → connected, attached → active, lost → reconnecting, close → closed, fail → failed',
            'active: lost → reconnecting, close → closed, fail → failed',
            'reconnecting: paired → connected, close → closed, fail → failed',
            'closed: ',
            'failed: ',
        ]);
    });

    it('keeps the first phone it learns of, and refuses another one', () => {
        const run = (events: SessionEvent[]) =>
            events.reduce<SessionState | undefined>(
                (state, event) => state && nextSession(state, event),
                NEW_SESSION,
            );
        const known: SessionEvent[] = [
            { type: 'start' },
            { type: 'paired' },
            { type: 'found', device: 'A' },
            { type: 'attached' },
            { type: 'lost' },
        ];

        assert.equal(run(known)?.device, 'A');
        assert.equal(run([...known, { type: 'paired', device: 'A' }])?.status, 'connected');
        assert.equal(run([...known, { type: 'paired', device: 'B' }]), undefined);
        assert.equal(
            run([...known, { type: 'paired' }, { type: 'found', device: 'B' }]),
            undefined,
        );
    });

    it('counts the attaches that failed in a row', () => {
        const failed = nextSession(
            { status: 'connected', failures: 2 },
            { type: 'lost', failed: true },
        );

        assert.equal(failed?.failures, 3);
        assert.equal(nextSession({ status: 'active', failures: 0 }, { type: 'lost' })?.failures, 0);
        assert.equal(
            nextSession({ status: 'connected', failures: 3 }, { type: 'attached' })?.failures,
            0,
        );
    });
});

describe('retryDelayMs', () => {
    it('doubles up to 8 s; the first is no longer than the 2 s it always was', () => {
        assert.deepEqual(
            [1, 2, 3, 4, 5, 50].map((failures) => retryDelayMs(failures, () => 1)),
            [2000, 4000, 8000, 8000, 8000, 8000],
        );
    });

    it('takes a random part of it, half at least', () => {
        assert.equal(
            retryDelayMs(1, () => 0),
            1000,
        );
        assert.equal(
            retryDelayMs(4, () => 0),
            4000,
        );
        for (let i = 0; i < 100; i += 1) {
            const delay = retryDelayMs(2);

            assert.ok(delay >= 2000 && delay <= 4000, String(delay));
        }
    });
});

describe('createScope', () => {
    it('releases the newest first, each called before close() returns', async () => {
        const scope = createScope();
        const released: string[] = [];

        scope.own(() => released.push('port'));
        scope.own(async () => {
            released.push('process');
            await sleep(5);
            released.push('process ended');
        });
        scope.own(() => released.push(`socket, aborted: ${scope.signal.aborted}`));

        const closing = scope.close(new Error('done'));

        assert.deepEqual(released, ['socket, aborted: true', 'process', 'port']);
        await closing;
        assert.equal(released.at(-1), 'process ended');
        assert.equal(scope.signal.reason.message, 'done');
    });

    it('a repeated close changes nothing, also from inside a release', async () => {
        const scope = createScope();
        let releases = 0;

        scope.own(() => {
            releases += 1;
            void scope.close(new Error('again'));
        });

        const first = scope.close(new Error('first'));

        assert.equal(scope.close(), first);
        await soon(first);
        assert.equal(releases, 1);
        assert.equal(scope.signal.reason.message, 'first');
    });

    it('what comes too late is released at once', async () => {
        const scope = createScope();
        let releases = 0;

        await scope.close();
        scope.own(() => (releases += 1));
        assert.equal(releases, 1);
    });

    it('a release that fails is reported and does not stop the others', async () => {
        const errors: unknown[] = [];
        const scope = createScope((error) => errors.push(error));
        let releases = 0;

        scope.own(() => (releases += 1));
        scope.own(() => {
            throw new Error('sync');
        });
        scope.own(() => Promise.reject(new Error('async')));
        await soon(scope.close());
        assert.equal(releases, 1);
        assert.deepEqual(errors.map(String).sort(), ['Error: async', 'Error: sync']);
    });

    it('a child closes with its parent, and is forgotten once it closed by itself', async () => {
        const parent = createScope();
        const released: string[] = [];
        const [first, second] = [parent.child(), parent.child()];

        first.own(() => released.push('first'));
        second.own(() => released.push('second'));
        await first.close();
        assert.equal(parent.signal.aborted, false);
        await parent.close(new Error('stop'));
        assert.deepEqual(released, ['first', 'second']);
        assert.equal(second.signal.reason.message, 'stop');
    });
});

describe('waiting that can be cancelled', () => {
    it('untilAborted: the value, the error, or the reason of the signal', async () => {
        const stop = new AbortController();

        assert.equal(await untilAborted(Promise.resolve(1), stop.signal), 1);
        await assert.rejects(untilAborted(Promise.reject(new Error('no')), stop.signal), /no/);

        const waiting = untilAborted(never(), stop.signal);

        stop.abort(new Error('stopped'));
        await assert.rejects(waiting, /stopped/);
        await assert.rejects(untilAborted(never(), stop.signal), /stopped/);
    });

    it('pause: leaves no timer behind', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });

        const stop = new AbortController();
        const waiting = pause(1000, stop.signal);

        stop.abort(new Error('stopped'));
        await assert.rejects(waiting, /stopped/);

        const whole = pause(1000, new AbortController().signal);

        t.mock.timers.tick(1000);
        await whole;
    });
});

/** Steps over a phone and a page that a test drives; `open` counts what has not been released. */
const setup = (options: Partial<SessionOptions<SessionDevice, string>> = {}) => {
    const statuses: SessionStatus[] = [];
    const errors: string[] = [];
    const pages: (() => void)[] = [];
    const calls = { findDevice: 0, findPage: 0, attach: 0 };
    let open = 0;
    const hold = (scope: Scope) => {
        open += 1;
        scope.own(() => (open -= 1));
    };
    const session = createSession<SessionDevice, string>({
        findDevice: async (scope) => {
            calls.findDevice += 1;
            hold(scope);

            return { id: 'A' };
        },
        findPage: async (_device, scope) => {
            calls.findPage += 1;
            hold(scope);

            return { page: 'page' };
        },
        attach: async (_page, scope) => {
            calls.attach += 1;
            hold(scope);

            return { ended: new Promise<void>((resolve) => pages.push(resolve)) };
        },
        onChange: ({ status }) => statuses.push(status),
        onAttachError: (error) => errors.push(String(error)),
        retryMs: () => 1,
        ...options,
    });

    return { session, statuses, errors, pages, calls, open: () => open };
};

const until = async (isDone: () => boolean): Promise<void> => {
    const deadline = Date.now() + 2000;

    while (!isDone()) {
        if (Date.now() > deadline) throw new Error('still waiting');
        await sleep(1);
    }
};

describe('createSession', () => {
    it('finds the phone, its page, attaches, and does it again when the page is left', async () => {
        const { session, statuses, pages, calls, open } = setup();

        assert.equal(session.state.status, 'discovered');
        await soon(session.connect());
        assert.equal(session.state.device, 'A');
        assert.equal(open(), 3);

        pages[0]?.();
        await until(() => calls.attach === 2);
        assert.equal(open(), 3, 'the first round is released');
        await session.close();
        assert.equal(open(), 0);
        assert.deepEqual(statuses, [
            ...['pairing', 'connected', 'connected', 'active'],
            ...['reconnecting', 'connected', 'connected', 'active', 'closed'],
        ]);
    });

    it('connect() during an attempt joins it, and attached it has nothing to do', async () => {
        const { session, calls } = setup();

        await soon(Promise.all([session.connect(), session.connect(), session.connect()]));
        await soon(session.connect());
        assert.deepEqual(calls, { findDevice: 1, findPage: 1, attach: 1 });
        await session.close();
        await assert.rejects(session.connect(), /closed/);
    });

    it('an attach that fails is tried again, each time later, until it works', async () => {
        const waits: number[] = [];
        let tries = 0;
        const { session, errors, open } = setup({
            attach: async () => {
                tries += 1;
                if (tries < 4) throw new Error(`try ${tries}`);

                return { ended: never() };
            },
            retryMs: (failures) => waits.push(failures),
        });

        await soon(session.connect());
        assert.deepEqual(waits, [1, 2, 3]);
        assert.deepEqual(errors, ['Error: try 1', 'Error: try 2', 'Error: try 3']);
        assert.equal(session.state.failures, 0);
        assert.equal(open(), 2);
        await session.close();
    });

    it('a page that does not answer in time is let go and tried again', async () => {
        const late: ((value: { ended: Promise<void> }) => void)[] = [];
        const scopes: Scope[] = [];
        let tries = 0;
        const { session, errors } = setup({
            attachTimeoutMs: 10,
            attach: (_page, scope) => {
                tries += 1;
                scopes.push(scope);
                if (tries > 1) return Promise.resolve({ ended: never() });

                return new Promise((resolve) => late.push(resolve));
            },
        });

        await soon(session.connect());
        assert.match(errors.join(), /did not answer in 0\.01 s/);
        assert.equal(scopes[0]?.signal.aborted, true);
        // The answer that comes after all changes nothing, whatever becomes of it.
        late[0]?.({ ended: Promise.reject(new Error('late')) });
        await sleep(5);
        assert.equal(session.state.status, 'active');
        await session.close();
    });

    it('a phone that is lost ends the round at once, without an error, and the same one is awaited', async () => {
        const lost = [new AbortController(), new AbortController()];
        let round = 0;
        const { session, errors, open } = setup({
            findDevice: async () => {
                const phone = { id: 'A', lost: lost[round]?.signal };

                round += 1;

                return phone;
            },
        });

        await soon(session.connect());
        lost[0]?.abort();
        assert.equal(open(), 0, 'released before anything else happens');
        await until(() => session.state.status === 'active' && round === 2);
        assert.deepEqual(errors, []);
        await session.close();
    });

    it('a phone that was lost before it could be watched: its page is not asked for', async () => {
        let round = 0;
        const { session, calls, errors } = setup({
            findDevice: async () => {
                round += 1;

                return round === 1 ? { id: 'A', lost: AbortSignal.abort() } : { id: 'A' };
            },
        });

        await soon(session.connect());
        assert.deepEqual([round, calls.findPage], [2, 1]);
        assert.deepEqual(errors, []);
        await session.close();
    });

    it('a session that goes on for days keeps no listener of the rounds before', async (t) => {
        const { signal } = new AbortController();
        const added = t.mock.method(signal, 'addEventListener');
        const removed = t.mock.method(signal, 'removeEventListener');
        const listeners = () => added.mock.callCount() - removed.mock.callCount();

        const { session, pages, calls } = setup({
            findDevice: async () => ({ id: 'A', lost: signal }),
        });

        await soon(session.connect());
        for (let round = 1; round < 4; round += 1) {
            pages.at(-1)?.();
            await until(() => session.state.status === 'active' && calls.findPage === round + 1);
        }
        assert.equal(listeners(), 1);
        await session.close();
        assert.equal(listeners(), 0);
    });

    it('another phone in the place of the known one ends the session, and its page is not asked for', async () => {
        const ids = ['A', 'B'];
        const { session, pages, calls, open } = setup({
            findDevice: async () => ({ id: ids.shift() }),
        });

        await soon(session.connect());
        pages[0]?.();
        await assert.rejects(soon(session.finished), /Another phone/);
        assert.equal(calls.findPage, 1);
        assert.equal(session.state.device, 'A');
        assert.equal(open(), 0);
    });

    it('an error of the search ends the session: `finished` and connect() give it', async () => {
        const { session, open } = setup({
            findPage: () => Promise.reject(new Error('the port is taken')),
        });

        await assert.rejects(soon(session.connect()), /taken/);
        await assert.rejects(soon(session.finished), /taken/);
        assert.equal(session.state.status, 'failed');
        assert.equal(open(), 0);
        await soon(session.close());
        assert.equal(session.state.status, 'failed');
    });

    describe('close() from any state releases everything, once, and starts nothing again', () => {
        const stuck: Record<string, () => { session: Session; open: () => number }> = {
            discovered: () => setup(),
            pairing: () => {
                const { session, open } = setup({ findDevice: () => never() });

                return { session, open };
            },
            connected: () => setup({ findPage: () => never() }),
            'connected, attaching': () => setup({ attach: () => never() }),
            active: () => setup(),
            reconnecting: () =>
                setup({
                    attach: () => Promise.reject(new Error('no')),
                    retryMs: () => 60_000,
                }),
        };

        for (const [name, start] of Object.entries(stuck)) {
            it(name, async () => {
                const { session, open } = start();
                const status = name.split(',')[0];

                if (name !== 'discovered') session.connect().catch(() => undefined);
                await sleep(5);
                assert.equal(session.state.status, status);

                const closing = session.close();

                assert.equal(open(), 0, 'before close() returns');
                assert.equal(session.close(), closing);
                await soon(closing);
                await soon(session.finished);
                await sleep(5);
                await session.close();
                assert.equal(session.state.status, 'closed');
                assert.equal(open(), 0);
            });
        }

        it('what a step opens after that is released as it arrives', async () => {
            let arrive = () => {};
            let isOpen = false;
            const { session } = setup({
                attach: async (_page, scope) => {
                    await new Promise<void>((resolve) => (arrive = resolve));
                    isOpen = true;
                    scope.own(() => (isOpen = false));

                    return { ended: never() };
                },
            });

            session.connect().catch(() => undefined);
            await until(() => session.state.status === 'connected');
            await sleep(5);
            await session.close();
            arrive();
            await sleep(1);
            assert.equal(isOpen, false);
            assert.equal(session.state.status, 'closed');
        });
    });
});
