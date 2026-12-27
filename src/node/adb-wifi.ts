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

import { pause } from '../core/scope.ts';
import { errorMessage, sleep } from '../shared/utils.ts';
import { isConnected, isPhoneAddress, parseMdnsServices } from './adb-pair.ts';
import { type ListedAdbDevice, parseDeviceList } from './adb.ts';
import { type Adb, type AsyncAdbRunner, createAsyncAdbProcess, processAdb } from './adb-async.ts';
import { listPages } from './cdp.ts';
import { describeAdbError } from './device.ts';
import { createLogger } from './logger.ts';

const wifiLog = createLogger('wifi');

/** A phone on a working network answers in milliseconds; a call to one that is gone hangs. */
const PHONE_TIMEOUT_MS = 5000;

export interface WifiPhone {
    /** Which phone it is: `ro.serialno`, the same after each connect(). */
    id: string;
    /** What adb calls the phone now. It can differ after each connect(). */
    serial: string;
    /** adb, watched: a call the phone does not answer settles `lost`, and `lost` ends the others. */
    adb: Adb;
    /** Aborted once the connection is gone. */
    lost: AbortSignal;
    /** Checks the phone while a page is attached and nothing else calls adb. Returns the stop. */
    watch(port: string | number): () => void;
}

export interface WifiLink {
    /** The phone, as soon as it answers over Wi-Fi; after a drop, the same phone again. */
    connect(signal?: AbortSignal): Promise<WifiPhone>;
}

export interface WifiLinkOptions {
    /** From --serial: an address, an mDNS name or the id the phone has on a cable. */
    serial?: string;
    adb?: Adb;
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
    adb: { run, atExit } = {
        ...processAdb,
        run: createAsyncAdbProcess({ timeoutMs: PHONE_TIMEOUT_MS }),
    },
    listPages: listPagesFn = listPages,
    log = wifiLog.info,
    warn = wifiLog.warn,
    intervalMs = 2000,
    adviceAfterMs = 15_000,
}: WifiLinkOptions = {}): WifiLink => {
    let known: Wanted | undefined;
    let isLost = false;
    let warnedAbout: string | undefined;
    /** The dead connection being closed: a new one waits for that. */
    let closing: Promise<unknown> | undefined;
    /** Ends the calls of connect(). */
    let stop: AbortSignal | undefined;

    /** An adb call whose failure means "no": the phone is gone, or there is nothing to close. */
    const attempt = async (
        args: string[],
        options = stop ? { signal: stop } : {},
    ): Promise<string | undefined> => {
        try {
            return await run(args, options);
        } catch (error) {
            wifiLog.debug(`adb ${args[0] === '-s' ? args.slice(2).join(' ') : args.join(' ')}`, {
                failed: errorMessage(error).split('\n')[0],
            });

            return undefined;
        }
    };
    const property = async (serial: string, name: string): Promise<string | undefined> =>
        (await attempt(['-s', serial, 'shell', 'getprop', name]))?.trim();

    /** Who answers at `serial`; undefined when nobody does. */
    const idOf = async (serial: string): Promise<string | undefined> => {
        const id = await property(serial, 'ro.serialno');

        return id === '' ? serial : id;
    };

    /** Where the phone announces itself now, then where it was. */
    const addressesOf = async ({ id, serial, address }: Wanted): Promise<string[]> => {
        const announced = parseMdnsServices((await attempt(['mdns', 'services'])) ?? '')
            .filter(
                ({ kind, instance }) =>
                    kind === 'connect' &&
                    (instance.startsWith(`adb-${id}-`) || serial.startsWith(`${instance}.`)),
            )
            .map((service) => service.address);

        return [...new Set([...announced, ...(address ? [address] : [])])];
    };

    /** Connects to `address`, and lets go of a phone that is not the known one. */
    const connectTo = async (address: string): Promise<Phone | undefined> => {
        const output = (await attempt(['connect', address])) ?? '';

        if (!isConnected(output)) {
            // A failed connect can leave an offline entry behind.
            await attempt(['disconnect', address]);

            return undefined;
        }

        const id = await idOf(address);

        if (id !== undefined && (!known || known.id === id)) {
            return { id, serial: address, state: 'device', transport: 'wifi' };
        }
        // An entry that does not answer would keep the next `connect` from trying. A connection to
        // another phone that was there before is someone's: it stays.
        if (id === undefined || output.startsWith('connected')) {
            await attempt(['disconnect', address]);
        }

        return undefined;
    };

    const wanted = (): Wanted | undefined => {
        if (known) return known;
        if (given === undefined) return undefined;

        return { id: given, serial: given, ...(isPhoneAddress(given) ? { address: given } : {}) };
    };

    /** The phone, or what to say while there is none. */
    const find = async (): Promise<Phone | string> => {
        const listed = parseDeviceList(
            await run(['devices', '-l'], stop ? { signal: stop } : {}),
        ).filter(({ transport }) => transport === 'wifi');
        const phones: Phone[] = [];

        for (const device of listed) {
            const id = device.state === 'device' ? await idOf(device.serial) : undefined;

            if (id !== undefined) phones.push({ ...device, id });
        }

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
        for (const address of await addressesOf(target)) {
            const phone = await connectTo(address);

            if (phone) return phone;
        }

        return known ? STILL_LOST : `Phone "${target.serial}" does not answer. ${NO_PHONE}`;
    };

    const sayLost = () => {
        if (isLost) return;
        isLost = true;
        log('The Wi-Fi connection to the phone is lost, connecting again…');
    };

    const warnIfPlain = async (serial: string) => {
        const port = isPhoneAddress(serial) ? serial.split(':').at(-1) : undefined;

        if (warnedAbout === serial || !port) return;
        if ((await property(serial, 'service.adb.tcp.port')) !== port) return;
        warnedAbout = serial;
        warn(
            'This connection is not encrypted (adb tcpip): the page and its cookies cross the Wi-Fi in the clear. Use Wireless debugging instead: webview-lens pair android',
        );
    };

    const attach = async ({ id, serial, model }: Phone): Promise<WifiPhone> => {
        if (isLost) log(`The phone is back over Wi-Fi (${serial})`);
        if (!known) log(`Phone over Wi-Fi: ${model ?? 'connected'} (${serial})`);
        isLost = false;

        const address = isPhoneAddress(serial)
            ? serial
            : ((await addressesOf({ id, serial }))[0] ?? known?.address);

        known = { id, serial, ...(address ? { address } : {}) };
        await warnIfPlain(serial);

        const lost = new AbortController();
        const answers = async () =>
            (await attempt(['-s', serial, 'shell', 'echo', 'ok'])) !== undefined;
        const lose = () => {
            if (lost.signal.aborted) return;
            lost.abort();
            sayLost();
            // Takes the port forwards of the phone along, also when the command is being stopped.
            closing = attempt(['disconnect', serial], {});
        };
        const watched: AsyncAdbRunner = async (args, { signal } = {}) => {
            const ended =
                signal && signal !== lost.signal
                    ? AbortSignal.any([signal, lost.signal])
                    : lost.signal;

            try {
                const output = await run(args, { signal: ended });
                const isReady = () =>
                    parseDeviceList(output).some(
                        (device) => device.serial === serial && device.state === 'device',
                    );

                if (args[0] === 'devices' && !isReady()) lose();

                return output;
            } catch (error) {
                if (!ended.aborted && !(await answers())) lose();
                throw error;
            }
        };

        return {
            id,
            serial,
            adb: { run: watched, atExit },
            lost: lost.signal,
            watch: (port) => {
                let isOver = false;
                const check = async () => {
                    for (;;) {
                        await sleep(intervalMs);
                        if (isOver || lost.signal.aborted) return;

                        const isSilent = (await listPagesFn(port)) === null;

                        // An app in the background can be frozen: then the phone still answers.
                        if (!isSilent || isOver || (await answers())) continue;
                        // Stopped while the phone was asked: whoever stopped it looks by itself.
                        if (!isOver) lose();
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
        connect: async (signal = new AbortController().signal) => {
            const started = Date.now();
            let lastHint = '';

            stop = signal;

            for (;;) {
                let hint: string;

                await closing;
                signal.throwIfAborted();
                try {
                    const found = await find();

                    if (typeof found !== 'string') return await attach(found);
                    hint = found;
                } catch (error) {
                    signal.throwIfAborted();
                    hint = describeAdbError(error);
                }
                if (known) sayLost();

                const isTime = !known || Date.now() - started >= adviceAfterMs;

                if (isTime && hint !== lastHint) {
                    log(`… ${hint}`);
                    lastHint = hint;
                }
                await pause(intervalMs, signal);
            }
        },
    };
};
