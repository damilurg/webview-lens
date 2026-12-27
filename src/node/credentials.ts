// Who gets the cookies and tokens of the stand under `dev`. The local server on this computer does, or
// signing in would not work there. A server on another computer does only when the person says so: a
// private address says that it is near, not whose it is, and http:// shows it all on the way there.

import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';

import { unbracketHost } from '../shared/utils.ts';
import { isSecretName } from './redact.ts';

/** `dns.lookup` asked for every address of a name. */
export type LookupAll = (
    hostname: string,
    options: dns.LookupOptions & { all: true },
    callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

export interface CredentialGateOptions {
    /** The local server, such as `http://localhost:3000`. */
    local: string;
    /** They go to another computer too. */
    allowCredentials: boolean;
    /** Told once when they are held back, and once when they go to another computer. */
    log: (line: string) => void;
    lookup?: LookupAll;
    /** The addresses of this computer now: they change with the network. */
    ownAddresses?: () => string[];
    now?: () => number;
}

export interface CredentialGate {
    /** Whether the local server may have them, asked for each request. */
    isOpen(): Promise<boolean>;
}

/** How long the addresses of a name hold: a page asks for hundreds of files at once. */
const NAME_HOLDS_MS = 5000;

const interfaceAddresses = (): string[] =>
    Object.values(os.networkInterfaces()).flatMap((list) =>
        (list ?? []).map(({ address }) => address),
    );

/** `0.0.0.0` and `::` are no address of a server, but a connection to them stays on this computer. */
const HERE = (() => {
    const list = new net.BlockList();

    list.addSubnet('127.0.0.0', 8, 'ipv4');
    list.addAddress('0.0.0.0', 'ipv4');
    list.addAddress('::1', 'ipv6');
    list.addAddress('::', 'ipv6');

    return list;
})();

const familyOf = (address: string): 'ipv4' | 'ipv6' => (net.isIPv6(address) ? 'ipv6' : 'ipv4');

const isOwnAddress = (address: string, ownAddresses: () => string[]): boolean => {
    if (net.isIP(address) === 0) return false;
    if (HERE.check(address, familyOf(address))) return true;

    const own = new net.BlockList();

    for (const one of ownAddresses()) {
        const [plain = ''] = one.split('%');

        if (net.isIP(plain) !== 0) own.addAddress(plain, familyOf(plain));
    }

    return own.check(address, familyOf(address));
};

const LOCALHOST = /(?:^|\.)localhost$/;

export const createCredentialGate = ({
    local,
    allowCredentials,
    log,
    lookup = dns.lookup,
    ownAddresses = interfaceAddresses,
    now = Date.now,
}: CredentialGateOptions): CredentialGate => {
    const { hostname, origin } = new URL(local);
    const host = unbracketHost(hostname);
    let addresses: Promise<string[]> = Promise.resolve([]);
    let askedAt = -Infinity;
    const said = new Set<string>();
    const sayOnce = (line: string) => {
        if (said.has(line)) return;
        said.add(line);
        log(line);
    };

    const addressesOf = (name: string): Promise<string[]> => {
        if (now() - askedAt < NAME_HOLDS_MS) return addresses;
        askedAt = now();
        addresses = new Promise((resolve) => {
            // A name without an address is nobody's, and not this computer's either.
            lookup(name, { all: true }, (error, found) =>
                resolve(error ? [] : found.map(({ address }) => address)),
            );
        });

        return addresses;
    };

    const isHere = async (): Promise<boolean> => {
        if (LOCALHOST.test(host)) return true;
        if (net.isIP(host) !== 0) return isOwnAddress(host, ownAddresses);

        const found = await addressesOf(host);

        // One address elsewhere is enough: the connection may take that one.
        return found.length > 0 && found.every((address) => isOwnAddress(address, ownAddresses));
    };

    return {
        async isOpen() {
            if (await isHere()) return true;
            if (allowCredentials) {
                sayOnce(
                    `Cookies and tokens of the stand go to ${origin}, another computer: allowed at the start`,
                );

                return true;
            }
            sayOnce(
                `Cookies and tokens of the stand are not sent to ${origin}: it is another computer, so its pages are without the sign-in. If you trust that computer and the network: --allow-credentials (allowCredentials in a script)`,
            );

            return false;
        },
    };
};

/** A token under a name that does not tell: `Bearer …`, `Basic …`, a JWT. */
export const CREDENTIAL_VALUE = /\b(?:bearer|basic)\s+\S|\beyJ[\w-]+\.[\w-]+\.[\w-]/i;

/** Whether a header lets its reader act as the person: `Cookie`, `Authorization`, `X-Api-Key`… */
export const isCredentialHeader = (name: string, value: string): boolean =>
    isSecretName(name) || /auth/i.test(name) || CREDENTIAL_VALUE.test(value);

/** The headers of a request without those that carry credentials. */
export const withoutCredentials = <T extends string | string[] | undefined>(
    headers: Record<string, T>,
): Record<string, T> => {
    const kept: Record<string, T> = {};

    for (const [name, value] of Object.entries(headers)) {
        if (isCredentialHeader(name, String(value))) continue;
        kept[name] = value;
    }

    return kept;
};
