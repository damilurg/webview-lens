// Which phone it is, whatever adb calls it: the serial changes between a cable, a network address
// and an mDNS name, `ro.serialno` does not.

import { parseForwards, transportOf } from './adb.ts';
import { type Adb, adbFor } from './adb-async.ts';

export interface KnownPhone {
    id: string;
    /** What adb calls it now. */
    serial: string;
}

/** The stable id of the phone at `serial`; undefined when it does not answer. */
export const phoneId = async (
    serial: string,
    adb: Adb,
    signal: AbortSignal,
): Promise<string | undefined> => {
    // Emulators can share one.
    if (transportOf(serial) === 'emulator') return serial;
    try {
        const id = (
            await adbFor(serial, adb).run(['shell', 'getprop', 'ro.serialno'], { signal })
        ).trim();

        return id && id !== 'unknown' ? id : serial;
    } catch {
        signal.throwIfAborted();

        return undefined;
    }
};

/** The phone behind the forwarded `port`; undefined when adb has no such forward. */
export const phoneBehind = async (
    port: string | number,
    adb: Adb,
    signal: AbortSignal,
): Promise<KnownPhone | undefined> => {
    const serial = parseForwards(await adb.run(['forward', '--list'], { signal })).find(
        ({ local }) => local === `tcp:${port}`,
    )?.serial;

    return serial ? { id: (await phoneId(serial, adb, signal)) ?? serial, serial } : undefined;
};

/** What a command says while its phone is away and others are there. */
export const waitingForPhone = (id: string, others: readonly string[]): string =>
    `Waiting for phone "${id}", which this command started with (connected: ${others.join(', ')}). To work with another phone, stop this command and start it again`;
