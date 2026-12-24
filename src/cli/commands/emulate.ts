// `emulate ios`: a page in the WebKit that Playwright brings, for looking at it without an iPhone.
// It is not one, and the command says so each time. With --remote the page is at the origin of a
// stand and the local server answers, as with `dev` on a phone.

import { findProfile, formatLabReport, labReport } from '../../core/device-profile.ts';
import { createScope } from '../../core/scope.ts';
import type { LabPageOptions } from '../../node/drivers/playwright/lab.ts';
import { createLogger } from '../../node/logger.ts';
import { createUrlMapper } from '../../node/override.ts';
import { resolvePreset } from '../../node/presets.ts';
import { waitForServer } from '../../node/server-process.ts';
import { errorMessage, isHttpUrl } from '../../shared/utils.ts';
import type { CliContext } from '../context.ts';
import { requestLog, terminal } from '../output.ts';
import { startLab } from '../providers.ts';
import { basePathOptions, registerCleanup } from '../runtime.ts';

const USAGE = 'webview-lens emulate ios [url] [--device <name>] [--remote <origin>]';

const emulateLog = createLogger('emulate');

const DEFAULT_DEVICE = 'iphone-16-pro';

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
interface Opening extends Pick<LabPageOptions, 'url' | 'origin'> {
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
    { cfg }: Pick<CliContext, 'cfg'>,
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
            logger: requestLog,
        },
    };
};

export const emulate = async (ctx: CliContext): Promise<void> => {
    const { args, cfg, values, remoteOrigin } = ctx;
    const [platform, address, ...rest] = args;

    if (platform !== 'ios' || rest.length > 0) {
        throw new Error(`Expected ${USAGE}: only ios, one address`);
    }

    const given = address === undefined ? undefined : pageAddress(address);
    const { url, server, origin } = remoteOrigin
        ? openAtOrigin(remoteOrigin, given, ctx)
        : openDirectly(given ?? configuredAddress(ctx));
    const profile = findProfile(values.device ?? DEFAULT_DEVICE);
    const scope = createScope((error) => emulateLog.warn(`release failed: ${errorMessage(error)}`));

    // Before the browser starts: the command may be stopped meanwhile.
    registerCleanup(() => void scope.close());

    const lab = await startLab({ routing: origin !== undefined });

    scope.own(lab.close);
    terminal.line(`WebKit from Playwright ${lab.engine.playwright}, not from an iPhone`);
    formatLabReport(labReport({ profile, runningEngine: lab.engine.webkit })).forEach((line) =>
        terminal.line(line),
    );

    try {
        if (server) {
            await waitForServer(server, {
                ...(cfg.cmd ? { command: cfg.cmd } : {}),
                log: terminal.line,
                onStart: ({ stop }) => scope.own(stop),
            });
        }
        if (origin) {
            terminal.line(
                `${origin.remote} is answered by ${origin.local} in this window; the stand is not asked`,
            );
            if (cfg.bypass) {
                terminal.line('--bypass is not used here: those paths are asked locally too');
            }
        }
        terminal.line(`Opening ${url}…`);

        const page = await lab.openPage({
            url,
            profile,
            signal: scope.signal,
            ...(origin ? { origin } : {}),
            onOrigin: (at) => {
                terminal.line(
                    at === new URL(url).origin
                        ? `The page is back at ${at}`
                        : `The page went to ${at}: this is not your local server`,
                );
            },
        });

        terminal.line(
            'Opened, without the cookies and storage of your browsers. Close the window or press Ctrl+C to end',
        );
        await page.closed;
    } finally {
        await scope.close();
    }
};
