// The phone a command works with when adb is left to connect it: on a cable, an emulator, or one that
// was connected over Wi-Fi by hand. The page that the command found first decides which phone it is, and
// that one stays: another phone plugged in later never gets the local page or the stand's cookies.

import { pause } from '../core/scope.ts';
import { AdbNotFoundError, describeDevices, parseDevices, transportOf } from './adb.ts';
import { type Adb, processAdb } from './adb-async.ts';
import { type KnownPhone, phoneBehind, phoneId, waitingForPhone } from './adb-identity.ts';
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
    /**
     * Remembers the phone behind the forwarded `port` as the one to stay with. Waits while adb does
     * not say which one it is: a command that went on without knowing would take any phone later.
     */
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
    let known: KnownPhone | undefined;

    const unwatched = (): CablePhone => ({
        ...(given ? { id: given, serial: given } : {}),
        adb,
        lost: new AbortController().signal,
    });

    /** Notices in the calls that others make: there is nothing to ask in the meantime. */
    const watched = ({ id, serial }: KnownPhone): CablePhone => {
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

    /** What adb calls the known phone now. A network address may have passed to another phone. */
    const findKnown = async (
        { id, serial }: KnownPhone,
        ready: readonly string[],
        others: Set<string>,
        signal: AbortSignal,
    ): Promise<string | undefined> => {
        if (ready.includes(serial) && transportOf(serial) !== 'wifi') return serial;
        for (const other of others) if (!ready.includes(other)) others.delete(other);
        for (const candidate of ready.filter((one) => !others.has(one))) {
            const answer = await phoneId(candidate, adb, signal);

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
                            : undefined) ?? waitingForPhone(known.serial, ready);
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

            let lastHint = '';

            for (;;) {
                try {
                    known = await phoneBehind(port, adb, signal);

                    // Not behind a forward of adb: nothing tells which phone the page is on.
                    return known ? watched(known) : unwatched();
                } catch (error) {
                    signal.throwIfAborted();
                    // Without adb there is no forward of adb either.
                    if (error instanceof AdbNotFoundError) return unwatched();

                    const hint = describeAdbError(error);

                    if (hint !== lastHint) log(`… Which phone is the page on? ${hint}`);
                    lastHint = hint;
                }
                await pause(intervalMs, signal);
            }
        },
    };
};
