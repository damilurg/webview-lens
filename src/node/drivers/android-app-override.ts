// `develop` on Android: every page of the phone is attached to in turn and gets the local page through
// its DevTools connection. The phone is the first one that had the page, on a cable or over Wi-Fi.

import {
    type AppOverride,
    type AppPages,
    type CreateAppOverride,
    type PageEnd,
} from '../../application/develop.ts';
import { type AdbRunner, releaseForwards, removeReversePort } from '../adb.ts';
import { adbFor } from '../adb-async.ts';
import { type CableLink, type CablePhone, createCableLink } from '../adb-cable.ts';
import { createWifiLink, type WifiPhone } from '../adb-wifi.ts';
import { type DevtoolsPage, openCdp, type PagePredicate } from '../cdp.ts';
import { waitForOtherPageOnScreen, waitForPageWithAdb } from '../device.ts';
import { startDevtoolsLink } from '../devtools-link.ts';
import type { OverrideLogger, OverrideOptions, OverrideSession } from '../override.ts';
import type { TelemetryOptions } from '../telemetry.ts';
import type { OverridePort } from './ports.ts';

/** The phone `dev` works with: the one adb lists, or one kept over Wi-Fi. */
type Phone = CablePhone & Partial<Pick<WifiPhone, 'watch'>>;

export interface PhoneLink {
    connect(signal: AbortSignal): Promise<Phone>;
    /** The phone behind the port, once its page is found: the one to stay with. */
    keep?: CableLink['keep'];
}

export interface PhoneLinkOptions {
    transport?: 'wifi' | undefined;
    serial?: string | undefined;
    log: (line: string) => void;
    warn: (line: string) => void;
}

export const createPhoneLink = ({ transport, serial, log, warn }: PhoneLinkOptions): PhoneLink => {
    const options = { ...(serial ? { serial } : {}), log };

    return transport === 'wifi' ? createWifiLink({ ...options, warn }) : createCableLink(options);
};

/**
 * Forwards each separate HMR port to the phone (`adb reverse`) for every page it attaches to, since
 * the phone forgets them when it disconnects, and removes them on exit.
 */
const createHmrReverser = (hmrPorts: readonly number[]) => {
    let reversed: { hmrPort: number; atExit: AdbRunner }[] = [];

    return {
        async reverseAll({ serial, adb }: Pick<Phone, 'serial' | 'adb'>) {
            const { run, atExit } = adbFor(serial, adb);

            reversed = [];
            for (const hmrPort of hmrPorts) {
                const rule = { hmrPort, atExit };

                // Kept before adb answers: Ctrl+C may come first.
                reversed.push(rule);
                try {
                    await run(['reverse', `tcp:${hmrPort}`, `tcp:${hmrPort}`]);
                } catch {
                    // The CDP bridge shim still relays WebSockets on this port.
                    reversed = reversed.filter((one) => one !== rule);
                }
            }
        },
        removeAll() {
            for (const { hmrPort, atExit } of reversed) {
                try {
                    removeReversePort(hmrPort, atExit);
                } catch {
                    // Best-effort cleanup on exit: the phone may be gone already.
                }
            }
        },
    };
};

export interface AndroidAppOptions {
    override: OverridePort<OverrideOptions, OverrideSession>;
    phones: PhoneLink;
    /** The forwarded port of the page, and the port of its DevTools for the person. */
    port: string;
    linkPort: string;
    isTarget: PagePredicate;
    /** Which app and phone, and where goes what the page is waited for. */
    target: { app?: string; serial?: string; log: (line: string) => void };
    logger: OverrideLogger;
    /** Where the console of the page goes, when it is asked for. */
    pageLog: TelemetryOptions;
    warn: (line: string) => void;
}

const processDeps = {
    waitForPage: waitForPageWithAdb,
    waitForOtherPage: waitForOtherPageOnScreen,
    startLink: startDevtoolsLink,
    connect: openCdp,
    releaseForwards,
};

export const createAndroidAppOverride =
    (
        {
            override,
            phones,
            port,
            linkPort,
            isTarget,
            target,
            logger,
            pageLog,
            warn,
        }: AndroidAppOptions,
        {
            waitForPage,
            waitForOtherPage,
            startLink,
            connect,
            releaseForwards: release,
        }: typeof processDeps = processDeps,
    ): CreateAppOverride =>
    ({ local, remote: stand, rules, inPage, logs }, { own, report }): AppOverride => {
        const { hmrPorts, ...sockets } = inPage;
        const hmr = createHmrReverser(hmrPorts);

        if (hmrPorts.length > 0) own(hmr.removeAll);
        own(release);

        // Until then DevTools could open one phone and go over to another (see devtools.ts).
        let isPhoneKnown = false;
        const link = startLink({
            port: linkPort,
            devtoolsPort: port,
            isTarget: (page) => isPhoneKnown && isTarget(page),
            log: warn,
        });
        let running: OverrideSession | undefined;

        own(link.close);

        const pages: AppPages<Phone, { page: DevtoolsPage; phone: Phone }> = {
            findDevice: ({ signal }) => phones.connect(signal),
            findPage: async (phone, { signal }) => {
                const page = await waitForPage(port, isTarget, {
                    ...target,
                    ...(phone.serial ? { serial: phone.serial } : {}),
                    adb: phone.adb,
                    signal,
                    // What blocks the page no longer matters once the phone is gone.
                    log: (line) => {
                        if (!signal.aborted) target.log(line);
                    },
                });
                const kept: Phone = (await phones.keep?.(port, signal)) ?? phone;

                isPhoneKnown = true;

                return { page: { page, phone: kept }, device: kept.id };
            },
            attach: async ({ page, phone }, { signal, own: ownInRound }) => {
                const remote = stand ?? new URL(page.url).origin;

                if (phone.watch) ownInRound(phone.watch(port));
                await hmr.reverseAll(phone);
                signal.throwIfAborted();
                report({ type: 'page', title: page.title, remote, devtoolsUrl: link.url });

                const started = await override.start({
                    page,
                    remote,
                    local,
                    ...rules,
                    ...sockets,
                    ...(hmrPorts.length > 0 ? { hmrPorts } : {}),
                    telemetry: logs ? pageLog : false,
                    logger,
                    // A phone that is gone answers nothing: only closing the connection ends the attach.
                    connect: (url) => connect(url, { signal }),
                });

                running = started;
                ownInRound(() => {
                    running = undefined;
                });
                report({ type: 'serving', remote, local, canReload: true });

                return {
                    ended: Promise.race<PageEnd>([
                        started.closed.then(() => ({ type: 'page-closed' })),
                        // Follow the app: a WebView recreated on rotation or a new screen takes over,
                        // and the one we hold stays alive but hidden.
                        waitForOtherPage(port, page.id, isTarget, { signal }).then(({ url }) => ({
                            type: 'page-replaced',
                            url,
                        })),
                    ]),
                };
            },
        };

        return { pages, reload: async () => running?.reload() };
    };
