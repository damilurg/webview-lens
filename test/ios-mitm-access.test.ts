// Who may use the iOS proxy and where it goes (S-03). A Node client on 127.0.0.1 stands in for a
// device on the Wi-Fi: the proxy is told not to take it for a program of this computer.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';

import {
    createAdmission,
    createDestinationGuard,
    createRate,
    createShare,
    isThisComputer,
} from '../src/node/drivers/ios/mitm-access.ts';
import { createReporter } from '../src/node/logger.ts';
import { PROXY_LIMITS, type ProxyLimits } from '../src/node/drivers/ios/mitm-limits.ts';
import {
    type IosMitmProxyOptions,
    type ProxyInternals,
    startLimitedProxy,
} from '../src/node/drivers/ios/mitm-proxy.ts';
import { sleep, withTimeout } from '../src/shared/utils.ts';
import {
    connectTo,
    openStand,
    openTunnel,
    readAll,
    requestStand,
    STAND,
    startLocalServer,
    testCa,
} from './helpers/ios-proxy.ts';

type Answers = Record<string, string[]>;

/** The system's resolver with these names in it; any other name is not found. */
const resolver =
    (answers: Answers): NonNullable<ProxyInternals['lookup']> =>
    (hostname, _options, callback) => {
        const addresses = answers[hostname]?.map((address) => ({
            address,
            family: net.isIP(address),
        }));

        setImmediate(() => {
            if (addresses) {
                callback(null, addresses);

                return;
            }
            callback(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }), []);
        });
    };

const start = async ({
    handler = (_req, res) => res.end('local'),
    limits = {},
    options = {},
    internals = {},
}: {
    handler?: http.RequestListener;
    limits?: Partial<ProxyLimits>;
    options?: Partial<IosMitmProxyOptions>;
    internals?: ProxyInternals;
} = {}) => {
    const local = await startLocalServer(handler);
    const seen: string[] = [];
    /** Another service of the computer, like a database: nobody on the Wi-Fi may reach it. */
    const service = await startLocalServer((req, res) => {
        seen.push(req.url ?? '');
        res.end('private');
    });
    const lines: string[] = [];
    const errors: string[] = [];
    const proxy = await startLimitedProxy(
        {
            remote: `https://${STAND}`,
            local: local.url,
            port: 0,
            host: '127.0.0.1',
            ca: testCa,
            logger: { request: (line) => lines.push(line), error: (line) => errors.push(line) },
            ...options,
        },
        { ...PROXY_LIMITS, ...limits },
        { isThisComputer: () => false, ...internals },
    );

    return {
        proxy,
        local,
        service,
        seen,
        lines,
        errors,
        stop: async () => {
            local.stop();
            service.stop();
            assert.ok(!(await withTimeout(proxy.close(), 2000)).timedOut, 'close() did not settle');
        },
    };
};

/** The first line of the proxy's answer to `CONNECT authority`, or 'closed'. */
const connectStatus = async (proxyPort: number, authority: string): Promise<string> => {
    const socket = await connectTo(proxyPort);
    const answer = Promise.race([
        once(socket, 'data').then(([data]) => String(data).split('\r\n')[0] ?? ''),
        once(socket, 'close').then(() => 'closed'),
    ]);

    socket.write(`CONNECT ${authority} HTTP/1.1\r\nhost: ${authority}\r\n\r\n`);

    const status = await answer;

    socket.destroy();

    return status;
};

/** A plain http:// request through the proxy, as the phone sends it. */
const getPlain = (
    proxyPort: number,
    url: string,
    agent: http.Agent | false = false,
): Promise<{ status: number | undefined; location: string | undefined; body: string }> =>
    new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: proxyPort, path: url, agent }, (res) => {
            readAll(res).then(
                (body) =>
                    resolve({
                        status: res.statusCode,
                        location: res.headers.location,
                        body: body.toString(),
                    }),
                reject,
            );
        }).on('error', reject);
    });

const waitFor = async (check: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !check(); i += 1) await sleep(10);
    assert.ok(check(), 'it did not happen within a second');
};

describe('iOS proxy: a device on the network does not reach the services of this computer', () => {
    it('refuses every spelling of a loopback address, for tunnels and plain http', async () => {
        const { proxy, service, seen, errors, stop } = await start({
            internals: {
                lookup: resolver({
                    localhost: ['::1', '127.0.0.1'],
                    '127.1': ['127.0.0.1'],
                    'rebind.example.test': ['127.0.0.1'],
                    'mixed.example.test': ['203.0.113.7', '127.0.0.1'],
                }),
            },
        });

        try {
            for (const host of [
                '127.0.0.1',
                '127.8.8.8',
                'localhost',
                '127.1',
                '0.0.0.0',
                '[::1]',
                '[::]',
                '[::ffff:127.0.0.1]',
                '[::ffff:7f00:1]',
                'rebind.example.test',
                'mixed.example.test',
            ]) {
                const authority = `${host}:${service.port}`;

                assert.match(await connectStatus(proxy.port, authority), /^HTTP\/1\.1 403/, host);
                assert.equal(
                    (await getPlain(proxy.port, `http://${authority}/`)).status,
                    403,
                    host,
                );
            }
            assert.deepEqual(seen, []);
            assert.match(
                errors.join('\n'),
                new RegExp(`127\\.0\\.0\\.1 → localhost:${service.port}.*only programs on`),
            );
        } finally {
            await stop();
        }
    });

    it('a refused tunnel is closed, and what the device sends after that reaches nobody', async () => {
        const { proxy, service, stop } = await start({
            internals: { lookup: resolver({ 'db.example.test': ['127.0.0.1'] }) },
        });
        let reached = 0;

        service.server.on('connection', () => {
            reached += 1;
        });
        try {
            for (const host of ['127.0.0.1', '[::ffff:127.0.0.1]', 'db.example.test']) {
                const phone = await connectTo(proxy.port);
                const got: string[] = [];
                const answered = once(phone, 'data');
                const closed = new Promise((resolve) => phone.once('close', resolve));

                phone.on('data', (data) => got.push(String(data)));
                // The first request does not wait for the answer.
                phone.write(
                    `CONNECT ${host}:${service.port} HTTP/1.1\r\nhost: x\r\n\r\nGET / HTTP/1.1\r\nhost: x\r\n\r\n`,
                );
                assert.ok(!(await withTimeout(answered, 1000)).timedOut, `${host}: no answer`);
                // The system may answer these with a reset: that is a closed connection too.
                for (let i = 0; i < 5 && phone.writable; i += 1) {
                    phone.write('GET / HTTP/1.1\r\nhost: x\r\n\r\n');
                    await sleep(10);
                }
                assert.ok(
                    !(await withTimeout(closed, 1000)).timedOut,
                    `${host}: the connection stays open`,
                );
                assert.equal(got.join(''), 'HTTP/1.1 403 Forbidden\r\n\r\n', host);
            }
            assert.equal(reached, 0);
        } finally {
            await stop();
        }
    });

    it('refuses the metadata address of a cloud machine, multicast and broadcast', async () => {
        const { proxy, stop } = await start();

        try {
            for (const host of ['169.254.169.254', '[fd00:ec2::254]', '224.0.0.1', '[ff02::1]']) {
                assert.match(await connectStatus(proxy.port, `${host}:80`), / 403 /, host);
            }
            assert.match(await connectStatus(proxy.port, '255.255.255.255:80'), / 403 /);
        } finally {
            await stop();
        }
    });

    it('the --local server stays open at its own port, and only at that one', async () => {
        const { proxy, local, service, seen, stop } = await start();

        try {
            const own = await getPlain(proxy.port, `http://127.0.0.1:${local.port}/`);
            const other = await getPlain(proxy.port, `http://127.0.0.1:${service.port}/`);

            assert.deepEqual([own.status, own.body], [200, 'local']);
            assert.equal(other.status, 403);
            assert.match(await connectStatus(proxy.port, `127.0.0.1:${local.port}`), / 200 /);
            assert.deepEqual(seen, []);
        } finally {
            await stop();
        }
    });

    it('programs of this computer (the iOS Simulator, curl) reach it as before', async () => {
        const { proxy, service, stop } = await start({ internals: { isThisComputer } });

        try {
            const answer = await getPlain(proxy.port, `http://127.0.0.1:${service.port}/`);

            assert.deepEqual([answer.status, answer.body], [200, 'private']);
            (await openTunnel(proxy.port, `127.0.0.1:${service.port}`)).destroy();
        } finally {
            await stop();
        }
    });

    it('a connection kept open for a program of this computer is not lent to a device', async () => {
        let local = true;
        const { proxy, service, seen, stop } = await start({
            internals: {
                isThisComputer: () => local,
                lookup: resolver({ 'db.example.test': ['127.0.0.1'] }),
            },
        });
        const url = `http://db.example.test:${service.port}/`;

        try {
            // This name is not known to the system's resolver, so the first one goes by address.
            await getPlain(proxy.port, `http://127.0.0.1:${service.port}/`);
            local = false;
            assert.equal((await getPlain(proxy.port, url)).status, 403);
            assert.equal(
                (await getPlain(proxy.port, `http://127.0.0.1:${service.port}/`)).status,
                403,
            );
            assert.equal(seen.length, 1);
        } finally {
            await stop();
        }
    });

    it('a blocked name (0.0.0.0 from an ad blocker) is refused without a line in the terminal', async () => {
        const { proxy, errors, stop } = await start({
            internals: { lookup: resolver({ 'ads.example.test': ['0.0.0.0'] }) },
        });

        try {
            assert.match(await connectStatus(proxy.port, 'ads.example.test:443'), / 403 /);
            assert.deepEqual(errors, []);
        } finally {
            await stop();
        }
    });

    it('a name that is not found, or never answers, does not hold the phone', async () => {
        const { proxy, stop } = await start({
            limits: { connectMs: 200 },
            internals: {
                lookup: (hostname, options, callback) => {
                    if (hostname === 'silent.example.test') return;
                    resolver({})(hostname, options, callback);
                },
            },
        });

        try {
            assert.equal(await connectStatus(proxy.port, 'nobody.example.test:443'), 'closed');
            assert.equal((await getPlain(proxy.port, 'http://nobody.example.test/')).status, 502);

            const silent = await withTimeout(
                connectStatus(proxy.port, 'silent.example.test:443'),
                1500,
            );

            assert.ok(!silent.timedOut);
            assert.equal(silent.value, 'closed');
            assert.equal((await getPlain(proxy.port, 'http://silent.example.test/')).status, 502);
        } finally {
            await stop();
        }
    });
});

describe('iOS proxy: a port that is not one', () => {
    it('answers 400 to port 0, a port over 65535 and a word', async () => {
        const { proxy, stop } = await start();

        try {
            for (const authority of ['127.0.0.1:0', '127.0.0.1:65536', '[::1]:99999', 'a:b']) {
                assert.match(await connectStatus(proxy.port, authority), / 400 /, authority);
            }
        } finally {
            await stop();
        }
    });
});

describe('iOS proxy: redirects go to the phone, the proxy does not follow them', () => {
    it('from the local server and from another host', async () => {
        let target = '';
        const redirect: http.RequestListener = (_req, res) => {
            res.writeHead(302, { location: target }).end();
        };
        const { proxy, local, service, seen, stop } = await start({ handler: redirect });

        target = `http://127.0.0.1:${service.port}/secret`;
        try {
            const page = await requestStand(proxy.port, '/login');
            const plain = await getPlain(proxy.port, `http://127.0.0.1:${local.port}/login`);

            assert.deepEqual([page.statusCode, page.headers.location], [302, target]);
            assert.deepEqual([plain.status, plain.location], [302, target]);
            // The phone that follows it asks the proxy, like for any other address.
            assert.equal((await getPlain(proxy.port, target)).status, 403);
            assert.deepEqual(seen, []);
        } finally {
            await stop();
        }
    });
});

describe('iOS proxy: clients', () => {
    it('refuses a client from outside, and says so once however often it comes', async () => {
        const { proxy, errors, lines, stop } = await start({
            options: { allowClient: () => false },
        });

        try {
            for (let i = 0; i < 5; i += 1) {
                const socket = await connectTo(proxy.port);

                socket.resume();
                await withTimeout(once(socket, 'close'), 1000);
                assert.ok(socket.destroyed);
            }
            assert.equal(proxy.connections(), 0);
            assert.equal(errors.length, 1);
            assert.match(errors[0] ?? '', /refused client 127\.0\.0\.1/);
            assert.deepEqual(lines, []);
        } finally {
            await stop();
        }
    });

    it('names a device of the network once, so that a stranger does not go unnoticed', async () => {
        const { proxy, lines, stop } = await start();

        try {
            await getPlain(proxy.port, 'http://webview-lens.check/');
            await getPlain(proxy.port, 'http://webview-lens.check/');
            assert.equal(
                lines.filter((line) => /127\.0\.0\.1 uses the proxy/.test(line)).length,
                1,
            );
        } finally {
            await stop();
        }
    });

    it('one client does not take every connection; its place comes back when it leaves', async () => {
        const { proxy, errors, stop } = await start({ limits: { clientConnections: 2 } });

        try {
            const first = await connectTo(proxy.port);

            await connectTo(proxy.port);

            const third = await connectTo(proxy.port);

            third.resume();
            assert.ok(!(await withTimeout(once(third, 'close'), 1000)).timedOut);
            assert.match(errors[0] ?? '', /127\.0\.0\.1: 2 connections are open/);
            first.destroy();
            await sleep(50);
            assert.equal((await getPlain(proxy.port, 'http://webview-lens.check/')).status, 200);
        } finally {
            await stop();
        }
    });

    it('a client that connects too often is refused until the time is over', async () => {
        const { proxy, errors, stop } = await start({
            limits: { clientBurst: 3, clientBurstMs: 400 },
        });
        const visit = () => getPlain(proxy.port, 'http://webview-lens.check/');

        try {
            for (let i = 0; i < 3; i += 1) assert.equal((await visit()).status, 200);
            await assert.rejects(visit());
            assert.match(errors[0] ?? '', /127\.0\.0\.1: more than 3 new connections in/);
            await sleep(450);
            assert.equal((await visit()).status, 200);
        } finally {
            await stop();
        }
    });

    it('one client does not take every request; others still have theirs', async () => {
        const waiting: http.ServerResponse[] = [];
        const { proxy, errors, stop } = await start({
            limits: { clientRequests: 2 },
            handler: (req, res) => {
                if (req.url !== '/slow') {
                    res.end('quick');

                    return;
                }
                waiting.push(res);
            },
        });

        try {
            const slow = [1, 2].map(() => requestStand(proxy.port, '/slow'));

            await waitFor(() => waiting.length === 2);
            assert.equal((await requestStand(proxy.port, '/quick')).statusCode, 503);
            assert.match(errors.join(), /503: 127\.0\.0\.1 has 2 requests/);
            for (const res of waiting) res.end('done');
            await Promise.all(slow.map(async (answer) => readAll(await answer)));
            await sleep(50);
            assert.equal((await requestStand(proxy.port, '/quick')).statusCode, 200);
        } finally {
            await stop();
        }
    });

    it('the --remote host works for a device as before, over one connection after another', async () => {
        const { proxy, stop } = await start();

        try {
            for (let i = 0; i < 3; i += 1) {
                assert.equal(
                    (await readAll(await requestStand(proxy.port, '/'))).toString(),
                    'local',
                );
            }
            (await openStand(proxy.port)).destroy();
        } finally {
            await stop();
        }
    });
});

describe('destination guard', () => {
    const guard = (local: string, answers: Answers = {}) =>
        createDestinationGuard({ localUrl: new URL(local), lookup: resolver(answers) });

    it('lets the internet and the local network through: the stand may be behind a VPN', () => {
        const { allows } = guard('http://localhost:3000');

        for (const address of ['203.0.113.7', '10.1.2.3', '192.168.1.10', '2001:db8::1']) {
            assert.equal(allows(address, 443), true, address);
        }
        assert.equal(allows('not an address', 443), false);
    });

    it('opens the port of a loopback --local only: a server elsewhere opens nothing here', () => {
        assert.equal(guard('http://localhost:3000').allows('::1', 3000), true);
        assert.equal(guard('http://[::1]:3000').allows('127.0.0.1', 3000), true);
        assert.equal(guard('http://localhost').allows('127.0.0.1', 80), true);
        assert.equal(guard('https://localhost').allows('127.0.0.1', 443), true);
        assert.equal(guard('http://localhost:3000').allows('127.0.0.1', 3001), false);
        assert.equal(guard('http://localhost:3000').allows('0.0.0.0', 3000), false);
        assert.equal(guard('http://192.168.1.5:3000').allows('127.0.0.1', 3000), false);
    });

    it('gives the connection the very addresses it checked, in both forms net.connect asks for', async () => {
        const { lookupFor } = guard('http://localhost:3000', {
            'api.example.test': ['203.0.113.7', '2001:db8::1'],
        });
        const ask = (all: boolean) =>
            new Promise((resolve) => {
                lookupFor(443, () => assert.fail('refused'))(
                    'api.example.test',
                    { all },
                    (error, address, family) => resolve([error, address, family]),
                );
            });

        assert.deepEqual(await ask(false), [null, '203.0.113.7', 4]);
        assert.deepEqual(await ask(true), [
            null,
            [
                { address: '203.0.113.7', family: 4 },
                { address: '2001:db8::1', family: 6 },
            ],
            undefined,
        ]);
    });

    it('closes the whole of each range, and nothing next to it', () => {
        const { allows } = guard('http://localhost:3000');

        for (const address of [
            '0.255.255.255',
            '127.255.255.255',
            '224.0.0.0',
            '239.255.255.255',
            '240.0.0.0',
            '255.255.255.254',
            '::7f00:1',
            '::ffff:ffff',
            'ffff::1',
        ]) {
            assert.equal(allows(address, 443), false, address);
        }
        for (const address of [
            '1.0.0.0',
            '126.255.255.255',
            '128.0.0.0',
            '169.254.169.253',
            '223.255.255.255',
            'fd00:ec2::253',
            'feff::1',
        ]) {
            assert.equal(allows(address, 443), true, address);
        }
    });

    it('asks for every address of a name: one of them may lead back into this computer', async () => {
        const { lookupFor } = createDestinationGuard({
            localUrl: new URL('http://localhost:3000'),
            lookup: (_hostname, { all }, callback) => {
                const known = ['203.0.113.7', '127.0.0.1'];

                callback(
                    null,
                    (all ? known : known.slice(0, 1)).map((address) => ({ address, family: 4 })),
                );
            },
        });
        const refused: string[] = [];
        const error = await new Promise((resolve) => {
            lookupFor(5432, (address) => refused.push(address))(
                'mixed.example.test',
                { all: false },
                resolve,
            );
        });

        assert.match(String(error), /mixed\.example\.test is not open to the network/);
        assert.deepEqual(refused, ['127.0.0.1']);
    });

    it('a resolver with no address and no error, or with an error alone, ends the connection', async () => {
        const ask = (lookup: NonNullable<ProxyInternals['lookup']>) =>
            new Promise((resolve) => {
                createDestinationGuard({
                    localUrl: new URL('http://localhost:3000'),
                    lookup,
                }).lookupFor(443, () => assert.fail('refused'))(
                    'nobody.example.test',
                    { all: true },
                    resolve,
                );
            });

        assert.match(
            String(await ask((_hostname, _options, callback) => callback(null, []))),
            /nobody\.example\.test has no address/,
        );
        assert.match(
            String(
                await ask((_hostname, _options, callback) => {
                    // What `dns.lookup` really does on an error: no list at all.
                    Reflect.apply(callback, undefined, [new Error('ENOTFOUND')]);
                }),
            ),
            /ENOTFOUND/,
        );
    });

    it('knows the programs of this computer by a loopback address', () => {
        for (const address of [
            '127.0.0.1',
            '127.0.0.53',
            '127.255.255.255',
            '::1',
            '::ffff:127.0.0.1',
        ]) {
            assert.equal(isThisComputer(address), true, address);
        }
        for (const address of ['192.168.1.10', '10.0.0.1', '0.0.0.0', 'fe80::1', '', undefined]) {
            assert.equal(isThisComputer(address), false, String(address));
        }
    });
});

describe('client counters', () => {
    it('a place given back is one place: not none, and not all of them', () => {
        const share = createShare(2);

        assert.deepEqual(
            [1, 2, 3].map(() => share.take('a')),
            [true, true, false],
        );
        share.giveBack('a');
        assert.deepEqual(
            [1, 2].map(() => share.take('a')),
            [true, false],
        );
        share.giveBack('a');
        share.giveBack('a');
        assert.deepEqual(
            [1, 2, 3].map(() => share.take('a')),
            [true, true, false],
        );
        // One that holds nothing gains nothing by leaving.
        share.giveBack('b');
        assert.deepEqual(
            [1, 2, 3].map(() => share.take('b')),
            [true, true, false],
        );
    });

    it('each client has its own share', () => {
        const share = createShare(1);

        assert.equal(share.take('a'), true);
        assert.equal(share.take('a'), false);
        assert.equal(share.take('b'), true);
        share.giveBack('a');
        assert.equal(share.take('a'), true);
    });

    it('each client has its own rate, counted anew after the time', () => {
        let now = 0;
        const rate = createRate(2, 1000, () => now);

        assert.deepEqual([rate('a'), rate('a'), rate('a'), rate('b')], [true, true, false, true]);
        now = 1000;
        assert.equal(rate('a'), true);
    });

    it('the terminal gets each line once a minute, and not more than 20 of them', () => {
        let now = 0;
        const lines: string[] = [];
        const report = createReporter(
            (line) => lines.push(line),
            () => now,
        );

        for (let i = 0; i < 100; i += 1) report(`refused ${i % 50}`);
        assert.equal(lines.length, 21);
        assert.match(lines[20] ?? '', /not shown/);
        now = 60_000;
        report('refused 0');
        assert.equal(lines.length, 22);
    });
});

describe('iOS proxy: a device is let in by the person at the terminal', () => {
    /** An `approve` answered by the test. */
    const person = () => {
        const asked: string[] = [];
        let answer: (yes: boolean) => void = () => undefined;

        return {
            asked,
            answer: (yes: boolean) => answer(yes),
            approve: (client: string) => {
                asked.push(client);

                return new Promise<boolean>((resolve) => {
                    answer = resolve;
                });
            },
        };
    };

    it('its requests wait for the answer, are asked about once, and then go through', async () => {
        const { asked, answer, approve } = person();
        const { proxy, lines, stop } = await start({ internals: { approve } });

        try {
            const waiting = Promise.all([
                requestStand(proxy.port, '/'),
                getPlain(proxy.port, 'http://webview-lens.check/'),
                connectStatus(proxy.port, `${STAND}:443`),
            ]);

            await waitFor(() => asked.length === 1);
            assert.ok((await withTimeout(waiting, 100)).timedOut, 'it did not wait');
            answer(true);

            const [page, check, tunnel] = await waiting;

            assert.deepEqual([page.statusCode, check.status], [200, 200]);
            assert.match(tunnel, / 200 /);
            assert.equal((await requestStand(proxy.port, '/')).statusCode, 200);
            assert.deepEqual(asked, ['127.0.0.1']);
            assert.ok(!lines.some((line) => /Not your phone/.test(line)));
        } finally {
            await stop();
        }
    });

    it('a refused device reaches nothing, and is not asked about again', async () => {
        const { asked, answer, approve } = person();
        let reached = 0;
        const { proxy, seen, service, stop } = await start({
            internals: { approve },
            handler: (_req, res) => {
                reached += 1;
                res.end();
            },
        });

        try {
            const first = connectStatus(proxy.port, `${STAND}:443`);

            await waitFor(() => asked.length === 1);
            answer(false);
            assert.match(await first, / 403 /);
            assert.match(await connectStatus(proxy.port, 'example.test:443'), / 403 /);
            assert.equal((await getPlain(proxy.port, `http://${STAND}/`)).status, 403);
            assert.equal(
                (await getPlain(proxy.port, `http://127.0.0.1:${service.port}/`)).status,
                403,
            );
            assert.equal(asked.length, 1);
            assert.deepEqual([reached, seen.length], [0, 0]);
        } finally {
            await stop();
        }
    });

    it('nobody answers: the request ends with 403, a later answer still counts', async () => {
        const { asked, answer, approve } = person();
        const { proxy, errors, stop } = await start({
            limits: { approvalMs: 100 },
            internals: { approve },
        });

        try {
            assert.match(await connectStatus(proxy.port, `${STAND}:443`), / 403 /);

            const page = await getPlain(proxy.port, 'http://webview-lens.check/');

            assert.equal(page.status, 403);
            assert.match(page.body, /terminal/);
            assert.match(errors.join('\n'), /127\.0\.0\.1 waits for your answer/);
            answer(true);
            assert.equal((await requestStand(proxy.port, '/')).statusCode, 200);
            assert.equal(asked.length, 1);
        } finally {
            await stop();
        }
    });

    it('the setup page and the profile open without a question: they hold nothing private', async () => {
        const { asked, approve } = person();
        const { proxy, stop } = await start({ internals: { approve } });

        try {
            for (const path of ['/', '/webview-lens.mobileconfig', '/ca.cer']) {
                assert.equal((await getPlain(proxy.port, path)).status, 200, path);
            }
            assert.deepEqual(asked, []);
        } finally {
            await stop();
        }
    });

    it('a refused device is cut off, whatever else it sends', async () => {
        const { proxy, seen, stop } = await start({
            internals: { approve: async () => false },
            handler: () => assert.fail('it reached the local server'),
        });

        try {
            const phone = await connectTo(proxy.port);
            const answer = phone.toArray();

            phone.write(`CONNECT ${STAND}:443 HTTP/1.1\r\nhost: x\r\n\r\nGET / HTTP/1.1\r\n\r\n`);

            const all = await withTimeout(answer, 1000);

            assert.ok(!all.timedOut, 'the connection stays open');
            assert.match(String(Buffer.concat(all.value)), /^HTTP\/1\.1 403 Forbidden\r\n\r\n$/);
            assert.deepEqual(seen, []);
        } finally {
            await stop();
        }
    });

    it('what the setup page gives away is the certificate, never its key', async () => {
        const { proxy, stop } = await start();
        const der = testCa.certPem.replace(/-----[^-]+-----|\s+/g, '');

        try {
            const certificate = await getPlain(proxy.port, '/ca.cer');
            const profile = await getPlain(proxy.port, '/webview-lens.mobileconfig');
            const page = await getPlain(proxy.port, '/');

            assert.equal(certificate.body, testCa.certPem);
            assert.match(profile.body, /^<\?xml/);
            assert.ok(profile.body.includes(`<data>${der}</data>`));
            assert.match(page.body, /webview-lens\.mobileconfig/);
            for (const { body } of [certificate, profile, page]) {
                assert.doesNotMatch(body, /PRIVATE KEY/);
                assert.ok(!body.includes(testCa.keyPem.slice(30, 90)));
            }
        } finally {
            await stop();
        }
    });

    it('programs of this computer are not asked about', async () => {
        const { asked, approve } = person();
        const { proxy, stop } = await start({ internals: { approve, isThisComputer } });

        try {
            assert.equal((await requestStand(proxy.port, '/')).statusCode, 200);
            assert.deepEqual(asked, []);
        } finally {
            await stop();
        }
    });

    it('a phone that leaves while it waits, and close() with a question open, leave nothing behind', async () => {
        const { asked, answer, approve } = person();
        const { proxy, stop } = await start({ internals: { approve } });
        const socket = await connectTo(proxy.port);

        socket.write(`CONNECT ${STAND}:443 HTTP/1.1\r\nhost: x\r\n\r\n`);
        await waitFor(() => asked.length === 1);
        socket.destroy();
        await sleep(30);
        answer(true);
        await sleep(30);
        await stop();
    });

    it('nobody could be asked: the device is refused, and stays refused', async () => {
        let asked = 0;
        const { proxy, seen, stop } = await start({
            internals: {
                approve: async () => {
                    asked += 1;
                    throw new Error('the terminal is gone');
                },
            },
        });

        try {
            assert.match(await connectStatus(proxy.port, `${STAND}:443`), / 403 /);
            assert.equal((await getPlain(proxy.port, 'http://webview-lens.check/')).status, 403);
            assert.equal(asked, 1);
            assert.deepEqual(seen, []);
        } finally {
            await stop();
        }
    });

    it('an answered question makes room for the next device, whatever the answer was', async () => {
        const admission = createAdmission(async (client) => {
            if (client.endsWith('.7')) throw new Error('nobody to ask');

            return client.endsWith('0');
        });

        for (let i = 0; i < 60; i += 1) {
            assert.equal(await admission(`10.0.0.${i}`), i % 10 === 0, `10.0.0.${i}`);
        }
    });

    it('while 19 questions are open one more is asked, and only one', async () => {
        const answers: ((yes: boolean) => void)[] = [];
        const admission = createAdmission(
            () => new Promise<boolean>((resolve) => answers.push(resolve)),
        );

        for (let i = 0; i < 20; i += 1) void admission(`10.0.0.${i}`);
        answers[0]?.(true);
        assert.equal(await admission('10.0.0.0'), true);
        void admission('10.0.1.1');
        assert.equal(answers.length, 21);
        assert.equal(await admission('10.0.1.2'), false);
        assert.equal(answers.length, 21);
    });

    it('many addresses at once do not fill the terminal with questions', async () => {
        const asked: string[] = [];
        const admission = createAdmission((client) => {
            asked.push(client);

            return new Promise<boolean>(() => undefined);
        });

        for (let i = 0; i < 100; i += 1) void admission(`10.0.0.${i}`);
        assert.equal(asked.length, 20);
        assert.equal(await admission('10.0.1.1'), false);
    });
});
