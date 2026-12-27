// Zero-dependency X.509 v3 Root CA and SAN leaf certificate generator (ECDSA P-256 + SHA-256)
// for the iOS selective HTTPS MITM proxy, plus Apple .mobileconfig profile builder.
//
// Each stand has a CA of its own: it lasts a year and says that it is good for that host only (Name
// Constraints, RFC 5280 §4.2.1.10), so its key is of no use for any other site.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { isFile, listDirs } from '../../fs-utils.ts';

export interface CertPair {
    certPem: string;
    keyPem: string;
}

const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OID_CN = '2.5.4.3';
const OID_SKI = '2.5.29.14';
const OID_KEY_USAGE = '2.5.29.15';
const OID_SAN = '2.5.29.17';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_NAME_CONSTRAINTS = '2.5.29.30';
const OID_AKI = '2.5.29.35';
const OID_EXT_KEY_USAGE = '2.5.29.37';
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';

const derLen = (length: number): Buffer => {
    if (length < 0x80) return Buffer.from([length]);

    const bytes: number[] = [];
    let n = length;

    while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
    }

    return Buffer.from([0x80 | bytes.length, ...bytes]);
};

const derTag = (tag: number, content: Buffer): Buffer =>
    Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);

const derSequence = (...items: Buffer[]): Buffer => derTag(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]): Buffer => derTag(0x31, Buffer.concat(items));
const derExplicit = (num: number, inner: Buffer): Buffer => derTag(0xa0 | num, inner);
const derImplicit = (num: number, content: Buffer): Buffer => derTag(0x80 | num, content);
const derOctetString = (content: Buffer): Buffer => derTag(0x04, content);
const derBitString = (content: Buffer, unusedBits = 0): Buffer =>
    derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
const derBoolean = (value: boolean): Buffer => derTag(0x01, Buffer.from([value ? 0xff : 0x00]));
const derUtf8 = (value: string): Buffer => derTag(0x0c, Buffer.from(value, 'utf8'));

const encodeIntegerBytes = (raw: Buffer | number): Buffer => {
    if (typeof raw !== 'number') {
        let start = 0;

        while (start < raw.length - 1 && raw[start] === 0) start += 1;

        return raw.subarray(start);
    }
    if (raw === 0) return Buffer.from([0]);

    const bytes: number[] = [];
    let n = raw;

    while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
    }

    return Buffer.from(bytes);
};

const derInteger = (raw: Buffer | number): Buffer => {
    let buf = encodeIntegerBytes(raw);

    if ((buf[0] ?? 0) & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);

    return derTag(0x02, buf);
};

const derOid = (oid: string): Buffer => {
    const parts = oid.split('.').map(Number);
    const bytes: number[] = [(parts[0] ?? 0) * 40 + (parts[1] ?? 0)];

    for (const part of parts.slice(2)) {
        if (part < 128) {
            bytes.push(part);
            continue;
        }
        const encoded: number[] = [part & 0x7f];
        let n = part >> 7;

        while (n > 0) {
            encoded.unshift((n & 0x7f) | 0x80);
            n >>= 7;
        }
        bytes.push(...encoded);
    }

    return derTag(0x06, Buffer.from(bytes));
};

const pad2 = (n: number): string => String(n).padStart(2, '0');

const derTime = (date: Date): Buffer => {
    const year = date.getUTCFullYear();
    const rest = `${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`;

    if (year >= 1950 && year <= 2049) {
        return derTag(0x17, Buffer.from(`${pad2(year % 100)}${rest}`, 'ascii'));
    }

    return derTag(0x18, Buffer.from(`${year}${rest}`, 'ascii'));
};

const derName = (commonName: string): Buffer =>
    derSequence(derSet(derSequence(derOid(OID_CN), derUtf8(commonName))));

const derExtension = (oid: string, value: Buffer, critical = false): Buffer =>
    derSequence(derOid(oid), ...(critical ? [derBoolean(true)] : []), derOctetString(value));

const ipv4ToBytes = (ip: string): Buffer => Buffer.from(ip.split('.').map(Number));

const ipv6ToBytes = (ip: string): Buffer => {
    const [head = '', tail = ''] = ip.split('::');
    const left = head ? head.split(':').map((p) => parseInt(p, 16)) : [];
    const right = tail ? tail.split(':').map((p) => parseInt(p, 16)) : [];
    const missing = ip.includes('::') ? 8 - left.length - right.length : 0;
    const words = [...left, ...Array<number>(Math.max(0, missing)).fill(0), ...right];
    const out = Buffer.alloc(16);

    words.slice(0, 8).forEach((word, i) => out.writeUInt16BE(word, i * 2));

    return out;
};

const derToPem = (der: Buffer, label: string): string => {
    const b64 =
        der
            .toString('base64')
            .match(/.{1,64}/g)
            ?.join('\n') ?? '';

    return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
};

const pemToDer = (pem: string): Buffer =>
    Buffer.from(pem.replace(/-----[^-]+-----|\s+/g, ''), 'base64');

const randomSerial = (): Buffer => {
    const bytes = crypto.randomBytes(16);

    // Positive and non-zero (RFC 5280 §4.1.2.2): clear the sign bit, set the lowest one.
    bytes.writeUInt8((bytes.readUInt8(0) & 0x7f) | 0x01, 0);

    return bytes;
};

const signCertificate = ({
    subjectCn,
    issuerCn,
    subjectPublicKeyDer,
    issuerPrivateKey,
    notAfter,
    extensions,
}: {
    subjectCn: string;
    issuerCn: string;
    subjectPublicKeyDer: Buffer;
    issuerPrivateKey: crypto.KeyObject;
    notAfter: Date;
    extensions: Buffer[];
}): string => {
    const notBefore = new Date(Date.now() - 5 * 60 * 1000);
    const algId = derSequence(derOid(OID_ECDSA_SHA256));

    const tbs = derSequence(
        derExplicit(0, derInteger(2)),
        derInteger(randomSerial()),
        algId,
        derName(issuerCn),
        derSequence(derTime(notBefore), derTime(notAfter)),
        derName(subjectCn),
        subjectPublicKeyDer,
        derExplicit(3, derSequence(...extensions)),
    );

    const signature = crypto.sign('sha256', tbs, issuerPrivateKey);
    const certDer = derSequence(tbs, algId, derBitString(signature));

    return derToPem(certDer, 'CERTIFICATE');
};

const readDerLength = (buf: Buffer, offset: number): { length: number; next: number } => {
    const first = buf.readUInt8(offset);

    if ((first & 0x80) === 0) return { length: first, next: offset + 1 };

    const count = first & 0x7f;
    let length = 0;

    for (let i = 0; i < count; i += 1) {
        length = (length << 8) | buf.readUInt8(offset + 1 + i);
    }

    return { length, next: offset + 1 + count };
};

/** Computes RFC 5280 §4.2.1.2 Method 1 SubjectKeyIdentifier (SHA-1 of the SPKI BIT STRING value). */
const computeSubjectKeyId = (spkiDer: Buffer): Buffer => {
    // SPKI = SEQUENCE { AlgorithmIdentifier SEQUENCE, subjectPublicKey BIT STRING }
    const outer = readDerLength(spkiDer, 1);
    const alg = readDerLength(spkiDer, outer.next + 1);
    const bitStringOffset = alg.next + alg.length;
    const bitString = readDerLength(spkiDer, bitStringOffset + 1);
    // Skip the leading unused-bits byte (0x00) inside the BIT STRING.
    const pubKeyBytes = spkiDer.subarray(bitString.next + 1, bitString.next + bitString.length);

    return crypto.createHash('sha1').update(pubKeyBytes).digest();
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** For the CA, and for the certificate it signs: Apple takes at most 398 days there. */
const VALID_DAYS = 365;

/** `dNSName` [2] or `iPAddress` [7] of a GeneralName; in a constraint an address comes with its mask. */
const generalName = (host: string, isRange = false): Buffer => {
    if (net.isIP(host) === 0) return derImplicit(2, Buffer.from(host, 'ascii'));

    const bytes = net.isIPv4(host) ? ipv4ToBytes(host) : ipv6ToBytes(host);

    return derImplicit(
        7,
        isRange ? Buffer.concat([bytes, Buffer.alloc(bytes.length, 0xff)]) : bytes,
    );
};

/** Every address: the address 0 with the mask 0. */
const ALL_IPV4 = derImplicit(7, Buffer.alloc(8));
const ALL_IPV6 = derImplicit(7, Buffer.alloc(32));

/**
 * Good for `host` only. A constraint speaks of its own kind of name and leaves the other kinds open, so
 * those are closed as well: no address for a name, and for an address no name but one that cannot exist.
 */
const nameConstraints = (host: string): Buffer => {
    const subtrees = (names: Buffer[]) => Buffer.concat(names.map((name) => derSequence(name)));
    const [permitted, excluded] =
        net.isIP(host) === 0
            ? [[generalName(host)], [ALL_IPV4, ALL_IPV6]]
            : [[generalName(host, true), generalName('webview-lens.invalid')], []];

    return derExtension(
        OID_NAME_CONSTRAINTS,
        derSequence(
            derExplicit(0, subtrees(permitted)),
            ...(excluded.length > 0 ? [derExplicit(1, subtrees(excluded))] : []),
        ),
        true,
    );
};

/** A common name holds 64 characters (RFC 5280, ub-common-name). */
const MAX_NAME = 64;

/** What the iPhone calls the profile and the certificate of a stand. */
export const rootCaName = (host: string): string => `webview-lens ${host}`.slice(0, MAX_NAME);

export interface RootCaOptions {
    /** The host of the stand, the only one that the CA is good for: a name or an IP address. */
    host: string;
    /** Default: `webview-lens <host>`. */
    commonName?: string;
}

/** A CA for any site is not made any more: a script written for 0.4 gets told what to pass. */
const requireHost = (host: unknown): string => {
    if (typeof host === 'string' && host !== '') return host.toLowerCase();

    throw new Error('The CA is made for one stand: pass { host: "stand.example.com" }');
};

/**
 * Generates a self-signed X.509 v3 Root CA certificate (ECDSA P-256, RFC 5280 / 5480 / 5758) that is good
 * for one host, for a year.
 */
export const generateRootCa = ({ host, commonName }: RootCaOptions): CertPair => {
    const standHost = requireHost(host);
    const name = commonName ?? rootCaName(standHost);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
    });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const ski = computeSubjectKeyId(spki);
    const certPem = signCertificate({
        subjectCn: name,
        issuerCn: name,
        subjectPublicKeyDer: spki,
        issuerPrivateKey: privateKey,
        notAfter: new Date(Date.now() + VALID_DAYS * DAY_MS),
        extensions: [
            // Path length 0: it signs the certificates of the stand and no other CA.
            derExtension(OID_BASIC_CONSTRAINTS, derSequence(derBoolean(true), derInteger(0)), true),
            derExtension(OID_KEY_USAGE, derBitString(Buffer.from([0x06]), 1), true),
            derExtension(OID_SKI, derOctetString(ski)),
            derExtension(OID_AKI, derSequence(derImplicit(0, ski))),
            nameConstraints(standHost),
        ],
    });
    const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    return { certPem, keyPem };
};

const commonNameOf = ({ subject }: crypto.X509Certificate): string | undefined =>
    subject.match(/CN=([^\n]+)/)?.[1];

/** The name of a CA as the iPhone shows it. */
export const nameOfCa = (certPem: string): string =>
    commonNameOf(new crypto.X509Certificate(certPem)) ?? 'webview-lens Local CA';

const expiryOf = (certificate: crypto.X509Certificate): Date => new Date(certificate.validTo);

/** Generates a SAN leaf certificate for `host` (DNS or IP) signed by the given Root CA. */
export const generateLeafCert = (host: string, ca: CertPair): CertPair => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
    });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const leafSki = computeSubjectKeyId(spki);
    const caCert = new crypto.X509Certificate(ca.certPem);
    const caSpki = caCert.publicKey.export({ type: 'spki', format: 'der' });
    const caSki = computeSubjectKeyId(caSpki);
    const issuerCn = nameOfCa(ca.certPem);
    const caKey = crypto.createPrivateKey(ca.keyPem);
    const inOneYear = Date.now() + VALID_DAYS * DAY_MS;

    const certPem = signCertificate({
        // Some verifiers read an address in the common name as a host name, which the CA is not good for.
        subjectCn: net.isIP(host) === 0 ? host.slice(0, MAX_NAME) : rootCaName(host),
        issuerCn,
        subjectPublicKeyDer: spki,
        issuerPrivateKey: caKey,
        // Not longer than its CA, which would end it anyway.
        notAfter: new Date(Math.min(inOneYear, expiryOf(caCert).getTime())),
        extensions: [
            derExtension(OID_BASIC_CONSTRAINTS, derSequence(), true),
            // RFC 5480 §3: ECDSA TLS server leaf uses digitalSignature (0x80, 7 unused bits).
            derExtension(OID_KEY_USAGE, derBitString(Buffer.from([0x80]), 7), true),
            derExtension(OID_EXT_KEY_USAGE, derSequence(derOid(OID_SERVER_AUTH))),
            derExtension(OID_SKI, derOctetString(leafSki)),
            derExtension(OID_AKI, derSequence(derImplicit(0, caSki))),
            derExtension(OID_SAN, derSequence(generalName(host))),
        ],
    });
    const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    return { certPem, keyPem };
};

export const defaultCertDir = (home = os.homedir()): string =>
    path.join(home, '.webview-lens', 'certs');

const CERT_FILE = 'root-ca.pem';
const KEY_FILE = 'root-ca-key.pem';

/** The folder of a stand's CA: its name to read, and a hash, since a file system takes fewer names than DNS. */
const standDir = (dir: string, host: string): string => {
    const hash = crypto.createHash('sha256').update(host).digest('hex').slice(0, 8);

    return path.join(dir, `${host.replace(/[^a-z\d.-]/g, '_').slice(0, MAX_NAME)}-${hash}`);
};

/** The pair in `dir`, or undefined when there is none. The key is for this user only, whoever put it there. */
const readPair = (dir: string): CertPair | undefined => {
    const keyPath = path.join(dir, KEY_FILE);

    if (!isFile(path.join(dir, CERT_FILE)) || !isFile(keyPath)) return undefined;
    if ((fs.statSync(keyPath).mode & 0o077) !== 0 && process.platform !== 'win32') {
        fs.chmodSync(keyPath, 0o600);
    }

    return {
        certPem: fs.readFileSync(path.join(dir, CERT_FILE), 'utf8'),
        keyPem: fs.readFileSync(keyPath, 'utf8'),
    };
};

/** Whether a pair still signs for `host`: whole, not over, and good for that host only. */
const isUsable = ({ certPem, keyPem }: CertPair, host: string): boolean => {
    try {
        const certificate = new crypto.X509Certificate(certPem);

        return (
            certificate.ca &&
            certificate.checkPrivateKey(crypto.createPrivateKey(keyPem)) &&
            certificate.raw.includes(nameConstraints(host)) &&
            expiryOf(certificate).getTime() > Date.now()
        );
    } catch {
        // A file cut short or written over: a new pair is made.
        return false;
    }
};

const deletePair = (dir: string): void => {
    for (const file of [KEY_FILE, CERT_FILE]) fs.rmSync(path.join(dir, file), { force: true });
};

/** Deletes the pair and the folder that was made for it; what somebody else put there stays. */
const deleteStandDir = (dir: string): void => {
    deletePair(dir);
    // The Finder leaves one in every folder it has shown.
    fs.rmSync(path.join(dir, '.DS_Store'), { force: true });
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
};

/** Puts a pair at `target` whole or not at all: another command may do the same at this moment. */
const writePair = (target: string, { certPem, keyPem }: CertPair): void => {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });

    const draft = fs.mkdtempSync(`${target}.`);

    try {
        fs.writeFileSync(path.join(draft, CERT_FILE), certPem, { mode: 0o644 });
        fs.writeFileSync(path.join(draft, KEY_FILE), keyPem, { mode: 0o600 });
        fs.renameSync(draft, target);
    } finally {
        fs.rmSync(draft, { recursive: true, force: true });
    }
};

export interface StoredRootCa extends CertPair {
    validTo: Date;
    /** `new`: made now. `renewed`: made now in place of one that ended. The iPhone needs the profile of both. */
    state: 'kept' | 'new' | 'renewed';
}

export interface EnsureRootCaOptions extends Pick<RootCaOptions, 'host'> {
    /** Where the CAs of all stands are. Default: `~/.webview-lens/certs`. */
    dir?: string;
}

/** Loads the Root CA of a stand from its folder in `dir`, or makes one there: when there is none, or it is over. */
export const ensureRootCa = ({
    host,
    dir = defaultCertDir(),
}: EnsureRootCaOptions): StoredRootCa => {
    const standHost = requireHost(host);
    const target = standDir(dir, standHost);
    const stored = (pair: CertPair, state: StoredRootCa['state']): StoredRootCa => ({
        ...pair,
        validTo: expiryOf(new crypto.X509Certificate(pair.certPem)),
        state,
    });
    const found = readPair(target);

    if (found && isUsable(found, standHost)) return stored(found, 'kept');
    if (fs.existsSync(target)) deleteStandDir(target);

    const made = generateRootCa({ host: standHost });

    try {
        writePair(target, made);
    } catch (error) {
        const other = readPair(target);

        // Another command was first: both have to sign with the one CA that the iPhone gets.
        if (other && isUsable(other, standHost)) return stored(other, 'new');
        throw error;
    }

    return stored(made, found ? 'renewed' : 'new');
};

/** Whether the CA of version 0.4 and before is still in `dir`. It is tied to no stand, and nothing uses it now. */
export const hasUntiedCa = (dir = defaultCertDir()): boolean => isFile(path.join(dir, KEY_FILE));

/** The folders in `dir` with a CA, and the names of those. */
const storedCas = (dir: string): { folder: string; name: string }[] =>
    [dir, ...listDirs(dir)]
        .filter((folder) => isFile(path.join(folder, KEY_FILE)))
        .map((folder) => {
            try {
                return {
                    folder,
                    name: nameOfCa(fs.readFileSync(path.join(folder, CERT_FILE), 'utf8')),
                };
            } catch {
                return { folder, name: path.basename(folder) };
            }
        });

/** The names of the CAs in `dir`, as the iPhone shows them. */
export const listRootCas = (dir = defaultCertDir()): string[] =>
    storedCas(dir).map(({ name }) => name);

/**
 * Deletes the CA of a stand with its key, or without `host` those of all stands. The one that is tied to no
 * stand goes in both cases. Returns their names: the iPhone keeps the profiles until they are removed there.
 */
export const removeRootCas = ({
    host,
    dir = defaultCertDir(),
}: Partial<EnsureRootCaOptions> = {}): string[] => {
    const wanted = host === undefined ? undefined : [dir, standDir(dir, host.toLowerCase())];

    return storedCas(dir)
        .filter(({ folder }) => wanted?.includes(folder) ?? true)
        .map(({ folder, name }) => {
            if (folder === dir) deletePair(folder);
            if (folder !== dir) deleteStandDir(folder);

            return name;
        });
};

const WARN_DAYS = 30;

const dayOf = (date: Date): string => date.toISOString().slice(0, 10);

/** What the person at the terminal has to know about the CA of a stand; empty when all is well. */
export const rootCaNotes = (
    { state, validTo }: Pick<StoredRootCa, 'state' | 'validTo'>,
    origin: string,
    now = Date.now(),
): string[] => {
    const days = Math.floor((validTo.getTime() - now) / DAY_MS);

    if (state === 'renewed') {
        return [
            `The certificate for ${origin} could not be used any more: there is a new one, valid until ${dayOf(validTo)}. Install its profile on the iPhone and turn on trust in it again`,
        ];
    }
    if (state === 'new') {
        return [
            `New certificate for ${origin}, valid until ${dayOf(validTo)}. Install its profile on the iPhone and turn on trust in it, once for this stand`,
        ];
    }
    if (days >= WARN_DAYS) return [];

    return [
        `The certificate for ${origin} ends on ${dayOf(validTo)}, in ${days} days. For a new one: stop this command, run webview-lens cert remove --remote ${origin}, start it again and install the new profile on the iPhone`,
    ];
};

/** What XML and HTML would take for markup. */
export const escapeMarkup = (text: string): string =>
    text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/**
 * Builds an Apple `.mobileconfig` XML profile so iOS Safari can install the Root CA in one tap. Each name is a
 * profile of its own: that of another stand stays on the iPhone, a newer one of the same stand replaces it.
 */
export const buildIosMobileConfig = (
    caCertPem: string,
    displayName = nameOfCa(caCertPem),
): string => {
    const name = escapeMarkup(displayName);
    const id = crypto.createHash('sha256').update(displayName).digest('hex').slice(0, 16);
    const derBase64 = pemToDer(caCertPem).toString('base64');
    const rootUuid = crypto.randomUUID().toUpperCase();
    const certUuid = crypto.randomUUID().toUpperCase();

    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<dict>',
        '  <key>PayloadContent</key>',
        '  <array>',
        '    <dict>',
        '      <key>PayloadCertificateFileName</key><string>webview-lens-ca.cer</string>',
        `      <key>PayloadContent</key><data>${derBase64}</data>`,
        '      <key>PayloadDescription</key><string>Local dev Root CA for webview-lens iOS override</string>',
        `      <key>PayloadDisplayName</key><string>${name}</string>`,
        `      <key>PayloadIdentifier</key><string>dev.webview-lens.ca.cert.${id}</string>`,
        '      <key>PayloadType</key><string>com.apple.security.root</string>',
        `      <key>PayloadUUID</key><string>${certUuid}</string>`,
        '      <key>PayloadVersion</key><integer>1</integer>',
        '    </dict>',
        '  </array>',
        '  <key>PayloadDescription</key><string>Install and trust this profile in Settings → General → About → Certificate Trust Settings to enable webview-lens local dev override on iOS.</string>',
        `  <key>PayloadDisplayName</key><string>${name}</string>`,
        `  <key>PayloadIdentifier</key><string>dev.webview-lens.ca.profile.${id}</string>`,
        '  <key>PayloadOrganization</key><string>webview-lens</string>',
        '  <key>PayloadRemovalDisallowed</key><false/>',
        '  <key>PayloadType</key><string>Configuration</string>',
        `  <key>PayloadUUID</key><string>${rootUuid}</string>`,
        '  <key>PayloadVersion</key><integer>1</integer>',
        '</dict>',
        '</plist>',
    ].join('\n');
};
