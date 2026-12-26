// The pause before the next attempt, for the queue of the page (delivery.ts) and for the queues of the
// server (sinks.ts). Pure, no DOM and no Node APIs.

/** Pauses after failures: 5 s, 10 s, 20 s and so on, up to 5 minutes. */
const FIRST_PAUSE_MS = 5000;
const LONGEST_PAUSE_MS = 5 * 60_000;

/** Attempts at one batch: some eight minutes of the other side being down. */
export const MAX_ATTEMPTS = 8;

/** Half of the pause is random, so that not everyone comes back at once to a server that was down. */
export const pauseAfter = (failures: number): number =>
    Math.min(LONGEST_PAUSE_MS, FIRST_PAUSE_MS * 2 ** (failures - 1)) * (0.5 + Math.random() / 2);
