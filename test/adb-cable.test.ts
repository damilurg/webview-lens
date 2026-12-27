import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { createCableLink, type CableLinkOptions, type CablePhone } from '../src/node/adb-cable.ts';
import { AdbNotFoundError, forwardSteps, releaseForwards } from '../src/node/adb.ts';
import { adbFor, runStepsAsync, syncAdb } from '../src/node/adb-async.ts';
import { sleep, withTimeout } from '../src/shared/utils.ts';
import { addressOf, createFakeAdb, createFakePhone } from './helpers/fake-adb.ts';

const PORT = 9223;
const NEVER = new AbortController().signal;
const FIRST = createFakePhone({ id: 'FIRST0001' });
const SECOND = createFakePhone({ id: 'SECOND002', ip: '192.168.1.87' });

const soon = async <T>(promise: Promise<T>): Promise<T> => {
    const result = await withTimeout(promise, 2000);

    if (result.timedOut) throw new Error('still waiting');

    return result.value;
};

const forwardTo = ({ serial, adb }: CablePhone) => {
    const { run, atExit } = adbFor(serial, adb);

    return runStepsAsync(
        forwardSteps(PORT, { ...(serial ? { serial } : {}), release: atExit }),
        run,
    );
};

/** A link whose phone, FIRST, has been found and kept. */
const kept = async (options: Partial<CableLinkOptions> = {}) => {
    const adb = createFakeAdb({ phones: [FIRST, SECOND] });
    const lines: string[] = [];
    const link = createCableLink({
        adb: syncAdb(adb.run),
        log: (line) => lines.push(line),
        intervalMs: 1,
        ...options,
    });

    adb.plug(FIRST);
    await forwardTo(await link.connect(NEVER));

    return { adb, lines, link, phone: await link.keep(PORT, NEVER) };
};

afterEach(releaseForwards);

describe('dev without --transport: which phone', () => {
    it('before the first page, the only one that adb lists, as ever', async () => {
        const adb = createFakeAdb({ phones: [] });
        const phone = await createCableLink({ adb: syncAdb(adb.run) }).connect(NEVER);

        assert.equal(phone.serial, undefined);
        assert.deepEqual(adb.calls, []);
    });

    it('the phone of the first page stays the one, by its own id', async () => {
        const { link, phone, adb } = await kept();

        assert.deepEqual([phone.id, phone.serial], ['FIRST0001', 'FIRST0001']);

        // With another one plugged in there is no doubt which is meant.
        adb.plug(SECOND);
        assert.equal((await soon(link.connect(NEVER))).serial, 'FIRST0001');
        assert.equal(phone.lost.aborted, false);
    });

    it('another phone in its place is not touched; the terminal says which one is awaited', async () => {
        const { link, phone, adb, lines } = await kept();

        adb.drop('FIRST0001');
        adb.plug(SECOND);
        // What the search for the page runs into.
        await phone.adb.run(['devices']);
        assert.equal(phone.lost.aborted, true);

        const again = link.connect(NEVER);

        await sleep(20);
        assert.deepEqual(lines, [
            '… Waiting for phone "FIRST0001", which this command started with (connected: SECOND002). To work with another phone, stop this command and start it again',
        ]);
        assert.deepEqual(
            adb.calls.filter((call) => call.startsWith('-s SECOND002')),
            ['-s SECOND002 shell getprop ro.serialno'],
            'asked once who it is, and nothing else',
        );
        adb.plug(FIRST);
        assert.equal((await soon(again)).serial, 'FIRST0001');
    });

    it('no phone at all, or one that asks to allow debugging: the hints are the usual ones', async () => {
        const { link, adb, lines } = await kept();

        adb.drop('FIRST0001');

        const again = link.connect(NEVER);

        await sleep(10);
        adb.plug(FIRST);
        adb.setState('FIRST0001', 'unauthorized');
        await sleep(10);
        adb.setState('FIRST0001', 'device');
        await soon(again);
        assert.match(lines[0] ?? '', /^… No phone found: connect it over USB/);
        assert.match(lines[1] ?? '', /has not allowed debugging/);
        assert.equal(lines.length, 2);
    });

    it('the same phone, moved from the cable to Wi-Fi by hand, is the same phone', async () => {
        const { link, adb } = await kept();

        adb.drop('FIRST0001');
        adb.connect(addressOf(SECOND));
        adb.connect(addressOf(FIRST));

        const phone = await soon(link.connect(NEVER));

        assert.deepEqual([phone.id, phone.serial], ['FIRST0001', addressOf(FIRST)]);
    });

    it('an address that has passed to another phone is not the phone', async () => {
        const first = { ...FIRST };
        const adb = createFakeAdb({ phones: [first] });
        const lines: string[] = [];
        const link = createCableLink({
            adb: syncAdb(adb.run),
            log: (line) => lines.push(line),
            intervalMs: 1,
        });

        adb.connect(addressOf(first));
        await forwardTo(await link.connect(NEVER));
        assert.equal((await link.keep(PORT, NEVER)).id, 'FIRST0001');

        first.id = 'OTHER';

        const stop = new AbortController();
        const again = link.connect(stop.signal);

        await sleep(10);
        stop.abort(new Error('stopped'));
        await assert.rejects(soon(again), /stopped/);
        assert.match(lines.join(), /Waiting for phone/);
    });

    it('two emulators may share a serial number: each is known by its name', async () => {
        const emulators = [
            createFakePhone({ id: 'emulator-5554' }),
            createFakePhone({ id: 'emulator-5556' }),
        ] as const;
        const adb = createFakeAdb({ phones: [...emulators] });
        const link = createCableLink({ adb: syncAdb(adb.run), intervalMs: 1 });

        adb.plug(emulators[0]);
        await forwardTo(await link.connect(NEVER));
        assert.equal((await link.keep(PORT, NEVER)).id, 'emulator-5554');
        assert.equal(adb.calls.filter((call) => call.includes('ro.serialno')).length, 0);
    });

    it('--serial: that phone, with nothing to find out', async () => {
        const { link, phone, adb } = await kept({ serial: 'FIRST0001' });

        assert.deepEqual([phone.id, phone.serial], ['FIRST0001', 'FIRST0001']);
        assert.equal((await link.connect(NEVER)).serial, 'FIRST0001');
        assert.equal(adb.calls.filter((call) => call.includes('ro.serialno')).length, 0);
    });

    it('a page that is not behind a forward of adb: no phone to stay with', async () => {
        const adb = createFakeAdb({ phones: [FIRST] });
        const link = createCableLink({ adb: syncAdb(adb.run) });

        adb.plug(FIRST);
        assert.equal((await link.keep(PORT, NEVER)).id, undefined);
        assert.equal((await link.connect(NEVER)).serial, undefined);
    });

    it('adb that fails while it is asked whose page it is: asked again, never left unknown', async () => {
        const adb = createFakeAdb({ phones: [FIRST, SECOND] });
        const lines: string[] = [];
        let failures = 0;
        const link = createCableLink({
            adb: syncAdb((args) => {
                if (failures === 0) return adb.run(args);
                failures -= 1;
                throw new Error('error: protocol fault (no status)');
            }),
            log: (line) => lines.push(line),
            intervalMs: 1,
        });

        adb.plug(FIRST);
        await forwardTo(await link.connect(NEVER));
        failures = 3;
        assert.equal((await soon(link.keep(PORT, NEVER))).id, 'FIRST0001');
        assert.deepEqual(lines, [
            '… Which phone is the page on? adb does not respond: error: protocol fault (no status)',
        ]);

        const stop = new AbortController();
        const other = createCableLink({
            adb: syncAdb(() => {
                throw new Error('error: closed');
            }),
            log: () => undefined,
            intervalMs: 1,
        });
        const waiting = other.keep(PORT, stop.signal);

        await sleep(5);
        stop.abort(new Error('stopped'));
        await assert.rejects(soon(waiting), /stopped/);
    });

    it('no adb at all: the page came to the port some other way, and there is nothing to wait for', async () => {
        const link = createCableLink({
            adb: syncAdb(() => {
                throw new AdbNotFoundError([]);
            }),
        });

        assert.equal((await soon(link.keep(PORT, NEVER))).id, undefined);
    });

    it('waiting ends when the command is stopped', async () => {
        const { link, adb } = await kept();
        const stop = new AbortController();

        adb.drop('FIRST0001');

        const again = link.connect(stop.signal);

        await sleep(5);
        stop.abort(new Error('stopped'));
        await assert.rejects(soon(again), /stopped/);

        const calls = adb.calls.length;

        await sleep(10);
        assert.equal(adb.calls.length, calls);
    });
});
