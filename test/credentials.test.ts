// S-01: the stand's cookies and tokens reach a local server on this computer, and one on another
// computer only by `--allow-credentials`. In-memory CDP and fetch doubles and a Node client in place of the
// phone: not checked on a device. All secrets here are made up.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type http from 'node:http';
import net from 'node:net';
import { describe, it, type TestContext } from 'node:test';

import {
    createCredentialGate,
    type CredentialGateOptions,
    isCredentialHeader,
    type LookupAll,
    withoutCredentials,
} from '../src/node/credentials.ts';
import { PROXY_LIMITS } from '../src/node/drivers/ios/mitm-limits.ts';
import {
    type IosMitmProxyOptions,
    startIosMitmProxy,
    startLimitedProxy,
} from '../src/node/drivers/ios/mitm-proxy.ts';
import { startOverride } from '../src/node/override.ts';
import { isRecord } from '../src/shared/utils.ts';
import { createFakeCdp } from './helpers/fake-cdp.ts';
import {
    openStand,
    readAll,
    requestStand,
    STAND,
    startLocalServer,
    testCa,
} from './helpers/ios-proxy.ts';

/** Addresses for documentation (RFC 5737, RFC 3849): no computer has them. */
const ELSEWHERE = 'http://192.0.2.7:3000';
const HERE = 'http://localhost:3000';

const SECRETS = {
    cookie: 'sid=cookie-secret',
    authorization: 'Bearer token-secret',
    'x-api-key': 'key-secret',
    'x-user': 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJqd3Qtc2VjcmV0In0.c2ln',
};

const resolver =
    (answers: Record<string, string[]>, asked: string[] = []): LookupAll =>
    (hostname, _options, callback) => {
        asked.push(hostname);

        const addresses = answers[hostname]?.map((address) => ({
            address,
            family: net.isIP(address),
        }));

        setImmediate(() =>
            addresses ? callback(null, addresses) : callback(new Error('ENOTFOUND'), []),
        );
    };

const gate = (local: string, options: Partial<CredentialGateOptions> = {}) => {
    const lines: string[] = [];
    const { isOpen } = createCredentialGate({
        local,
        allowCredentials: false,
        log: (line) => lines.push(line),
        lookup: resolver({}),
        ownAddresses: () => ['127.0.0.1', '192.168.1.10', '2001:db8::10', 'fe80::1%en0'],
        ...options,
    });

    return { isOpen, lines };
};

describe('which local server may have the cookies and tokens of the stand', () => {
    it('one on this computer, whatever address of it is used', async () => {
        for (const local of [
            HERE,
            'https://LOCALHOST:3000',
            'http://app.localhost:3000',
            'http://127.0.0.1:3000',
            'http://127.1.2.3',
            'http://0.0.0.0:3000',
            'http://[::1]:3000',
            'http://[::]:3000',
            'http://[::ffff:127.0.0.1]:3000',
            'http://192.168.1.10:3000',
            'http://[2001:db8::10]:3000',
            'http://[fe80::1]:3000',
        ]) {
            const { isOpen, lines } = gate(local);

            assert.equal(await isOpen(), true, local);
            assert.deepEqual(lines, [], local);
        }
    });

    it('not one on another computer: a private address is near, not ours', async () => {
        for (const local of [
            ELSEWHERE,
            'http://192.168.1.11:3000',
            'http://10.0.0.5:3000',
            'http://[2001:db8::11]:3000',
            // Looks like this computer and is not.
            'http://localhost.example.test:3000',
            'http://127.0.0.1.example.test:3000',
            'http://notlocalhost:3000',
        ]) {
            const { isOpen, lines } = gate(local, {
                lookup: resolver({ notlocalhost: ['192.168.1.11'] }),
            });

            assert.equal(await isOpen(), false, local);
            assert.equal(await isOpen(), false, local);
            assert.equal(lines.length, 1, `${local}: said once`);
            assert.match(lines[0] ?? '', /not sent to http.*another computer.*--allow-credentials/);
        }
    });

    it('--allow-credentials lets them go to another computer, and says where', async () => {
        const { isOpen, lines } = gate(ELSEWHERE, { allowCredentials: true });

        assert.deepEqual([await isOpen(), await isOpen()], [true, true]);
        assert.equal(lines.length, 1);
        assert.match(lines[0] ?? '', /go to http:\/\/192\.0\.2\.7:3000, another computer/);
    });

    it('a name counts by all of its addresses, and without one it is nobody', async () => {
        const lookup = resolver({
            'here.example.test': ['127.0.0.1', '192.168.1.10', '::1'],
            'there.example.test': ['192.168.1.11'],
            'both.example.test': ['127.0.0.1', '192.168.1.11'],
        });

        for (const [name, answer] of [
            ['here', true],
            ['there', false],
            ['both', false],
            ['unknown', false],
        ] as const) {
            const { isOpen } = gate(`http://${name}.example.test:3000`, { lookup });

            assert.equal(await isOpen(), answer, name);
        }
    });

    it('a name is looked up again, and one that now leads elsewhere gets nothing more', async () => {
        const answers = { 'dev.example.test': ['127.0.0.1'] };
        const asked: string[] = [];
        let time = 0;
        const { isOpen } = gate('http://dev.example.test:3000', {
            lookup: resolver(answers, asked),
            now: () => time,
        });

        assert.deepEqual(await Promise.all([isOpen(), isOpen(), isOpen()]), [true, true, true]);
        assert.equal(asked.length, 1, 'one question for the files of a page');
        answers['dev.example.test'] = ['192.0.2.7'];
        time = 5000;
        assert.equal(await isOpen(), false);
    });

    it('the address this computer had on another network is somebody else’s now', async () => {
        let own = ['192.168.1.10'];
        const { isOpen } = gate('http://192.168.1.10:3000', { ownAddresses: () => own });

        assert.equal(await isOpen(), true);
        own = ['192.168.1.77'];
        assert.equal(await isOpen(), false);
    });
});

describe('which headers carry credentials', () => {
    it('by name in any case, and by a token under any name', () => {
        for (const [name, value] of [
            ...Object.entries(SECRETS),
            ['Cookie', 'a=1'],
            ['X-Auth', '1'],
            ['X-CSRF-Token', '1'],
            ['x-session-id', '1'],
            ['x-custom', 'Basic dTpw'],
        ] as const) {
            assert.equal(isCredentialHeader(name, value), true, name);
        }
    });

    it('what a page needs to be served stays', () => {
        const headers = {
            Accept: 'text/html,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'en-US,en;q=0.9,ru;q=0.8',
            'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X) Mobile/15E148',
            'content-type': 'application/json',
            origin: 'https://stand.example.test',
            referer: 'https://stand.example.test/cart',
            'next-router-state-tree': '%5B%22%22%2C%7B%7D%5D',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-protocol': 'vite-hmr',
        };

        assert.deepEqual(withoutCredentials({ ...headers, ...SECRETS }), headers);
    });
});

const REMOTE = `https://${STAND}`;

/** What `dev` on Android sends to `local` for one request of the page, and what it asked the phone for. */
const requestOnAndroid = async (local: string, allowCredentials?: boolean) => {
    const fake = createFakeCdp({ cookies: [{ name: 'sid', value: 'cookie-secret' }] });
    const errors: string[] = [];
    const sent: Record<string, string>[] = [];
    const session = await startOverride({
        page: {
            id: 'p1',
            type: 'page',
            url: `${REMOTE}/`,
            title: 'Stand',
            webSocketDebuggerUrl: 'ws://fake',
        },
        remote: REMOTE,
        local,
        ...(allowCredentials === undefined ? {} : { allowCredentials }),
        connect: async () => fake.cdp,
        fetchImpl: async (_url, init) => {
            sent.push(Object.fromEntries(new Headers(init?.headers)));

            return new Response('', {
                headers: { 'set-cookie': 'fresh=1; Path=/; HttpOnly' },
            });
        },
        logger: { request: () => undefined, error: (line) => errors.push(line) },
    });

    const { cookie: _byTheBrowser, ...headers } = SECRETS;

    fake.emit('Fetch.requestPaused', {
        requestId: 'r1',
        request: {
            url: `${REMOTE}/cart`,
            method: 'GET',
            headers: { ...headers, 'x-app-version': '7' },
        },
    });

    const { params } = await fake.waitForCall('Fetch.fulfillRequest');

    session.close();

    return {
        sent: sent[0] ?? {},
        errors,
        answer: JSON.stringify(params),
        isPhoneAsked: fake.calls.some(({ method }) => method === 'Network.getCookies'),
    };
};

describe('dev on Android: the cookies and tokens of the stand', () => {
    it('go to the local server on this computer, HttpOnly cookies too', async () => {
        const { sent, errors } = await requestOnAndroid(HERE);

        assert.deepEqual(sent, { ...SECRETS, 'x-app-version': '7' });
        assert.deepEqual(errors, []);
    });

    it('stay on the phone when the server is on another computer: it is not even asked for them', async () => {
        const { sent, errors, answer, isPhoneAsked } = await requestOnAndroid(ELSEWHERE);

        assert.deepEqual(sent, { 'x-app-version': '7' });
        assert.equal(isPhoneAsked, false);
        assert.match(errors.join('\n'), /--allow-credentials/);
        assert.doesNotMatch(errors.join('\n'), /secret/);
        // The cookies of that server itself still reach the page.
        assert.match(answer, /fresh=1; Path=\/; HttpOnly/);
    });

    it('go there with allowCredentials', async () => {
        const { sent } = await requestOnAndroid(ELSEWHERE, true);

        assert.deepEqual(sent, { ...SECRETS, 'x-app-version': '7' });
    });
});

describe('dev on iOS: the cookies and tokens of the stand', () => {
    const startAt = async (
        local: string,
        options: Partial<IosMitmProxyOptions> = {},
        lookup?: LookupAll,
    ) => {
        const errors: string[] = [];
        const sent: { url: string; headers: Record<string, string> }[] = [];
        const proxyOptions: IosMitmProxyOptions = {
            remote: REMOTE,
            local,
            port: 0,
            host: '127.0.0.1',
            ca: testCa,
            fetchImpl: async (url, init) => {
                sent.push({
                    url: String(url),
                    headers: Object.fromEntries(new Headers(init?.headers)),
                });

                return new Response('', { status: 302, headers: { location: `${local}/next` } });
            },
            logger: { request: () => undefined, error: (line) => errors.push(line) },
            ...options,
        };
        const proxy = await (lookup
            ? startLimitedProxy(proxyOptions, PROXY_LIMITS, { lookup })
            : startIosMitmProxy(proxyOptions));

        return { proxy, errors, sent };
    };
    const secretsIn = (headers: Record<string, string> = {}) =>
        Object.keys(SECRETS).filter((name) => name in headers);

    it('go to the local server on this computer, or to another one with allowCredentials', async () => {
        for (const [local, allowCredentials] of [
            [HERE, false],
            [ELSEWHERE, true],
        ] as const) {
            const { proxy, sent } = await startAt(local, { allowCredentials });

            try {
                await readAll(await requestStand(proxy.port, '/cart', { headers: SECRETS }));
                assert.deepEqual(secretsIn(sent[0]?.headers), Object.keys(SECRETS), local);
            } finally {
                await proxy.close();
            }
        }
    });

    it('are held back from another computer, while --bypass still takes them to the stand itself', async () => {
        const { proxy, sent, errors } = await startAt(ELSEWHERE, { bypassPrefixes: ['/api'] });

        try {
            const page = await requestStand(proxy.port, '/cart', {
                headers: { ...SECRETS, 'x-app-version': '7' },
            });

            await readAll(page);
            await readAll(await requestStand(proxy.port, '/api/me', { headers: SECRETS }));

            assert.equal(sent[0]?.url, `${ELSEWHERE}/cart`);
            assert.deepEqual(secretsIn(sent[0]?.headers), []);
            assert.equal(sent[0]?.headers['x-app-version'], '7');
            assert.equal(sent[1]?.url, `${REMOTE}/api/me`);
            assert.deepEqual(secretsIn(sent[1]?.headers), Object.keys(SECRETS));
            // A redirect goes to the phone, which asks again by the same rules: nothing follows it here.
            assert.equal(page.headers.location, `${REMOTE}/next`);
            assert.equal(sent.length, 2);
            assert.equal(errors.length, 1);
            assert.doesNotMatch(errors[0] ?? '', /secret/);
        } finally {
            await proxy.close();
        }
    });

    it('a name that leads to another computer is one, whatever it is called', async () => {
        const { proxy, sent } = await startAt(
            'http://my-mac.local:3000',
            {},
            resolver({ 'my-mac.local': ['192.0.2.7'] }),
        );

        try {
            await readAll(await requestStand(proxy.port, '/', { headers: SECRETS }));
            assert.deepEqual(secretsIn(sent[0]?.headers), []);
        } finally {
            await proxy.close();
        }
    });

    /** The headers with which hot reload reaches a local server; `net` takes 192.0.2.7 to one here. */
    const upgradeAt = async (t: TestContext, allowCredentials: boolean) => {
        const local = await startLocalServer((_req, res) => res.end());
        const connect = net.connect;

        const isElsewhere = (options: unknown): boolean =>
            isRecord(options) && options.host === '192.0.2.7';

        t.mock.method(net, 'connect', (options: net.NetConnectOpts, onConnect?: () => void) =>
            isElsewhere(options)
                ? connect({ port: local.port, host: '127.0.0.1' }, onConnect)
                : connect(options, onConnect),
        );

        const arrived = once(local.server, 'upgrade');
        const { proxy } = await startAt(ELSEWHERE, { allowCredentials });

        try {
            const page = await openStand(proxy.port);

            page.write(
                [
                    'GET /hmr HTTP/1.1',
                    `host: ${STAND}`,
                    'connection: Upgrade',
                    'upgrade: websocket',
                    'sec-websocket-protocol: vite-hmr',
                    ...Object.entries(SECRETS).map(([name, value]) => `${name}: ${value}`),
                    '',
                    '',
                ].join('\r\n'),
            );

            const [{ headers }] = (await arrived) as [http.IncomingMessage];

            assert.equal(headers['sec-websocket-protocol'], 'vite-hmr');

            return Object.keys(SECRETS).filter((name) => name in headers);
        } finally {
            await proxy.close();
            local.stop();
            t.mock.restoreAll();
        }
    };

    it('hot reload follows the same rule', async (t) => {
        assert.deepEqual(await upgradeAt(t, false), []);
        assert.deepEqual(await upgradeAt(t, true), Object.keys(SECRETS));
    });
});
