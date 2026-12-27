import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { createWifiLink, type WifiLinkOptions, type WifiPhone } from '../src/node/adb-wifi.ts';
import { forwardSteps, releaseForwards } from '../src/node/adb.ts';
import { adbFor, runStepsAsync, syncAdb } from '../src/node/adb-async.ts';
import { waitForPageWithAdb } from '../src/node/device.ts';
import { sleep, withTimeout } from '../src/shared/utils.ts';
import {
    addressOf,
    createFakeAdb,
    createFakePhone,
    type FakeWifiPhone,
} from './helpers/fake-adb.ts';

const PORT = 9223;

const setup = (phones: FakeWifiPhone[], options: Partial<WifiLinkOptions> = {}) => {
    const adb = createFakeAdb({ phones });
    const lines: string[] = [];
    const link = createWifiLink({
        adb: syncAdb(adb.run),
        log: (line) => lines.push(line),
        warn: (line) => lines.push(`! ${line}`),
        intervalMs: 1,
        adviceAfterMs: 0,
        listPages: () => Promise.resolve([]),
        ...options,
    });

    return { adb, lines, link };
};

const forwardTo = ({ serial, adb }: WifiPhone) => {
    const { run, atExit } = adbFor(serial, adb);

    return runStepsAsync(forwardSteps(PORT, { serial, release: atExit }), run);
};

/** The promise's value; a wait that never ends fails the test instead of hanging it. */
const soon = async <T>(promise: Promise<T>): Promise<T> => {
    const result = await withTimeout(promise, 2000);

    if (result.timedOut) throw new Error('still waiting');

    return result.value;
};

const until = async (isDone: () => boolean): Promise<void> => {
    const deadline = Date.now() + 2000;

    while (!isDone()) {
        if (Date.now() > deadline) throw new Error('still waiting');
        await sleep(1);
    }
};

afterEach(releaseForwards);

describe('dev --transport wifi: which phone', () => {
    it('the one on Wi-Fi, also when the same phone hangs on a cable', async () => {
        const phone = createFakePhone();
        const { adb, link, lines } = setup([phone]);

        adb.connect(addressOf(phone));

        const run = (args: string[]) =>
            args[0] === 'devices'
                ? adb.run(args).replace('\n', '\nR5CR30ABCDE device usb:1-1 model:Pixel_7\n')
                : adb.run(args.map((arg) => (arg === 'R5CR30ABCDE' ? addressOf(phone) : arg)));
        const withCable = createWifiLink({
            adb: syncAdb(run),
            log: (line) => lines.push(line),
            intervalMs: 1,
        });

        assert.equal((await soon(withCable.connect())).serial, addressOf(phone));
        assert.equal((await soon(link.connect())).serial, addressOf(phone));
        assert.match(lines[0] ?? '', /Pixel 7/);
    });

    it('one phone under two names (its address and mDNS) is one phone', async () => {
        const phone = createFakePhone();
        const { adb, link } = setup([phone]);

        adb.connect(addressOf(phone));
        adb.connectByName(phone);

        assert.equal((await soon(link.connect())).serial, addressOf(phone));
    });

    it('several phones: asks for --serial and does not take any', async () => {
        const phones = [createFakePhone(), createFakePhone({ id: 'OTHER', ip: '192.168.1.90' })];
        const { adb, link, lines } = setup(phones);

        phones.forEach((phone) => adb.connect(addressOf(phone)));

        const waiting = link.connect();

        await until(() => lines.length > 0);
        assert.match(lines[0] ?? '', /Several phones.*192\.168\.1\.86.*192\.168\.1\.90.*--serial/);
        adb.drop('192.168.1.86:41235');
        assert.equal((await soon(waiting)).serial, '192.168.1.90:41235');
        assert.equal(lines.filter((line) => line.includes('Several')).length, 1);
    });

    it('no phone: says to pair, never connects to one that only announces itself', async () => {
        const phone = createFakePhone();
        const { adb, link, lines } = setup([phone]);
        const waiting = link.connect();

        await until(() => lines.length > 0);
        assert.match(lines[0] ?? '', /pair android/);
        assert.doesNotMatch(lines[0] ?? '', /cable/);
        assert.equal(
            adb.calls.some((call) => call.startsWith('connect')),
            false,
        );
        adb.connect(addressOf(phone));
        assert.equal((await soon(waiting)).serial, addressOf(phone));
    });

    for (const [name, serial] of [
        ['the address', '192.168.1.86:41235'],
        ['the mDNS name', 'adb-R5CR30ABCDE-x7Kq2z._adb-tls-connect._tcp'],
        ['the id it has on a cable', 'R5CR30ABCDE'],
    ] as const) {
        it(`--serial takes ${name}, and connects the phone when adb has not`, async () => {
            const other = createFakePhone({ id: 'OTHER', ip: '192.168.1.90' });
            const { adb, link } = setup([other, createFakePhone()], { serial });

            adb.connect(addressOf(other));
            assert.equal((await soon(link.connect())).serial, '192.168.1.86:41235');
        });
    }

    it('says when the connection is not encrypted (adb tcpip), and not for Wireless debugging', async () => {
        const plain = createFakePhone({ port: 5555, plainPort: 5555 });
        const { adb, link, lines } = setup([plain]);

        adb.connect(addressOf(plain));
        await soon(link.connect());
        await soon(link.connect());
        assert.equal(lines.filter((line) => /^! .*not encrypted.*cookies/.test(line)).length, 1);

        const paired = setup([createFakePhone()]);

        paired.adb.connect('192.168.1.86:41235');
        await soon(paired.link.connect());
        assert.doesNotMatch(paired.lines.join('\n'), /encrypted/);
    });

    it('no adb: says where it looked instead of ending', async () => {
        const phone = createFakePhone();
        const adb = createFakeAdb({ phones: [phone] });
        let isBroken = true;
        const { link, lines } = setup([], {
            adb: syncAdb((args) => {
                if (isBroken) throw new Error('adb exploded\nwith details');

                return adb.run(args);
            }),
        });
        const waiting = link.connect();

        await until(() => lines.length > 0);
        assert.match(lines[0] ?? '', /adb does not respond: adb exploded$/);
        adb.connect(addressOf(phone));
        isBroken = false;
        assert.equal((await soon(waiting)).serial, addressOf(phone));
    });
});

describe('dev --transport wifi: the network drops', () => {
    const attached = async (options: Partial<WifiLinkOptions> = {}) => {
        const phone = createFakePhone();
        const context = setup([phone], options);

        context.adb.connect(addressOf(phone));

        return { ...context, phone, first: await soon(context.link.connect()) };
    };

    it('adb still lists the phone as ready: the silent page port gives the drop away', async () => {
        let answers = true;
        const { adb, phone, first, lines } = await attached({
            listPages: () => Promise.resolve(answers ? [] : null),
        });

        await forwardTo(first);
        first.watch(PORT);
        await sleep(20);
        assert.equal(first.lost.aborted, false);

        phone.isReachable = false;
        answers = false;
        await until(() => first.lost.aborted);
        assert.deepEqual(adb.serials(), [], 'the dead connection is closed on this side');
        assert.deepEqual(adb.forwards(), []);
        assert.match(lines.at(-1) ?? '', /connection to the phone is lost/);
    });

    it('a page port that is silent while the phone answers (a frozen app) is not a drop', async () => {
        const { first, adb } = await attached({ listPages: () => Promise.resolve(null) });
        const stop = first.watch(PORT);

        await sleep(30);
        assert.equal(first.lost.aborted, false);
        assert.ok(adb.calls.some((call) => call.endsWith('shell echo ok')));
        stop();
        await sleep(10);

        const before = adb.calls.length;

        await sleep(20);
        assert.equal(adb.calls.length, before, 'nothing is asked after the watch is stopped');
    });

    it('a call in flight ends with the drop, and the next connection waits until the dead one is closed', async () => {
        const phone = createFakePhone();
        const adb = createFakeAdb({ phones: [phone] });
        const isPageCall = (args: string[]) => args.includes('/proc/net/unix');
        let answers = true;
        let isClosing = false;
        const link = createWifiLink({
            adb: {
                atExit: adb.run,
                run: async (args, { signal } = {}) => {
                    if (isPageCall(args)) {
                        await new Promise((_resolve, reject) => {
                            signal?.addEventListener('abort', () => reject(signal.reason));
                        });
                    }
                    if (args[0] === 'disconnect' && !answers) {
                        isClosing = true;
                        await sleep(50);
                        isClosing = false;
                    }
                    assert.ok(args[0] !== 'devices' || !isClosing);

                    return adb.run(args);
                },
            },
            listPages: () => Promise.resolve(answers ? [] : null),
            log: () => undefined,
            intervalMs: 1,
        });

        adb.connect(addressOf(phone));

        const first = await soon(link.connect());
        const forwarding = forwardTo(first);

        forwarding.catch(() => undefined);
        first.watch(PORT);
        phone.isReachable = false;
        answers = false;
        await assert.rejects(soon(forwarding), { name: 'AbortError' });
        assert.equal(first.lost.aborted, true);
        assert.equal(isClosing, true);

        phone.isReachable = true;
        assert.equal((await soon(link.connect())).serial, first.serial);
    });

    it('while waiting for a page: the wait ends, without advice about a cable', async () => {
        const { adb, first } = await attached();
        const hints: string[] = [];
        const waiting = waitForPageWithAdb(PORT, undefined, {
            serial: first.serial,
            adb: first.adb,
            listPages: () => Promise.resolve([]),
            signal: first.lost,
            log: (line) => hints.push(line),
            intervalMs: 1,
        });

        await until(() => hints.length > 0);
        adb.drop(first.serial);
        await assert.rejects(soon(waiting));
        assert.equal(first.lost.aborted, true);
        assert.doesNotMatch(hints.join('\n'), /cable/);
    });

    it('waiting for the phone ends when the command is stopped, and adb is not asked again', async () => {
        const { adb, phone, link, first } = await attached();
        const stop = new AbortController();

        phone.isReachable = false;
        await assert.rejects(async () => first.adb.run(['-s', first.serial, 'shell', 'ps']));

        const again = link.connect(stop.signal);

        await sleep(20);
        stop.abort(new Error('stopped'));
        await assert.rejects(soon(again), /stopped/);

        const calls = adb.calls.length;

        phone.isReachable = true;
        await sleep(20);
        assert.equal(adb.calls.length, calls);
        assert.deepEqual(adb.serials(), []);
    });

    it('the phone comes back at the same address: connected again, said once', async () => {
        const { adb, phone, link, first, lines } = await attached();

        phone.isAnnounced = false;
        phone.isReachable = false;
        await assert.rejects(async () => first.adb.run(['-s', first.serial, 'shell', 'ps']));
        assert.equal(first.lost.aborted, true);

        const again = link.connect();

        await sleep(20);
        phone.isReachable = true;
        assert.equal((await soon(again)).serial, first.serial);
        assert.deepEqual(adb.serials(), [first.serial]);
        assert.equal(lines.filter((line) => line.includes('is lost')).length, 1);
        assert.equal(lines.filter((line) => line.includes('is back')).length, 1);
        assert.equal(lines.filter((line) => line.startsWith('… ')).length, 1);
    });

    it('Wireless debugging was off and on: the new port is found by the announcement', async () => {
        const { adb, phone, link, first } = await attached();

        adb.drop(first.serial);
        phone.port = 42001;

        const again = await soon(link.connect());

        assert.equal(again.serial, '192.168.1.86:42001');
    });

    it('adb connected the phone by itself, under its mDNS name: taken as it is', async () => {
        const { adb, phone, link, first } = await attached();

        adb.drop(first.serial);
        phone.isAnnounced = false;

        const name = adb.connectByName(phone);

        assert.equal((await soon(link.connect())).serial, name);
    });

    it('another phone got the address: it is let go, and never used', async () => {
        const phone = createFakePhone();
        const phones = [phone];
        const { adb, link } = setup(phones);

        adb.connect(addressOf(phone));

        const { serial } = await soon(link.connect());

        phone.isReachable = false;
        phones.push(createFakePhone({ id: 'STRANGER', isAnnounced: false }));
        adb.drop(serial);

        const again = link.connect();

        await until(() => adb.calls.includes(`disconnect ${serial}`));
        assert.equal((await withTimeout(again, 20)).timedOut, true);
        phones.pop();
        phone.isReachable = true;
        assert.equal((await soon(again)).serial, serial);
    });

    it("another phone at the address that was connected before stays connected: it is someone's", async () => {
        const phone = createFakePhone();
        const phones = [phone];
        const { adb, link } = setup(phones);

        adb.connect(addressOf(phone));

        const { serial } = await soon(link.connect());

        adb.drop(serial);
        phones.push(createFakePhone({ id: 'STRANGER', isAnnounced: false }));
        phone.isReachable = false;
        adb.connect(serial);

        const again = link.connect();

        await until(() => adb.calls.filter((call) => call.startsWith('connect')).length > 1);
        phone.isReachable = true;
        phone.port = 42001;
        assert.equal((await soon(again)).serial, '192.168.1.86:42001');
        assert.deepEqual(adb.serials(), [serial, '192.168.1.86:42001']);
    });

    it('an entry that adb keeps as offline is replaced, not waited for', async () => {
        const { adb, link, first } = await attached();

        adb.setState(first.serial, 'offline');
        assert.equal((await soon(link.connect())).serial, first.serial);
        assert.ok(adb.calls.includes(`disconnect ${first.serial}`));
    });

    it('a forward of the same phone under its old name does not stop the new one', async () => {
        const { adb, phone, link, first } = await attached();

        await forwardTo(first);
        phone.isReachable = false;
        await assert.rejects(async () => first.adb.run(['-s', first.serial, 'shell', 'ps']));
        phone.isReachable = true;
        phone.port = 42001;

        const again = await soon(link.connect());

        assert.ok(await forwardTo(again));
        assert.deepEqual(
            adb.forwards().map(({ serial }) => serial),
            ['192.168.1.86:42001'],
        );
    });
});
