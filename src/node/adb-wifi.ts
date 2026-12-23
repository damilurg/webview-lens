// A phone kept over Wi-Fi for `dev --transport wifi`: which one it is, whether it still answers, and
// connecting it again after the network dropped.
//
// adb does not tell when the network drops. With the link to the phone taken down, adb 34.0.4 went on
// listing it as "device", kept the forwarded port open, and every call to the phone hung. So the
// page port is asked, and when it is silent, the phone itself. Then the dead connection is closed on
// this side: that ends the sockets to the page, which would otherwise stay half-open.
//
// A phone that comes back can have another port (Wireless debugging was off and on), another address
// or the name adb gives it over mDNS, so it is known by `ro.serialno`, never by its place in the list.

import { errorMessage, sleep } from '../shared/utils.ts';
import { isConnected, isPhoneAddress, parseMdnsServices } from './adb-pair.ts';
import { type AdbRunner, createAdbProcess, type ListedAdbDevice, parseDeviceList } from './adb.ts';
import { listPages } from './cdp.ts';
import { describeAdbError } from './device.ts';
import { createLogger } from './logger.ts';

const wifiLog = createLogger('wifi');

/** A phone on a working network answers in milliseconds; a call to one that is gone hangs. */
const PHONE_TIMEOUT_MS = 5000;

export interface WifiPhone {
    /** What adb calls the phone now. It can differ after each connect(). */
    serial: string;
    /** adb, watched: a call the phone does not answer settles `lost`. */
    run: AdbRunner;
    /** Aborted once the connection is gone. */
    lost: AbortSignal;
    /** Checks the phone while a page is attached and nothing else calls adb. Returns the stop. */
    watch(port: string | number): () => void;
}

export interface WifiLink {
    /** The phone, as soon as it answers over Wi-Fi; after a drop, the same phone again. */
    connect(): Promise<WifiPhone>;
}

export interface WifiLinkOptions {
    /** From --serial: an address, an mDNS name or the id the phone has on a cable. */
    serial?: string;
    run?: AdbRunner;
    listPages?: typeof listPages;
    log?: (line: string) => void;
    warn?: (line: string) => void;
    intervalMs?: number;
    /** How long a drop lasts before the terminal says what to check: most end by themselves. */
    adviceAfterMs?: number;
}

/** The phone to look for. `id` is `ro.serialno`, or what --serial gave. */
interface Wanted {
    id: string;
    serial: string;
    address?: string;
}

interface Phone extends ListedAdbDevice {
    id: string;
}

const NO_PHONE =
    'No phone over Wi-Fi: turn on Wireless debugging in its Developer options, on the same Wi-Fi as this computer. For the first time, run in another terminal: webview-lens pair android';
const STILL_LOST =
    'The phone does not answer yet: check that it is awake and on the same Wi-Fi, and that Wireless debugging is on. If its port is new and the network blocks the search, run: adb connect <IP:port> from the Wireless debugging screen';

export const createWifiLink = ({
    serial: given,
    run = createAdbProcess({ timeoutMs: PHONE_TIMEOUT_MS }),
    listPages: listPagesFn = listPages,
    log = wifiLog.info,
    warn = wifiLog.warn,
    intervalMs = 2000,
    adviceAfterMs = 15_000,
}: WifiLinkOptions = {}): WifiLink => {
    let known: Wanted | undefined;
    let isLost = false;
    let warnedAbout: string | undefined;

    /** An adb call whose failure means "no": the phone is gone, or there is nothing to close. */
    const attempt = (args: string[]): string | undefined => {
        try {
            return run(args);
        } catch (error) {
            wifiLog.debug(`adb ${args[0] === '-s' ? args.slice(2).join(' ') : args.join(' ')}`, {
                failed: errorMessage(error).split('\n')[0],
            });

            return undefined;
        }
    };
    const property = (serial: string, name: string): string | undefined =>
        attempt(['-s', serial, 'shell', 'getprop', name])?.trim();

    /** Who answers at `serial`; undefined when nobody does. */
    const idOf = (serial: string): string | undefined => {
        const id = property(serial, 'ro.serialno');

        return id === '' ? serial : id;
    };

    /** Where the phone announces itself now, then where it was. */
    const addressesOf = ({ id, serial, address }: Wanted): string[] => {
        const announced = parseMdnsServices(attempt(['mdns', 'services']) ?? '')
            .filter(
                ({ kind, instance }) =>
                    kind === 'connect' &&
                    (instance.startsWith(`adb-${id}-`) || serial.startsWith(`${instance}.`)),
            )
            .map((service) => service.address);

        return [...new Set([...announced, ...(address ? [address] : [])])];
    };

    /** Connects to `address`, and lets go of a phone that is not the known one. */
    const connectTo = (address: string): Phone | undefined => {
        const output = attempt(['connect', address]) ?? '';

        if (!isConnected(output)) {
            // A failed connect can leave an offline entry behind.
            attempt(['disconnect', address]);

            return undefined;
        }

        const id = idOf(address);

        if (id !== undefined && (!known || known.id === id)) {
            return { id, serial: address, state: 'device', transport: 'wifi' };
        }
        // An entry that does not answer would keep the next `connect` from trying. A connection to
        // another phone that was there before is someone's: it stays.
        if (id === undefined || output.startsWith('connected')) attempt(['disconnect', address]);

        return undefined;
    };

    const wanted = (): Wanted | undefined => {
        if (known) return known;
        if (given === undefined) return undefined;

        return { id: given, serial: given, ...(isPhoneAddress(given) ? { address: given } : {}) };
    };

    /** The phone, or what to say while there is none. */
    const find = (): Phone | string => {
        const listed = parseDeviceList(run(['devices', '-l'])).filter(
            ({ transport }) => transport === 'wifi',
        );
        const phones = listed.flatMap((device): Phone[] => {
            const id = device.state === 'device' ? idOf(device.serial) : undefined;

            return id === undefined ? [] : [{ ...device, id }];
        });
        const target = wanted();

        if (listed.some(({ state }) => state === 'unauthorized') && phones.length === 0) {
            return 'The phone has not allowed debugging: confirm the question on its screen';
        }
        if (!target) {
            const [first, ...others] = new Map(
                phones.toReversed().map((phone) => [phone.id, phone]),
            ).values();

            if (!first) return NO_PHONE;
            if (others.length === 0) return first;

            return `Several phones over Wi-Fi (${phones.map(({ serial }) => serial).join(', ')}): pass --serial "<id>"`;
        }

        const isIt = ({ id, serial }: Phone) =>
            id === target.id || (!known && serial === target.serial);
        const found =
            phones.find((phone) => isIt(phone) && phone.serial === target.serial) ??
            phones.find(isIt);

        if (found) return found;
        for (const address of addressesOf(target)) {
            const phone = connectTo(address);

            if (phone) return phone;
        }

        return known ? STILL_LOST : `Phone "${target.serial}" does not answer. ${NO_PHONE}`;
    };

    const sayLost = () => {
        if (isLost) return;
        isLost = true;
        log('The Wi-Fi connection to the phone is lost, connecting again…');
    };

    const warnIfPlain = (serial: string) => {
        const port = isPhoneAddress(serial) ? serial.split(':').at(-1) : undefined;

        if (warnedAbout === serial || !port) return;
        if (property(serial, 'service.adb.tcp.port') !== port) return;
        warnedAbout = serial;
        warn(
            'This connection is not encrypted (adb tcpip): the page and its cookies cross the Wi-Fi in the clear. Use Wireless debugging instead: webview-lens pair android',
        );
    };

    const attach = ({ id, serial, model }: Phone): WifiPhone => {
        if (isLost) log(`The phone is back over Wi-Fi (${serial})`);
        if (!known) log(`Phone over Wi-Fi: ${model ?? 'connected'} (${serial})`);
        isLost = false;

        const address = isPhoneAddress(serial)
            ? serial
            : (addressesOf({ id, serial })[0] ?? known?.address);

        known = { id, serial, ...(address ? { address } : {}) };
        warnIfPlain(serial);

        const lost = new AbortController();
        const answers = () => attempt(['-s', serial, 'shell', 'echo', 'ok']) !== undefined;
        const lose = () => {
            if (lost.signal.aborted) return;
            lost.abort();
            sayLost();
            // Takes the port forwards of the phone along.
            attempt(['disconnect', serial]);
        };
        const watched: AdbRunner = (args) => {
            try {
                const output = run(args);
                const isReady = () =>
                    parseDeviceList(output).some(
                        (device) => device.serial === serial && device.state === 'device',
                    );

                if (args[0] === 'devices' && !isReady()) lose();

                return output;
            } catch (error) {
                if (!lost.signal.aborted && !answers()) lose();
                throw error;
            }
        };

        return {
            serial,
            run: watched,
            lost: lost.signal,
            watch: (port) => {
                let isOver = false;
                const check = async () => {
                    for (;;) {
                        await sleep(intervalMs);
                        if (isOver || lost.signal.aborted) return;

                        const isSilent = (await listPagesFn(port)) === null;

                        // An app in the background can be frozen: then the phone still answers.
                        if (isSilent && !isOver && !answers()) lose();
                    }
                };

                void check();

                return () => {
                    isOver = true;
                };
            },
        };
    };

    return {
        connect: async () => {
            const started = Date.now();
            let lastHint = '';

            for (;;) {
                let hint: string;

                try {
                    const found = find();

                    if (typeof found !== 'string') return attach(found);
                    hint = found;
                } catch (error) {
                    hint = describeAdbError(error);
                }
                if (known) sayLost();

                const isTime = !known || Date.now() - started >= adviceAfterMs;

                if (isTime && hint !== lastHint) {
                    log(`… ${hint}`);
                    lastHint = hint;
                }
                await sleep(intervalMs);
            }
        },
    };
};
