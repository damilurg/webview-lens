// What the providers share for PageFollower.report: the steps that wait for a phone, asked just once.

import type { DoctorReport, Platform } from './types.ts';

const WAITING_MARK = '… ';

export interface Hints {
    /** For the steps that wait: they say here what they wait for. */
    log(line: string): void;
    /** Runs such a step. When it would have to wait, ends it and gives what it says. */
    once<T>(step: (signal: AbortSignal) => Promise<T>): Promise<T | string>;
}

export const createHints = (log: (line: string) => void): Hints => {
    let hear = log;

    return {
        log: (line) => hear(line),
        once: async (step) => {
            const stop = new AbortController();
            let hint: string | undefined;

            hear = (line) => {
                hint = line.startsWith(WAITING_MARK) ? line.slice(WAITING_MARK.length) : line;
                stop.abort();
            };
            try {
                return await step(stop.signal);
            } catch (error) {
                if (hint === undefined) throw error;

                return hint;
            } finally {
                hear = log;
            }
        },
    };
};

/** The phone is away: there is nothing else to check. */
export const reportWithoutPhone = (platform: Platform, message: string): DoctorReport => ({
    platform,
    checks: [{ ok: false, message }],
    targets: [],
});

/** Pages that may be on any phone are not shown: the next report could have those of another one. */
export const reportOfUnknownPhone = ({ platform, checks }: DoctorReport): DoctorReport => ({
    platform,
    checks: [
        ...checks,
        {
            ok: false,
            message:
                'It is not known which phone these pages are on, so they are left out. Try again; if it stays so, pass --serial <id>',
        },
    ],
    targets: [],
});
