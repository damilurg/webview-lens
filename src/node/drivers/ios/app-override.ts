// `develop` on iOS: one proxy serves the local page for the whole run. A page is looked for only to
// stream its console, which goes over the cable.

import type { CreateAppOverride } from '../../../application/develop.ts';
import type { Scope } from '../../../core/scope.ts';
import type { OverrideLogger } from '../../override.ts';
import type { FollowOptions, InspectorPort } from '../ports.ts';
import type { InspectableTarget } from '../types.ts';
import type { IosMitmProxy } from './mitm-proxy.ts';
import { detectLanAddresses, type NetworkWatchState, networkHints } from './network.ts';
import type { IosProvider } from './provider.ts';

const NETWORK_CHECK_MS = 5000;

export interface IosAppOptions {
    provider: Pick<IosProvider, 'inspector' | 'override'>;
    /** The proxy has to know before any page which host to answer for. */
    remote: string;
    port: number;
    target: FollowOptions;
    logger: OverrideLogger;
    warn: (line: string) => void;
    /** The proxy listens: `host` is what to enter on the iPhone. */
    onListening: (proxy: { host: string; port: number; targetHost: string; local: string }) => void;
    /** Starts what the page is reached through; `own` stops it. */
    ensureInspector: (own: Scope['own']) => Promise<void>;
    attachLogs: (
        inspector: Pick<InspectorPort, 'inspect'>,
        target: InspectableTarget,
        scope: Scope,
    ) => Promise<{ closed: Promise<void> }>;
    attachTimeoutMs: number;
    lanAddresses?: typeof detectLanAddresses;
}

export const createIosAppOverride =
    ({
        provider: { inspector, override },
        remote,
        port,
        target,
        logger,
        warn,
        onListening,
        ensureInspector,
        attachLogs,
        attachTimeoutMs,
        lanAddresses = detectLanAddresses,
    }: IosAppOptions): CreateAppOverride =>
    async ({ local, rules, logs }, { own, signal, report }) => {
        /** Says when the phone cannot be reaching the proxy (see network.ts). */
        const watchNetwork = (announced: string, proxy: IosMitmProxy) => {
            const startedAt = Date.now();
            let state: NetworkWatchState = {
                announced,
                port: proxy.port,
                connections: 0,
                elapsedMs: 0,
                hintedNoClient: false,
            };
            const timer = setInterval(() => {
                const next = networkHints(
                    {
                        ...state,
                        connections: proxy.connections(),
                        elapsedMs: Date.now() - startedAt,
                    },
                    lanAddresses(),
                );

                for (const line of next.lines) warn(line);
                state = next.state;
            }, NETWORK_CHECK_MS);

            timer.unref();
            own(() => clearInterval(timer));
        };

        const proxy = await override.start({ ...rules, remote, local, port, logger });

        own(proxy.close);
        signal.throwIfAborted();

        const host = lanAddresses()[0] ?? 'localhost';

        onListening({ host, port: proxy.port, targetHost: proxy.targetHost, local });
        watchNetwork(host, proxy);
        if (!logs) return {};

        await ensureInspector(own);

        const { findDevice, findPage } = inspector.follow(target);

        return {
            pages: {
                findDevice,
                findPage,
                attach: async (page: InspectableTarget, scope) => {
                    const { closed } = await attachLogs(inspector, page, scope);

                    report({ type: 'logs', url: page.url });

                    return { ended: closed };
                },
                attachTimeoutMs,
            },
        };
    };
