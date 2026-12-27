// Made-up page loads for looking at the dashboard before real ones come. They are marked `synthetic`, so
// they never get into the numbers of real users. Stop it with Ctrl+C.

import { randomUUID } from 'node:crypto';

import { isMainModule } from '../assets.ts';

const PAGES = ['/', '/event/:id', '/checkout'];
const RUNTIMES = ['android-webview', 'ios-wkwebview'];

/** The newer release is made slower on purpose, so that there is something to see. */
const RELEASES = [
    { release: '1.4.0', slower: 1 },
    { release: '1.5.0', slower: 1.4 },
];

/** Where most page loads are; some take many times longer. */
const USUAL = { LCP: 1700, FCP: 1100, INP: 120, TTFB: 450, CLS: 0.05 };

const pick = <T>(from: readonly [T, ...T[]] | readonly T[]): T => {
    const item = from[Math.floor(Math.random() * from.length)];

    if (item === undefined) throw new Error('nothing to pick from');

    return item;
};

const spread = (usual: number): number =>
    usual * Math.exp(1.2 * (Math.random() + Math.random() + Math.random() - 1.5));

/** The requests of one page load, as the reporters of `webview-lens/rum` send them. */
export const createPageLoad = (): { endpoint: string; body: Record<string, unknown> }[] => {
    const runtime = pick(RUNTIMES);
    const { release, slower } = pick(RELEASES);
    const path = pick(PAGES);
    const envelope = () => ({
        schema: 'webview-lens/1',
        eventId: randomUUID().replaceAll('-', ''),
        environment: 'synthetic',
        runtime,
        release,
        path,
    });
    // WebKit has no layout shifts to report.
    const names = Object.entries(USUAL).filter(
        ([name]) => name !== 'CLS' || runtime === 'android-webview',
    );

    return [
        ...names.map(([name, usual], index) => ({
            endpoint: '/api/vitals',
            body: {
                ...envelope(),
                name,
                value: spread(name === 'CLS' ? usual : usual * slower),
                rating: 'good',
                ...(index === 0 && runtime === 'ios-wkwebview' ? { unsupported: ['CLS'] } : {}),
            },
        })),
        {
            endpoint: '/api/timings',
            body: { ...envelope(), name: 'bridge.ready', duration: spread(300 * slower) },
        },
        ...(Math.random() < 0.03
            ? [{ endpoint: '/api/client-log', body: { ...envelope(), message: 'made up' } }]
            : []),
    ];
};

const send = async (base: string): Promise<void> => {
    for (const { endpoint, body } of createPageLoad()) {
        const { status } = await fetch(new URL(endpoint, base), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });

        if (status !== 204) throw new Error(`${endpoint} answered ${status}`);
    }
};

if (isMainModule(import.meta.url)) {
    const base = process.argv[2] ?? 'http://127.0.0.1:3000';

    console.log(`Made-up page loads to ${base}, five a second`);
    setInterval(() => {
        send(base).catch((error: unknown) => console.error(String(error)));
    }, 200);
}
