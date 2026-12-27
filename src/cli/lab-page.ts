// What a command that shows a page in WebKit on this computer opens: an address as it is, or the local
// server at the origin of a stand (`--remote`). `emulate` and `audit` share it.

import type { Scope } from '../core/scope.ts';
import type { LabPageOptions } from '../node/drivers/playwright/lab.ts';
import { createUrlMapper } from '../node/override.ts';
import { resolvePreset } from '../node/presets.ts';
import { waitForServer } from '../node/server-process.ts';
import { isHttpUrl } from '../shared/utils.ts';
import type { CliContext } from './context.ts';
import { terminal } from './output.ts';
import { basePathOptions } from './runtime.ts';

export const DEFAULT_DEVICE = 'iphone-16-pro';

const THIS_COMPUTER: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

const pageAddress = (given: string): string => {
    if (isHttpUrl(given) && URL.canParse(given)) return given;

    const withScheme = `http://${given}`;
    const hint =
        !given.includes('://') && URL.canParse(withScheme) ? `. Did you mean ${withScheme}?` : '';

    throw new Error(`Expected an address that starts with http:// or https://${hint}`);
};

/** The local server where the command line names no address, as for `dev`. */
const configuredAddress = ({ cfg }: Pick<CliContext, 'cfg'>): string =>
    pageAddress(cfg.local ?? (process.env.LOCAL_URL || 'http://localhost:3000'));

/** What to open, and the local server behind it. */
export interface Opening extends Pick<LabPageOptions, 'url' | 'origin'> {
    /** To wait for; undefined: the address is not on this computer. */
    server?: string;
}

/** The address as it is: of the local server, or any other. */
const openDirectly = (url: string): Opening => {
    const { origin, hostname } = new URL(url);

    return { url, ...(THIS_COMPUTER.includes(hostname) ? { server: origin } : {}) };
};

/** `given` may be an address of the local server or of the stand: the page is the same. */
const openAtOrigin = (
    remote: string,
    given: string | undefined,
    { cfg, progress }: Pick<CliContext, 'cfg' | 'progress'>,
): Opening => {
    const isOfStand = given !== undefined && new URL(given).origin === remote;
    const localUrl = given === undefined || isOfStand ? configuredAddress({ cfg }) : given;
    const local = new URL(localUrl).origin;

    if (!isHttpUrl(remote)) throw new Error('Expected --remote with http:// or https://');
    if (local === remote) {
        throw new Error(
            `--remote ${remote} is the local server itself: give the origin of the stand, or leave --remote out`,
        );
    }

    const { remoteBase, localBase } = basePathOptions(cfg);
    const bases = { ...(remoteBase ? { remoteBase } : {}), ...(localBase ? { localBase } : {}) };
    const mapper = createUrlMapper({ remote, local, ...bases });
    const wanted = isOfStand ? given : mapper.toRemote(localUrl);

    return {
        // An address outside the bases has no place on the stand.
        url: mapper.matchesRemote(wanted) ? wanted : mapper.entryUrl,
        server: local,
        origin: {
            remote,
            local,
            ...bases,
            hmrPorts: cfg.hmrPorts ?? [],
            quietPrefixes: cfg.quiet ?? resolvePreset(cfg.preset ?? 'auto').quietPrefixes,
            forwardedHeaders: Boolean(cfg.forwarded),
            logger: { request: progress, error: terminal.error },
        },
    };
};

/** `address`: from the command line; without one the local server of the project. */
export const openingOf = (address: string | undefined, ctx: CliContext): Opening => {
    const given = address === undefined ? undefined : pageAddress(address);

    return ctx.remoteOrigin
        ? openAtOrigin(ctx.remoteOrigin, given, ctx)
        : openDirectly(given ?? configuredAddress(ctx));
};

/** Waits for the local server, or starts it with `--cmd`, and says who answers for the stand. */
export const waitForLocal = async (
    { server, origin }: Opening,
    { cfg, progress }: Pick<CliContext, 'cfg' | 'progress'>,
    scope: Pick<Scope, 'own'>,
): Promise<void> => {
    if (server) {
        await waitForServer(server, {
            ...(cfg.cmd ? { command: cfg.cmd } : {}),
            log: progress,
            onStart: ({ stop }) => scope.own(stop),
        });
    }
    if (origin) {
        progress(
            `${origin.remote} is answered by ${origin.local} in this window; the stand is not asked`,
        );
        if (cfg.bypass) {
            progress('--bypass is not used here: those paths are asked locally too');
        }
    }
};
