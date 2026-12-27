// The certificates of `dev` on an iPhone: made by hand here (DER), so what they mean is judged by OpenSSL in
// Node, over real TLS connections. Whether iOS judges the same way only an iPhone can tell: not checked.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import tls from 'node:tls';

import {
    buildIosMobileConfig,
    type CertPair,
    ensureRootCa,
    generateLeafCert,
    generateRootCa,
    hasUntiedCa,
    listRootCas,
    nameOfCa,
    removeRootCas,
    rootCaName,
    rootCaNotes,
} from '../src/node/drivers/ios/certs.ts';

const HOST = 'stand.example.test';
const DAY_MS = 24 * 60 * 60 * 1000;
const posixOnly = { skip: process.platform === 'win32' && 'Windows has no POSIX modes' };

const tempDir = (t: TestContext): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-ca-'));

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    return dir;
};

/** What a client that trusts `ca` says of a server at `host` with `leaf`: 'trusted' or the reason. */
const judge = async (host: string, leaf: CertPair, ca: CertPair): Promise<string> => {
    const server = tls.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (socket) =>
        socket.on('error', () => undefined).end(),
    );

    server.on('tlsClientError', () => undefined);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
        return await new Promise((resolve) => {
            const socket = tls.connect(
                {
                    port: (server.address() as AddressInfo).port,
                    host: '127.0.0.1',
                    ca: ca.certPem,
                    checkServerIdentity: (_name, certificate) =>
                        tls.checkServerIdentity(host, certificate),
                },
                () => {
                    socket.destroy();
                    resolve('trusted');
                },
            );

            socket.on('error', ({ message }) => resolve(message));
        });
    } finally {
        server.close();
    }
};

const lifeOf = ({ certPem }: CertPair) => {
    const { validFrom, validTo } = new crypto.X509Certificate(certPem);

    return { from: Date.parse(validFrom), to: Date.parse(validTo) };
};

describe('the CA of a stand', () => {
    it('is trusted for its host, and for a name under it', async () => {
        for (const [caHost, host] of [
            [HOST, HOST],
            [HOST, `m.${HOST}`],
            ['STAND.example.test', HOST],
            ['192.0.2.5', '192.0.2.5'],
            ['2001:db8::1', '2001:db8::1'],
        ] as const) {
            const ca = generateRootCa({ host: caHost });

            assert.equal(await judge(host, generateLeafCert(host, ca), ca), 'trusted', host);
        }
    });

    it('is of no use for any other site or address, also with its key in hand', async () => {
        for (const [caHost, host] of [
            [HOST, 'example.test'],
            [HOST, 'bank.example'],
            [HOST, 'otherstand.example.test'],
            [HOST, '192.0.2.5'],
            [HOST, '2001:db8::1'],
            ['192.0.2.5', '192.0.2.6'],
            ['192.0.2.5', '2001:db8::1'],
            ['192.0.2.5', 'bank.example'],
            ['2001:db8::1', '2001:db8::2'],
            ['2001:db8::1', '192.0.2.5'],
            ['2001:db8::1', 'bank.example'],
        ] as const) {
            const ca = generateRootCa({ host: caHost });

            assert.match(
                await judge(host, generateLeafCert(host, ca), ca),
                /^(?:permitted|excluded) subtree violation$/,
                `${caHost} for ${host}`,
            );
        }
    });

    it('signs no other CA: its path length is 0 (RFC 5280 §4.2.1.9)', () => {
        const { raw } = new crypto.X509Certificate(generateRootCa({ host: HOST }).certPem);

        // SEQUENCE { cA TRUE, pathLenConstraint 0 }
        assert.ok(raw.includes(Buffer.from('30060101ff020100', 'hex')));
    });

    it('lasts a year, and what it signs does not outlast it', (t) => {
        const now = Date.now();
        const ca = generateRootCa({ host: HOST });

        assert.ok(Math.abs(lifeOf(ca).to - now - 365 * DAY_MS) < 60_000);
        assert.ok(lifeOf(ca).from <= now);

        t.mock.timers.enable({ apis: ['Date'], now: now + 100 * DAY_MS });
        assert.equal(lifeOf(generateLeafCert(HOST, ca)).to, lifeOf(ca).to);
    });

    it('is made for a host: a call written for 0.4 is told so', () => {
        for (const make of [generateRootCa, ensureRootCa]) {
            assert.throws(() => Reflect.apply(make, undefined, ['/some/dir']), /pass \{ host:/);
            assert.throws(() => Reflect.apply(make, undefined, [{ host: '' }]), /pass \{ host:/);
        }
    });

    it('has the name of the stand, cut to what a certificate holds', () => {
        const long = `${'a'.repeat(60)}.example.test`;

        assert.equal(nameOfCa(generateRootCa({ host: HOST }).certPem), `webview-lens ${HOST}`);
        assert.equal(rootCaName(long).length, 64);
        assert.equal(nameOfCa(generateRootCa({ host: long }).certPem), rootCaName(long));
    });
});

describe('a certificate of the stand', () => {
    it('is for one host and signed by one CA', () => {
        const ca = generateRootCa({ host: HOST });
        const other = new crypto.X509Certificate(generateRootCa({ host: HOST }).certPem);

        for (const [host, name] of [
            [HOST, `DNS:${HOST}`],
            ['192.168.1.5', 'IP Address:192.168.1.5'],
            ['2001:db8::1', 'IP Address:2001:DB8:0:0:0:0:0:1'],
            ['fe80:1:2:3:4:5:6:7', 'IP Address:FE80:1:2:3:4:5:6:7'],
        ] as const) {
            const leaf = new crypto.X509Certificate(generateLeafCert(host, ca).certPem);

            assert.equal(leaf.subjectAltName, name);
            assert.equal(leaf.ca, false);
            assert.equal(leaf.verify(new crypto.X509Certificate(ca.certPem).publicKey), true);
            assert.equal(leaf.verify(other.publicKey), false);
        }
    });
});

describe('where the CAs are kept', () => {
    it('one for each stand, made once and loaded after that', (t) => {
        const dir = tempDir(t);
        const first = ensureRootCa({ host: HOST, dir });
        const again = ensureRootCa({ host: HOST.toUpperCase(), dir });
        const other = ensureRootCa({ host: 'other.example.test', dir });

        assert.deepEqual([first.state, again.state, other.state], ['new', 'kept', 'new']);
        assert.equal(again.certPem, first.certPem);
        assert.equal(again.keyPem, first.keyPem);
        assert.notEqual(other.keyPem, first.keyPem);
        assert.equal(first.validTo.getTime(), lifeOf(first).to);
        assert.deepEqual(listRootCas(dir).toSorted(), [
            'webview-lens other.example.test',
            `webview-lens ${HOST}`,
        ]);
    });

    it('any host has a folder of its own inside the one of the CAs', (t) => {
        const dir = tempDir(t);
        const hosts = ['..', 'a/../../b', '2001:db8::1', 'a_b', 'a:b', 'con', 'x'.repeat(250)];

        for (const host of hosts) ensureRootCa({ host, dir });
        assert.equal(fs.readdirSync(dir).length, hosts.length);
        assert.equal(listRootCas(dir).length, hosts.length);
    });

    it('only the user may read the key, also one that was open to others', posixOnly, (t) => {
        const dir = tempDir(t);

        ensureRootCa({ host: HOST, dir });

        const [folder = ''] = fs.readdirSync(dir);
        const key = path.join(dir, folder, 'root-ca-key.pem');
        const modeOf = (file: string) => fs.statSync(file).mode & 0o777;

        assert.equal(modeOf(key), 0o600);
        assert.equal(modeOf(path.join(dir, folder)), 0o700);
        assert.doesNotMatch(
            fs.readFileSync(path.join(dir, folder, 'root-ca.pem'), 'utf8'),
            /PRIVATE/,
        );
        fs.chmodSync(key, 0o644);
        assert.equal(ensureRootCa({ host: HOST, dir }).state, 'kept');
        assert.equal(modeOf(key), 0o600);
    });

    it('one that is over, cut short, for another host or without its key is made anew', (t) => {
        const dir = tempDir(t);
        const spoil: Record<string, (folder: string) => void> = {
            'cut short': (folder) => fs.truncateSync(path.join(folder, 'root-ca.pem'), 100),
            'another key': (folder) =>
                fs.writeFileSync(
                    path.join(folder, 'root-ca-key.pem'),
                    generateRootCa({ host: HOST }).keyPem,
                ),
            'another host': (folder) => {
                const { certPem, keyPem } = generateRootCa({ host: 'other.example.test' });

                fs.writeFileSync(path.join(folder, 'root-ca.pem'), certPem);
                fs.writeFileSync(path.join(folder, 'root-ca-key.pem'), keyPem);
            },
            over: () =>
                t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 365 * DAY_MS + 1000 }),
        };

        for (const [what, change] of Object.entries(spoil)) {
            const before = ensureRootCa({ host: HOST, dir });
            const [folder = ''] = fs.readdirSync(dir);

            fs.writeFileSync(path.join(dir, folder, '.DS_Store'), '');
            change(path.join(dir, folder));

            const after = ensureRootCa({ host: HOST, dir });

            assert.equal(after.state, 'renewed', what);
            assert.notEqual(after.certPem, before.certPem, what);
            assert.equal(ensureRootCa({ host: HOST, dir }).certPem, after.certPem, what);
        }
        assert.equal(fs.readdirSync(dir).length, 1, 'no drafts are left');
    });

    it('two commands at once end up with one CA', (t) => {
        const dir = tempDir(t);
        const rename = fs.renameSync;
        let other: CertPair | undefined;

        // The other command finishes just before this one puts its own in place.
        t.mock.method(fs, 'renameSync', (from: string, to: string) => {
            if (!other) {
                other = { certPem: '', keyPem: '' };
                other = ensureRootCa({ host: HOST, dir });
            }
            rename(from, to);
        });

        assert.equal(ensureRootCa({ host: HOST, dir }).certPem, other?.certPem ?? '');
        assert.notEqual(other?.certPem, '');
        assert.equal(fs.readdirSync(dir).length, 1);
    });

    it('removing takes that of one stand, or all of them, and the one tied to no stand each time', (t) => {
        const dir = tempDir(t);
        const putUntied = () => {
            const { certPem, keyPem } = generateRootCa({
                host: HOST,
                commonName: 'webview-lens Local CA',
            });

            fs.writeFileSync(path.join(dir, 'root-ca.pem'), certPem);
            fs.writeFileSync(path.join(dir, 'root-ca-key.pem'), keyPem);
        };

        for (const host of [HOST, 'b.example.test', 'c.example.test']) ensureRootCa({ host, dir });
        putUntied();
        assert.equal(hasUntiedCa(dir), true);
        assert.deepEqual(removeRootCas({ host: HOST, dir }).toSorted(), [
            'webview-lens Local CA',
            `webview-lens ${HOST}`,
        ]);
        assert.equal(hasUntiedCa(dir), false);
        assert.deepEqual(removeRootCas({ host: HOST, dir }), []);

        // What is not ours stays, whatever folder this is.
        fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
        fs.mkdirSync(path.join(dir, 'mine'));
        assert.equal(removeRootCas({ dir }).length, 2);
        assert.deepEqual(fs.readdirSync(dir).toSorted(), ['mine', 'notes.txt']);
        assert.deepEqual(removeRootCas({ dir: path.join(dir, 'nothing here') }), []);
    });
});

describe('what the person hears about the certificate', () => {
    const origin = `https://${HOST}`;
    const now = Date.parse('2027-01-01T00:00:00Z');
    const notes = (state: 'kept' | 'new' | 'renewed', days: number) =>
        rootCaNotes({ state, validTo: new Date(now + days * DAY_MS) }, origin, now);

    it('nothing while it holds, and in its last 30 days how to get a new one', () => {
        assert.deepEqual(notes('kept', 200), []);
        assert.deepEqual(notes('kept', 30), []);

        const [line = ''] = notes('kept', 29.5);

        assert.match(line, /ends on 2027-01-30, in 29 days/);
        assert.match(line, /cert remove --remote https:\/\/stand\.example\.test/);
    });

    it('a new one has to be installed on the iPhone, one in place of another again', () => {
        assert.match(notes('new', 365)[0] ?? '', /^New certificate.*once for this stand$/);
        assert.match(notes('renewed', 365)[0] ?? '', /there is a new one.*again$/);
    });
});

describe('the profile for the iPhone', () => {
    const idsOf = (profile: string) =>
        [...profile.matchAll(/<key>PayloadIdentifier<\/key><string>([^<]+)</g)].map(([, id]) => id);

    it('carries the certificate and never the key', () => {
        const ca = generateRootCa({ host: HOST });
        const profile = buildIosMobileConfig(ca.certPem);
        const [, data = ''] = profile.match(/<data>([^<]+)<\/data>/) ?? [];

        assert.ok(profile.includes('<plist version="1.0">'));
        assert.ok(profile.includes('com.apple.security.root'));
        assert.ok(
            Buffer.from(data, 'base64').equals(new crypto.X509Certificate(ca.certPem).raw),
            'the certificate itself',
        );
        assert.doesNotMatch(profile, /PRIVATE/);
        assert.equal(profile.split(`<string>webview-lens ${HOST}</string>`).length - 1, 2);
    });

    it('replaces the older one of its stand on the iPhone, and leaves those of other stands', () => {
        const [older, newer, other] = [HOST, HOST, 'other.example.test'].map((host) =>
            idsOf(buildIosMobileConfig(generateRootCa({ host }).certPem)),
        );

        assert.equal(older?.length, 2);
        assert.deepEqual(older, newer);
        assert.notDeepEqual(older, other);
    });

    it('a name is text, not markup', () => {
        const { certPem } = generateRootCa({ host: HOST, commonName: 'A & B' });

        assert.match(buildIosMobileConfig(certPem), /<string>A &amp; B<\/string>/);
    });
});
