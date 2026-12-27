// Shared Node-only filesystem, process-tree and socket helpers used across drivers and CLI tools.

import { parseJson, rec } from '../shared/decode.ts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

/** True when `file` exists and is a regular file. Never throws. */
export const isFile = (file: string): boolean => {
    try {
        return fs.statSync(file).isFile();
    } catch {
        return false;
    }
};

/** Immediate child directory paths inside `dir`, or `[]` when unreadable. */
export const listDirs = (dir: string): string[] => {
    try {
        return fs
            .readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => path.join(dir, entry.name));
    } catch {
        return [];
    }
};

/**
 * Searches `dir` for a file at relative path `segments` (e.g. `['platform-tools', 'adb']`),
 * descending up to `maxDepth` subdirectories.
 */
export const findFileInDirs = (
    dir: string,
    segments: readonly string[],
    maxDepth: number,
): string | undefined => {
    const direct = path.join(dir, ...segments);

    if (isFile(direct)) return direct;
    if (maxDepth <= 0) return undefined;

    for (const child of listDirs(dir)) {
        const found = findFileInDirs(child, segments, maxDepth - 1);

        if (found) return found;
    }

    return undefined;
};

/** Reads and parses `package.json` in `cwd` as a plain object, or returns undefined. */
export const readPackageJson = (cwd: string): Record<string, unknown> | undefined => {
    try {
        return rec(parseJson(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')));
    } catch {
        return undefined;
    }
};

export interface KillableProcess {
    readonly pid?: number | undefined;
    readonly exitCode: number | null;
    /** The signal that ended it; `exitCode` stays null then. */
    readonly signalCode?: NodeJS.Signals | null;
    kill(signal?: NodeJS.Signals | number): boolean;
}

/** Everything `pid` started, directly or not, from the `pid ppid` lines of `ps`. */
export const descendantsOf = (pid: number, psOutput: string): number[] => {
    const rows = psOutput.split('\n').map((line) => line.split(' ').filter(Boolean).map(Number));
    const found = [pid];

    // The list grows while it is walked: children of children are found in turn.
    for (const parent of found) {
        for (const [child, ppid] of rows) {
            if (ppid === parent && child !== undefined && !found.includes(child)) found.push(child);
        }
    }

    return found.slice(1);
};

/** Terminates a spawned process and what it started: a shell does not pass the signal on. */
export const killProcessTree = (
    child: KillableProcess,
    platform: string = process.platform,
): void => {
    if (child.exitCode !== null || child.signalCode || child.pid === undefined) return;
    if (platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });

        return;
    }

    const { stdout } = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });

    child.kill('SIGTERM');
    for (const pid of descendantsOf(child.pid, stdout ?? '')) {
        try {
            process.kill(pid, 'SIGTERM');
        } catch {
            // It ended together with its parent.
        }
    }
};

/** How long bytes already sent may take to reach the side that is still open. */
const DRAIN_MS = 30_000;

export interface PipeOptions {
    /** Connect over TLS with these options. */
    secure?: tls.ConnectionOptions | undefined;
    /** Give up when the target has not answered by then. */
    connectMs?: number;
    /** Finds the addresses of the target's name. Default: as the system does. */
    lookup?: net.LookupFunction | undefined;
    /** Close both sides after this long without a byte either way. Default: never. */
    idleMs?: number;
}

/**
 * Connects to a TCP target (or a TLS one when `secure` is given), invokes `onConnect` once open,
 * and pipes both sockets. Neither side outlives the other: an error closes both at once, an end
 * lets what is already on its way arrive first.
 */
export const connectAndPipe = (
    port: number,
    host: string,
    clientSocket: net.Socket,
    onConnect: (upstream: net.Socket) => void,
    { secure, connectMs = 15_000, lookup, idleMs = 0 }: PipeOptions = {},
): net.Socket => {
    const ready = () => {
        clearTimeout(connecting);
        onConnect(upstream);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
    };
    const upstream: net.Socket = secure
        ? tls.connect({ ...secure, port, host }, ready)
        : net.connect({ port, host, ...(lookup ? { lookup } : {}) }, ready);
    const cleanup = () => {
        upstream.destroy();
        clientSocket.destroy();
    };
    const connecting = setTimeout(cleanup, connectMs);
    const finish = (other: net.Socket) => {
        if (other.connecting) {
            other.destroy();

            return;
        }
        other.setTimeout(DRAIN_MS, () => other.destroy());
        other.destroySoon();
    };

    upstream.on('error', cleanup);
    clientSocket.on('error', cleanup);
    upstream.on('close', () => {
        clearTimeout(connecting);
        finish(clientSocket);
    });
    clientSocket.on('close', () => finish(upstream));
    if (idleMs > 0) clientSocket.setTimeout(idleMs, cleanup);

    return upstream;
};

/** The open sockets of a server, upgraded ones included, which Node itself does not close with it. */
export const createSocketSet = (): { add(socket: net.Socket): void; destroyAll(): void } => {
    const sockets = new Set<net.Socket>();

    return {
        add(socket) {
            sockets.add(socket);
            socket.once('close', () => sockets.delete(socket));
        },
        destroyAll() {
            for (const socket of sockets) socket.destroy();
        },
    };
};
