// Which releases keep numbers of their own when more of them are in use than there is room for. Pages of
// old releases live on in caches and open apps, so several come in turns: a place that went to whichever
// was heard last would be taken and given up all the time, and its counters would start from nothing
// each time. Pure but for the time it is given.

/** Events count for half after that long: the busy release of today outweighs the one of yesterday. */
const HALF_LIFE_MS = 30 * 60_000;

/** So many times more events than the quietest one with a place, or two equal ones would swap all day. */
const LEAD = 2;

/** Anyone can post a made-up release. The one not heard from for the longest time is forgotten first. */
const MAX_KNOWN = 1000;

interface Activity {
    events: number;
    at: number;
}

export interface ReleaseLimit {
    /** Notes an event of a release. Whether it has a place, and which one just gave up its own. */
    note: (release: string, now: number) => { hasPlace: boolean; removed?: string };
}

export const createReleaseLimit = (maxReleases: number): ReleaseLimit => {
    /** In the order they were last heard from. */
    const known = new Map<string, Activity>();
    const placed = new Set<string>();

    const activityOf = (release: string, now: number): number => {
        const { events, at } = known.get(release) ?? { events: 0, at: now };

        return events * 2 ** (-Math.max(0, now - at) / HALF_LIFE_MS);
    };

    const forgetOld = (): void => {
        for (const release of known.keys()) {
            if (known.size <= MAX_KNOWN + placed.size) return;
            if (!placed.has(release)) known.delete(release);
        }
    };

    const quietestAt = (now: number): string | undefined =>
        [...placed].sort((a, b) => activityOf(a, now) - activityOf(b, now))[0];

    const note = (release: string, now: number): ReturnType<ReleaseLimit['note']> => {
        const events = activityOf(release, now) + 1;

        known.delete(release);
        known.set(release, { events, at: now });
        if (placed.has(release)) return { hasPlace: true };

        forgetOld();
        if (placed.size < maxReleases) {
            placed.add(release);

            return { hasPlace: true };
        }

        const quietest = quietestAt(now);

        if (quietest === undefined || events <= LEAD * activityOf(quietest, now)) {
            return { hasPlace: false };
        }
        placed.delete(quietest);
        placed.add(release);

        return { hasPlace: true, removed: quietest };
    };

    return { note };
};
