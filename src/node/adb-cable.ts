// The phone `dev` works with when adb is left to connect it: on a cable, an emulator, or one that
// was connected over Wi-Fi by hand. The page that `dev` found first decides which phone it is, and
// that one stays: another phone plugged in later never gets the local page or the stand's cookies.

import { pause } from '../core/scope.ts';
import { describeDevices, parseDevices, parseForwards, transportOf } from './adb.ts';
import { type Adb, adbFor, processAdb } from './adb-async.ts';
import { describeAdbError } from './device.ts';
import { createLogger } from './logger.ts';

const cableLog = createLogger('cable');

export interface CablePhone {
    /** Which phone it is; unknown until its page has been found. */
    id?: string;
    /** What adb calls the phone now. */
    serial?: string;
    adb: Adb;
    /** Aborted once adb no longer lists the phone as ready. */
    lost: AbortSignal;
}

export interface CableLink {
    /** The phone; after the first page the same one, as soon as adb lists it again. */
    connect(signal: AbortSignal): Promise<CablePhone>;
    /** Remembers the phone behind the forwarded `port` as the one to stay with. */
    keep(port: string | number, signal: AbortSignal): Promise<CablePhone>;
}

export interface CableLinkOptions {
    /** From --serial: then there is nothing to find out. */
    serial?: string;
    adb?: Adb;
    log?: (line: string) => void;
    intervalMs?: number;
}

export const createCableLink = ({
    serial: given,
    adb = processAdb,
    log = cableLog.info,
    intervalMs = 2000,
}: CableLinkOptions = {}): CableLink => {
    let known: { id: string; serial: string } | undefined;

    const unwatched = (): CablePhone => ({
        ...(given ? { id: given, serial: given } : {}),
        adb,
        lost: new AbortController().signal,
    });

    /** Notices in the calls that others make: there is nothing to ask in the meantime. */
    const watched = ({ id, serial }: { id: string; serial: string }): CablePhone => {
        const lost = new AbortController();

        return {
            id,
            serial,
            adb: {
                atExit: adb.atExit,
                run: async (args, options) => {
                    const output = await adb.run(args, options);
                    const isReady = () =>
                        parseDevices(output).some(
                            (device) => device.serial === serial && device.state === 'device',
                        );

                    if (args[0] === 'devices' && !isReady()) lost.abort();

                    return output;
                },
            },
            lost: lost.signal,
        };
    };

    /** `ro.serialno`, the same on a cable and over Wi-Fi; undefined when the phone does not say. */
    const idOf = async (serial: string, signal: AbortSignal): Promise<string | undefined> => {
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

    /** What adb calls the known phone now. A network address may have passed to another phone. */
    const findKnown = async (
        { id, serial }: { id: string; serial: string },
        ready: readonly string[],
        others: Set<string>,
        signal: AbortSignal,
    ): Promise<string | undefined> => {
        if (ready.includes(serial) && transportOf(serial) !== 'wifi') return serial;
        for (const other of others) if (!ready.includes(other)) others.delete(other);
        for (const candidate of ready.filter((one) => !others.has(one))) {
            const answer = await idOf(candidate, signal);

            if (answer === id) return candidate;
            if (answer !== undefined) others.add(candidate);
        }

        return undefined;
    };

    return {
        connect: async (signal) => {
            if (!known) return unwatched();

            /** Phones that turned out to be others: not asked again while they stay connected. */
            const others = new Set<string>();
            let lastHint = '';

            for (;;) {
                let hint: string;

                try {
                    const output = await adb.run(['devices'], { signal });
                    const devices = parseDevices(output);
                    const ready = devices
                        .filter(({ state }) => state === 'device')
                        .map((device) => device.serial);
                    const serial = await findKnown(known, ready, others, signal);

                    if (serial !== undefined) {
                        known = { id: known.id, serial };

                        return watched(known);
                    }

                    const isListed = devices.some((device) => device.serial === known?.serial);

                    hint =
                        (isListed || ready.length === 0
                            ? describeDevices(output, isListed ? known.serial : undefined)
                            : undefined) ??
                        `Waiting for phone "${known.serial}", which this command started with (connected: ${ready.join(', ')}). To work with another phone, stop this command and start it again`;
                } catch (error) {
                    signal.throwIfAborted();
                    hint = describeAdbError(error);
                }
                if (hint !== lastHint) log(`… ${hint}`);
                lastHint = hint;
                await pause(intervalMs, signal);
            }
        },
        keep: async (port, signal) => {
            if (known) return watched(known);
            if (given) return unwatched();
            try {
                const serial = parseForwards(await adb.run(['forward', '--list'], { signal })).find(
                    ({ local }) => local === `tcp:${port}`,
                )?.serial;

                // The page is not behind a forward of adb: nothing tells which phone it is on.
                if (!serial) return unwatched();
                known = { id: (await idOf(serial, signal)) ?? serial, serial };

                return watched(known);
            } catch {
                signal.throwIfAborted();

                return unwatched();
            }
        },
    };
};
