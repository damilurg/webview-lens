// Pairing over Wi-Fi. The adb answers are recorded from adb 34.0.4 on Linux (a closed port, a listener
// that drops the connection, a missing port, a name that does not resolve) and, for a phone that
// answers, copied from adb's own source (client/adb_wifi.cpp, client/transport_mdns.cpp): no phone yet.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    connectPaired,
    findPairingAddress,
    isPhoneAddress,
    pairAndroid,
    pairingCode,
    parseMdnsServices,
    parsePaired,
} from '../src/node/adb-pair.ts';
import { type AdbRunner, createAdbProcess } from '../src/node/adb.ts';
import { configureLogging, type LogEntry } from '../src/node/logger.ts';

const CODE = '482915';
const GUID = 'adb-R5CR30ABCDE-x7Kq2z';
const PAIRING = '192.168.1.86:37099';
const CONNECT = '192.168.1.86:41235';
const WIFI_SERIAL = `${GUID}._adb-tls-connect._tcp`;
const PAIRED = `Enter pairing code: Successfully paired to ${PAIRING} [guid=${GUID}]\n`;
const NOW = { intervalMs: 0, autoConnectMs: 0, timeoutMs: 0 };

const services = (...lines: string[]) =>
    ['List of discovered mdns services', ...lines, ''].join('\n');
const devices = (...lines: string[]) => ['List of devices attached', ...lines, '', ''].join('\n');
const PAIRING_LINE = `${GUID}\t_adb-tls-pairing._tcp\t${PAIRING}`;
const CONNECT_LINE = `${GUID}\t_adb-tls-connect._tcp\t${CONNECT}`;
const ONLINE_LINE = `${WIFI_SERIAL} device product:panther model:Pixel_7 device:panther transport_id:3`;

/** An adb whose answers are fixed by the call; it keeps the calls it got. */
const fakeAdb = (answers: Record<string, string | (() => string)>) => {
    const calls: string[] = [];
    const run: AdbRunner = (args) => {
        const call = args.join(' ');
        const answer = answers[call];

        calls.push(call);
        if (answer === undefined) throw new Error(`Command failed: adb ${call}`);

        return typeof answer === 'string' ? answer : answer();
    };

    return { run, calls };
};

describe('parseMdnsServices', () => {
    it('reads pairing and connection services, with and without the final dot', () => {
        assert.deepEqual(
            parseMdnsServices(
                services(PAIRING_LINE, `${GUID}\t_adb-tls-connect._tcp.\t${CONNECT}\r`),
            ),
            [
                { instance: GUID, kind: 'pairing', address: PAIRING },
                { instance: GUID, kind: 'connect', address: CONNECT },
            ],
        );
    });

    it('a name with a space, which adb gives after a name conflict', () => {
        assert.deepEqual(
            parseMdnsServices(services(`${GUID} (2)\t_adb-tls-connect._tcp\t${CONNECT}`)),
            [{ instance: `${GUID} (2)`, kind: 'connect', address: CONNECT }],
        );
    });

    it('other services, the header and lines without an address are skipped', () => {
        assert.deepEqual(
            parseMdnsServices(
                services(
                    `adb-OLD\t_adb._tcp\t192.168.1.7:5555`,
                    `${GUID}\t_adb-tls-pairing._tcp\t`,
                ),
            ),
            [],
        );
        assert.deepEqual(parseMdnsServices(''), []);
    });
});

describe('isPhoneAddress', () => {
    it('host:port as the phone shows it', () => {
        for (const address of [PAIRING, '[fe80::1%en0]:37099', 'pixel.local:1']) {
            assert.equal(isPhoneAddress(address), true, address);
        }
    });

    it('not an address: no port, a port out of range, an adb option, a pairing code', () => {
        for (const text of [
            '192.168.1.86',
            '192.168.1.86:',
            '192.168.1.86:70000',
            '192.168.1.86:0',
            '-L:1',
            '--help:1',
            'a b:1',
            CODE,
            '',
        ]) {
            assert.equal(isPhoneAddress(text), false, text);
        }
    });
});

describe('pairingCode', () => {
    it('six digits, also typed in groups', () => {
        assert.equal(pairingCode(` ${CODE}\r`), CODE);
        assert.equal(pairingCode('482 915'), CODE);
    });

    it('anything else is refused', () => {
        for (const text of ['', '48291', '4829155', '48291a']) {
            assert.equal(pairingCode(text), undefined, text);
        }
    });
});

describe('parsePaired', () => {
    it('the name of the paired phone', () => {
        assert.deepEqual(parsePaired(PAIRED), { guid: GUID });
        assert.deepEqual(parsePaired(`Successfully paired to ${PAIRING}`), {});
    });

    it('adb ends with code 0 and the failure in its text: not paired', () => {
        for (const text of [
            'Enter pairing code: Failed: Wrong password or connection was dropped.',
            'Enter pairing code: Failed: Unable to start pairing client.',
            'Failed: Successfully paired but server returned unknown response=1',
            '',
        ]) {
            assert.equal(parsePaired(text), undefined, text);
        }
    });
});

describe('findPairingAddress', () => {
    it('waits until the phone shows its pairing dialog', async () => {
        let looks = 0;
        const { run } = fakeAdb({
            'mdns services': () => {
                looks += 1;

                return looks < 3 ? services(CONNECT_LINE) : services(CONNECT_LINE, PAIRING_LINE);
            },
        });

        assert.equal(await findPairingAddress({ run, intervalMs: 0, timeoutMs: 5000 }), PAIRING);
        assert.equal(looks, 3);
    });

    it('two phones with the dialog open: does not guess', async () => {
        const { run } = fakeAdb({
            'mdns services': services(
                PAIRING_LINE,
                'adb-OTHER-1\t_adb-tls-pairing._tcp\t10.0.0.7:4000',
            ),
        });

        await assert.rejects(
            findPairingAddress({ run, ...NOW }),
            /192\.168\.1\.86:37099, 10\.0\.0\.7:4000.*pair android/s,
        );
    });

    it('one phone listed twice is one phone', async () => {
        const { run } = fakeAdb({ 'mdns services': services(PAIRING_LINE, PAIRING_LINE) });

        assert.equal(await findPairingAddress({ run, ...NOW }), PAIRING);
    });

    it('nobody announced (many office networks block it): asks for the address', async () => {
        const { run } = fakeAdb({ 'mdns services': services() });

        await assert.rejects(
            findPairingAddress({ run, ...NOW }),
            /pair android 192\.168\.1\.86:37099/,
        );
    });

    it('an adb without mdns is too old to pair', async () => {
        const run: AdbRunner = () => {
            throw new Error('Command failed: adb mdns services\nadb: unknown command mdns');
        };

        await assert.rejects(findPairingAddress({ run, ...NOW }), /platform-tools 30/);
    });
});

describe('connectPaired', () => {
    const phone = { guid: GUID, address: PAIRING };

    it('adb connected by itself: nothing else is called', async () => {
        const { run, calls } = fakeAdb({ 'devices -l': devices(ONLINE_LINE) });

        assert.deepEqual(await connectPaired({ ...phone, run, ...NOW }), {
            serial: WIFI_SERIAL,
            state: 'device',
            transport: 'wifi',
            model: 'Pixel 7',
        });
        assert.deepEqual(calls, ['devices -l']);
    });

    it('it did not: connects to the address the phone announced, not to the pairing one', async () => {
        let connected = false;
        const { run, calls } = fakeAdb({
            'devices -l': () =>
                connected
                    ? devices(`${CONNECT}     device product:p model:Pixel_7 transport_id:4`)
                    : devices('R5CR30ABCDE            device usb:1-1 model:Pixel_7 transport_id:1'),
            'mdns services': services(
                'adb-OTHER-1\t_adb-tls-connect._tcp\t10.0.0.7:4000',
                CONNECT_LINE,
            ),
            [`connect ${CONNECT}`]: () => {
                connected = true;

                return `connected to ${CONNECT}\n`;
            },
        });
        const device = await connectPaired({
            ...phone,
            run,
            intervalMs: 0,
            autoConnectMs: 0,
            timeoutMs: 5000,
        });

        assert.equal(device?.serial, CONNECT);
        assert.equal(calls.filter((call) => call.startsWith('connect')).length, 1);
    });

    it('a failed connect ends with code 0 and leaves an offline entry: the entry is removed', async () => {
        const { run, calls } = fakeAdb({
            'devices -l': devices(),
            'mdns services': services(CONNECT_LINE),
            [`connect ${CONNECT}`]: `failed to connect to ${CONNECT}\n`,
            [`disconnect ${CONNECT}`]: `disconnected ${CONNECT}\n`,
        });

        assert.equal(await connectPaired({ ...phone, run, ...NOW }), undefined);
        assert.equal(calls.at(-1), `disconnect ${CONNECT}`);
    });

    it('another phone on Wi-Fi is not the one just paired', async () => {
        const { run } = fakeAdb({
            'devices -l': devices('10.0.0.7:4000 device model:Other transport_id:9'),
            'mdns services': services(),
        });

        assert.equal(await connectPaired({ ...phone, run, ...NOW }), undefined);
    });
});

describe('pairAndroid', () => {
    const online = {
        'mdns services': services(PAIRING_LINE, CONNECT_LINE),
        'devices -l': devices(ONLINE_LINE),
    };
    const pairing = (answer: string | (() => string), adb = fakeAdb(online)) => {
        const seen: { code: string; args: string[] }[] = [];
        const lines: string[] = [];

        return {
            seen,
            lines,
            adb,
            start: ({ address, code = CODE }: { address?: string; code?: string } = {}) =>
                pairAndroid({
                    ...(address ? { address } : {}),
                    askCode: () => Promise.resolve(code),
                    log: (line) => lines.push(line),
                    run: adb.run,
                    runWithInput: (input) => (args) => {
                        seen.push({ code: input, args });

                        return typeof answer === 'string' ? answer : answer();
                    },
                    ...NOW,
                }),
        };
    };

    it('finds the phone, pairs and connects; the code goes to adb through stdin only', async () => {
        const { seen, start, adb, lines } = pairing(PAIRED);

        assert.equal((await start()).serial, WIFI_SERIAL);
        assert.deepEqual(seen, [{ code: `${CODE}\n`, args: ['pair', PAIRING] }]);
        assert.doesNotMatch(JSON.stringify([adb.calls, lines]), new RegExp(CODE));
        assert.match(lines.join('\n'), /192\.168\.1\.86:37099/);
    });

    it('with an address it does not look for the phone', async () => {
        const { seen, start, adb } = pairing(PAIRED);

        await start({ address: PAIRING });
        assert.deepEqual(seen[0]?.args, ['pair', PAIRING]);
        assert.equal(adb.calls.includes('mdns services'), false);
    });

    it('a code that is not six digits never reaches adb, and the message does not repeat it', async () => {
        const { seen, start } = pairing(PAIRED);

        await assert.rejects(
            start({ code: '99887' }),
            (error: Error) => /6 digits/.test(error.message) && !error.message.includes('99887'),
        );
        assert.deepEqual(seen, []);
    });

    it('a wrong code: says to open the dialog again, which gives a new code and port', async () => {
        const { start } = pairing(
            'Enter pairing code: Failed: Wrong password or connection was dropped.\n',
        );

        await assert.rejects(start(), /code did not match.*new code/s);
    });

    it('nobody at the address: same network, open dialog', async () => {
        const { start } = pairing('Enter pairing code: Failed: Unable to start pairing client.\n');

        await assert.rejects(start(), /No answer at 192\.168\.1\.86:37099.*same Wi-Fi/s);
    });

    it('newer adb (34.0.5+) fails without the reason: names both', async () => {
        const { start } = pairing(() => {
            throw new Error(
                "Command failed: adb pair\nerror: protocol fault (couldn't read status message): Success",
            );
        });

        await assert.rejects(start(), /code.*same Wi-Fi/s);
    });

    it('an adb without pair is too old', async () => {
        const { start } = pairing(() => {
            throw new Error('Command failed: adb pair\nadb: unknown command pair');
        });

        await assert.rejects(start({ address: PAIRING }), /platform-tools 30/);
    });

    it('a failure nobody has seen is shown, without the code', async () => {
        const { start } = pairing(() => {
            throw new Error(`Command failed: adb pair\nadb: strange ${CODE} thing`);
        });

        await assert.rejects(
            start(),
            (error: Error) => /strange/.test(error.message) && !error.message.includes(CODE),
        );
    });

    it('paired but not connected: says where the connection address is', async () => {
        const { start } = pairing(
            PAIRED,
            fakeAdb({ 'devices -l': devices(), 'mdns services': services(PAIRING_LINE) }),
        );

        await assert.rejects(start(), /Paired.*IP address & Port.*connect/s);
    });

    it('the library log has the call and not the code', async () => {
        const entries: LogEntry[] = [];
        const reset = configureLogging({ sinks: [{ sink: (entry) => entries.push(entry) }] });

        try {
            await pairAndroid({
                address: PAIRING,
                askCode: () => Promise.resolve(CODE),
                run: fakeAdb(online).run,
                // Node stands in for adb: the real process code runs, input and log included.
                runWithInput: (input) =>
                    createAdbProcess({ resolve: () => process.execPath, input }),
                ...NOW,
            }).catch(() => undefined);
        } finally {
            reset();
        }
        assert.ok(entries.some(({ message }) => message.includes(`pair ${PAIRING}`)));
        assert.doesNotMatch(JSON.stringify(entries), new RegExp(CODE));
    });
});
