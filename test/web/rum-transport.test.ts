// Characterization of the RUM client transport and sampling (webview-lens/rum) in a page, as of
// f3aa23d. The browser is a set of globals the tests replace and restore: covered by tests only,
// not checked in a WebView.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { beaconTransport, createVitalsReporter } from '../../src/rum/index.ts';

const NAMES = ['window', 'document', 'navigator', 'location', 'fetch'] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();

const define = (name: string, value: unknown) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

interface Fetched {
    url: string;
    init: RequestInit | undefined;
}

/** A page at https://app.example.test; `beacon` answers sendBeacon (absent: the API is missing). */
const page = ({ beacon, fetchFails = false }: { beacon?: boolean; fetchFails?: boolean } = {}) => {
    const beacons: { url: string; blob: Blob }[] = [];
    const fetched: Fetched[] = [];

    define('window', {});
    define('document', {});
    define('location', { href: 'https://app.example.test/shop', pathname: '/shop' });
    define(
        'navigator',
        beacon === undefined
            ? {}
            : {
                  sendBeacon: (url: string, blob: Blob) => {
                      beacons.push({ url, blob });

                      return beacon;
                  },
              },
    );
    define('fetch', (url: string, init?: RequestInit) => {
        fetched.push({ url, init });

        return fetchFails ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve();
    });

    return { beacons, fetched };
};

beforeEach(() => {
    for (const name of NAMES) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
});

afterEach(() => {
    mock.restoreAll();
    for (const name of NAMES) {
        const descriptor = saved.get(name);

        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        if (!descriptor) Reflect.deleteProperty(globalThis, name);
    }
});

describe('beaconTransport in a page', () => {
    it('hands a same-origin body to sendBeacon as JSON and does not use fetch when it is queued', () => {
        const { beacons, fetched } = page({ beacon: true });

        beaconTransport('/api/vitals', '{"name":"LCP"}');

        assert.equal(beacons.length, 1);
        assert.equal(beacons[0]?.url, '/api/vitals');
        assert.equal(beacons[0]?.blob.type, 'application/json');
        assert.equal(fetched.length, 0);
    });

    it('sends a cross-origin body as text/plain, which needs no CORS preflight', async () => {
        const { beacons } = page({ beacon: true });

        beaconTransport('https://rum.example.test/api/vitals', '{"name":"LCP"}');

        assert.match(beacons[0]?.blob.type ?? '', /^text\/plain/);
        assert.equal(await beacons[0]?.blob.text(), '{"name":"LCP"}');
    });

    it('falls back to a keepalive fetch when the browser refuses the beacon, or has none', () => {
        const refused = page({ beacon: false });

        beaconTransport('/api/vitals', '{"a":1}');
        assert.equal(refused.beacons.length, 1);
        assert.equal(refused.fetched.length, 1);
        assert.deepEqual(refused.fetched[0]?.init, {
            method: 'POST',
            body: '{"a":1}',
            keepalive: true,
            headers: { 'content-type': 'application/json' },
        });

        const missing = page();

        beaconTransport('https://rum.example.test/x', '{"a":2}');
        assert.equal(missing.fetched.length, 1);
        assert.deepEqual(missing.fetched[0]?.init?.headers, {
            'content-type': 'text/plain;charset=UTF-8',
        });
    });

    it('a lost report never surfaces as an error of the app', async () => {
        const { fetched } = page({ beacon: false, fetchFails: true });
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);

        process.on('unhandledRejection', onUnhandled);
        try {
            assert.doesNotThrow(() => beaconTransport('/api/vitals', '{}'));
            await new Promise((resolve) => setTimeout(resolve, 10));
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }

        assert.equal(fetched.length, 1);
        assert.deepEqual(unhandled, []);
    });
});

describe('createVitalsReporter sampling', () => {
    it('decides once per page load, not per metric', () => {
        const random = mock.method(Math, 'random', () => 0.4);
        const sent: string[] = [];
        const report = createVitalsReporter({
            path: () => '/',
            sampleRate: 0.5,
            transport: (_endpoint, body) => void sent.push(body),
        });

        random.mock.mockImplementation(() => 0.9);
        report({ name: 'LCP', value: 1000 });
        report({ name: 'FCP', value: 500 });

        assert.equal(random.mock.callCount(), 1);
        assert.equal(sent.length, 2, 'the load was sampled in when the reporter was created');
    });

    it('debug prints the metric to the console even for a load that is not sampled, and sends nothing', () => {
        const info = mock.method(console, 'info', () => undefined);
        const sent: string[] = [];

        createVitalsReporter({
            path: () => '/',
            sampleRate: 0,
            debug: true,
            transport: (_endpoint, body) => void sent.push(body),
        })({ name: 'LCP', value: 1234.56789 });

        assert.deepEqual(info.mock.calls[0]?.arguments, ['[webview-lens] LCP good', 1234.568]);
        assert.deepEqual(sent, []);
    });
});
