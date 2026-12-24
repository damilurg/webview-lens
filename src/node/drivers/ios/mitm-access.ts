// Who gets what from the iOS proxy. It listens on the network, and a private address there says only
// that a device is near, not whose it is. So a device never reaches through the proxy what this
// computer keeps to itself (a database, adb, the inspector on localhost), and no single one takes
// every connection. Programs of this computer reach all of that without the proxy: not limited here.

import dns from 'node:dns';
import net from 'node:net';

import { unbracketHost } from '../../../shared/utils.ts';

const listOf = (subnets: readonly (readonly [string, number])[]): net.BlockList => {
    const list = new net.BlockList();

    for (const [prefix, bits] of subnets) {
        list.addSubnet(prefix, bits, net.isIPv6(prefix) ? 'ipv6' : 'ipv4');
    }

    return list;
};

const has = (list: net.BlockList, address: string): boolean => {
    const family = net.isIP(address);

    return family !== 0 && list.check(address, family === 6 ? 'ipv6' : 'ipv4');
};

const LOOPBACK = listOf([
    ['127.0.0.0', 8],
    ['::1', 128],
]);

/** Addresses that lead back into this computer, or to no single host at all. */
const CLOSED = listOf([
    ['0.0.0.0', 8],
    ['127.0.0.0', 8],
    // Metadata of a cloud machine: it answers any program there with that machine's keys.
    ['169.254.169.254', 32],
    ['fd00:ec2::254', 128],
    // Multicast, reserved, broadcast.
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
    ['ff00::', 8],
    // `::`, `::1` and the old way to write IPv4 in IPv6.
    ['::', 96],
]);

/** Whether a client is a program of this computer: curl, the iOS Simulator, another proxy. */
export const isThisComputer = (address: string | undefined): boolean =>
    address !== undefined && has(LOOPBACK, address);

/** `dns.lookup` asked for every address of a name. */
export type LookupAll = (
    hostname: string,
    options: dns.LookupOptions & { all: true },
    callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

export interface DestinationGuard {
    /** Whether a device on the network may reach this address. */
    allows(address: string, port: number): boolean;
    /**
     * The `lookup` of one connection for a device. The connection gets the very addresses that were
     * checked: asked a second time, a name could answer with another one (DNS rebinding).
     */
    lookupFor(port: number, onRefused: (address: string) => void): net.LookupFunction;
}

/** Everything but the closed addresses; of those, the `--local` server at its own port. */
export const createDestinationGuard = ({
    localUrl,
    lookup = dns.lookup,
}: {
    localUrl: URL;
    lookup?: LookupAll | undefined;
}): DestinationGuard => {
    const localHost = unbracketHost(localUrl.hostname);
    const isLocalHere = localHost === 'localhost' || has(LOOPBACK, localHost);
    const localPort = Number(localUrl.port) || (localUrl.protocol === 'https:' ? 443 : 80);
    const allows = (address: string, port: number): boolean => {
        if (net.isIP(address) === 0) return false;
        if (!has(CLOSED, address)) return true;

        return isLocalHere && port === localPort && has(LOOPBACK, address);
    };

    return {
        allows,
        lookupFor: (port, onRefused) => (hostname, options, callback) => {
            lookup(hostname, { ...options, all: true }, (error, addresses) => {
                const [first] = addresses ?? [];

                if (error || !first) {
                    callback(error ?? new Error(`${hostname} has no address`), '');

                    return;
                }

                const closed = addresses.find(({ address }) => !allows(address, port));

                if (closed) {
                    onRefused(closed.address);
                    callback(new Error(`${hostname} is not open to the network`), '');

                    return;
                }
                if (options.all) {
                    callback(null, addresses);

                    return;
                }
                callback(null, first.address, first.family);
            });
        },
    };
};

/** An address an ad blocker gives for a blocked name: refused like the others, no news to anyone. */
export const isNowhere = (address: string): boolean => address === '0.0.0.0' || address === '::';

const MAX_OPEN_QUESTIONS = 20;

/**
 * Whether a device may use the proxy: asked once for each address, and the answer holds until the
 * proxy closes. A device over the number of open questions is refused, and asked about later.
 */
export const createAdmission = (
    approve: (client: string) => Promise<boolean>,
): ((client: string) => Promise<boolean>) => {
    const answers = new Map<string, Promise<boolean>>();
    let open = 0;

    return (client) => {
        const known = answers.get(client);

        if (known) return known;
        if (open >= MAX_OPEN_QUESTIONS) return Promise.resolve(false);
        open += 1;

        const answer = approve(client)
            // Nobody could be asked: not let in.
            .catch(() => false)
            .finally(() => {
                open -= 1;
            });

        answers.set(client, answer);

        return answer;
    };
};

/** How many of something each client holds at once. */
export const createShare = (
    max: number,
): { take(client: string): boolean; giveBack(client: string): void } => {
    const held = new Map<string, number>();

    return {
        take(client) {
            const count = held.get(client) ?? 0;

            if (count >= max) return false;
            held.set(client, count + 1);

            return true;
        },
        giveBack(client) {
            const count = (held.get(client) ?? 0) - 1;

            if (count > 0) {
                held.set(client, count);

                return;
            }
            held.delete(client);
        },
    };
};

/** Whether a client stays within `max` times in `ms`; all clients are counted anew after that. */
export const createRate = (
    max: number,
    ms: number,
    now: () => number = Date.now,
): ((client: string) => boolean) => {
    const counts = new Map<string, number>();
    let since = -Infinity;

    return (client) => {
        if (now() - since >= ms) {
            since = now();
            counts.clear();
        }

        const count = (counts.get(client) ?? 0) + 1;

        counts.set(client, count);

        return count <= max;
    };
};
