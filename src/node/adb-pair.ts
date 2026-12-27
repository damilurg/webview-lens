// Android over Wi-Fi: pairing by the code from Settings → Developer options → Wireless debugging
// (Android 11+, platform-tools 30+), then the connection.
//
// The phone uses two ports: one for pairing, open only while its dialog is on screen, and one for the
// connection. It announces both over mDNS, and the adb server connects a paired phone by itself when
// it hears the second. Many office networks block mDNS, so the pairing address can also be given.
//
// The code is a one-time secret: it goes to adb through stdin, never as an argument (`ps` shows
// those), and never into a message or the log.

import { errorMessage, sleep } from '../shared/utils.ts';
import { type ListedAdbDevice, parseDeviceList } from './adb.ts';
import { type AsyncAdbRunner, createAsyncAdbProcess, runAdbAsync } from './adb-async.ts';
import { createLogger } from './logger.ts';

const debug = createLogger('pair').debug;

const EXAMPLE = '192.168.1.86:37099';
const TOO_OLD =
    'This adb cannot pair over Wi-Fi: install Android platform-tools 30 or newer, then run `adb kill-server`';

export interface MdnsService {
    /** `adb-<serial>-<random>`: the same for both services of a phone, and in adb's answer to `pair`. */
    instance: string;
    kind: 'pairing' | 'connect';
    address: string;
}

/** `192.168.1.86:37099`, as the phone shows it. Never an option for adb (no leading dash). */
export const isPhoneAddress = (text: string): boolean => {
    const port = Number(text.match(/^(?:\[[\w.:%-]+\]|\w[\w.-]*):(\d{1,5})$/)?.[1]);

    return port > 0 && port <= 65_535;
};

/** Phones that announce Wi-Fi debugging, from `adb mdns services` (name, service, address by tabs). */
export const parseMdnsServices = (output: string): MdnsService[] =>
    output.split(/\r?\n/).flatMap((line): MdnsService[] => {
        const [instance, service = '', address = ''] = line.trim().split('\t');
        const kind = service.match(/^_adb-tls-(pairing|connect)\._tcp\.?$/)?.[1];

        if (!instance || !isPhoneAddress(address)) return [];
        if (kind !== 'pairing' && kind !== 'connect') return [];

        return [{ instance, kind, address }];
    });

/** The six digits, also when typed in groups. */
export const pairingCode = (text: string): string | undefined =>
    text.replace(/\s/g, '').match(/^\d{6}$/)?.[0];

/** adb's answer to `pair`, or undefined when it did not pair: until 34.0.5 a failure ends with code 0. */
export const parsePaired = (output: string): { guid?: string } | undefined => {
    const match = output.match(/Successfully paired to \S+(?: \[guid=([^\]]+)\])?/);

    if (!match) return undefined;

    return match[1] ? { guid: match[1] } : {};
};

/** What adb said on stdout and stderr when a call failed. */
const failureText = (error: unknown): string => {
    const stdout =
        error instanceof Error && 'stdout' in error && typeof error.stdout === 'string'
            ? error.stdout
            : '';

    return `${errorMessage(error)}\n${stdout}`.trim();
};

const describeFailure = (text: string, address: string): string => {
    const again = 'Open "Pair device with pairing code" again: it shows a new code and a new port';
    const network = `Check that the phone and this computer are on the same Wi-Fi, that the network lets devices reach each other, and that the pairing dialog is open and shows ${address}`;

    if (text.includes('unknown command')) return TOO_OLD;
    if (text.includes('Wrong password')) {
        return `The pairing code did not match, or the dialog on the phone was closed. ${again}`;
    }
    if (text.includes('Unable to start pairing client') || text.includes('did not answer')) {
        return `No answer at ${address}. ${network}`;
    }
    // platform-tools 34.0.5 and newer end with an error that does not say which of the two it was.
    if (text.includes('protocol fault')) {
        return `Not paired: a wrong pairing code, or no answer from the phone. ${again}. ${network}`;
    }

    return `adb did not pair: ${text.split('\n').at(-1) ?? ''}`;
};

export interface WaitOptions {
    run?: AsyncAdbRunner;
    timeoutMs?: number;
    intervalMs?: number;
}

/** The address of the phone whose pairing dialog is open, as soon as one announces it. */
export const findPairingAddress = async ({
    run = runAdbAsync,
    timeoutMs = 120_000,
    intervalMs = 1000,
}: WaitOptions = {}): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    const list = async (): Promise<MdnsService[]> => {
        try {
            return parseMdnsServices(await run(['mdns', 'services']));
        } catch (error) {
            const text = failureText(error);

            if (text.includes('unknown command')) throw new Error(TOO_OLD, { cause: error });
            throw error;
        }
    };

    for (;;) {
        const pairing = (await list()).filter(({ kind }) => kind === 'pairing');
        const [address, ...others] = new Set(pairing.map((service) => service.address));

        if (address && others.length === 0) return address;
        if (address) {
            throw new Error(
                `Several phones show a pairing dialog (${[address, ...others].join(', ')}). Pass the address from yours: webview-lens pair android <IP:port>`,
            );
        }
        if (Date.now() >= deadline) {
            throw new Error(
                `No phone with an open pairing dialog was found. Some networks block the search: pass the address from the dialog, such as webview-lens pair android ${EXAMPLE}`,
            );
        }
        await sleep(intervalMs);
    }
};

/** Whether `adb connect` connected: it ends with code 0 also when it fails. */
export const isConnected = (output: string): boolean => /^(?:already )?connected to/m.test(output);

const hostOf = (address: string): string => address.slice(0, address.lastIndexOf(':'));

export interface ConnectPairedOptions extends WaitOptions {
    guid?: string;
    /** The pairing address: the connection has the same host and another port. */
    address: string;
    /** How long adb gets to connect by itself before it is told to. */
    autoConnectMs?: number;
}

/** The phone just paired, once adb lists it as ready, or undefined when it does not connect. */
export const connectPaired = async ({
    guid,
    address,
    run = runAdbAsync,
    autoConnectMs = 4000,
    timeoutMs = 20_000,
    intervalMs = 1000,
}: ConnectPairedOptions): Promise<ListedAdbDevice | undefined> => {
    const started = Date.now();
    const isIt = (name: string, at: string) =>
        (guid !== undefined && name.startsWith(guid)) || hostOf(at) === hostOf(address);
    const connect = async (): Promise<void> => {
        const service = parseMdnsServices(await run(['mdns', 'services'])).find(
            ({ kind, instance, address: at }) => kind === 'connect' && isIt(instance, at),
        );

        if (!service) return;
        // A failed connect can leave an offline entry behind.
        if (isConnected(await run(['connect', service.address]))) return;
        await run(['disconnect', service.address]);
    };

    for (;;) {
        const now = Date.now();
        const ready = async () =>
            parseDeviceList(await run(['devices', '-l'])).find(
                ({ serial, state, transport }) =>
                    state === 'device' && transport === 'wifi' && isIt(serial, serial),
            );

        try {
            const device = await ready();

            if (device) return device;
            if (now - started >= autoConnectMs) await connect();
        } catch (error) {
            debug('not connected yet', { reason: errorMessage(error).split('\n')[0] });
        }
        if (now - started >= timeoutMs) return undefined;
        await sleep(intervalMs);
    }
};

export interface PairAndroidOptions extends Omit<ConnectPairedOptions, 'guid' | 'address'> {
    /** From the pairing dialog. Without it the phone is looked for on the network. */
    address?: string;
    askCode: (address: string) => Promise<string>;
    log?: (line: string) => void;
    /** How to call adb by hand, for the hint when the phone does not connect. */
    adbPath?: string;
    /** An adb that gets `input` on stdin. */
    runWithInput?: (input: string) => AsyncAdbRunner;
}

/** Pairs a phone by its code and connects it. Throws with what to do when either does not work. */
export const pairAndroid = async ({
    address: given,
    askCode,
    log = () => undefined,
    adbPath = 'adb',
    runWithInput = (input) => createAsyncAdbProcess({ input, timeoutMs: 30_000 }),
    ...waiting
}: PairAndroidOptions): Promise<ListedAdbDevice> => {
    const address = given ?? (await findPairingAddress(waiting));

    if (!given) log(`Phone found at ${address}: its dialog must show the same address`);

    const code = pairingCode(await askCode(address));

    if (!code) throw new Error('The pairing code is the 6 digits in the dialog on the phone');

    const pair = async (): Promise<string> => {
        try {
            return await runWithInput(`${code}\n`)(['pair', address]);
        } catch (error) {
            return failureText(error);
        }
    };
    const output = await pair();
    const paired = parsePaired(output);

    if (!paired) {
        // Without a cause: its text could repeat the code.
        throw new Error(describeFailure(output, address).replaceAll(code, '******'));
    }
    log('Paired. Waiting for the connection…');

    const device = await connectPaired({ ...waiting, ...paired, address });

    if (device) return device;
    throw new Error(
        `Paired, but the phone did not connect. On the phone open Settings → Developer options → Wireless debugging, take "IP address & Port" (not from the pairing dialog) and run: ${adbPath.includes(' ') ? `"${adbPath}"` : adbPath} connect <IP:port>`,
    );
};
