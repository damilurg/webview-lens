// The composition root of `dev`: how each platform's provider shows the local page in the app, with
// the flags it takes and the words a person reads. A new provider gets its entry here; the command and
// the use case (src/application/develop.ts) stay as they are.

import type { CreateAppOverride } from '../application/develop.ts';
import type { Platform } from '../core/device.ts';
import { createAndroidAppOverride, createPhoneLink } from '../node/drivers/android-app-override.ts';
import { createIosAppOverride } from '../node/drivers/ios/app-override.ts';
import type { DeviceDriver } from '../node/drivers/types.ts';
import type { FrameworkPreset } from '../node/presets.ts';
import { renderQrTerminal } from '../node/qr.ts';
import type { CliContext } from './context.ts';
import { pageLog, requestLog, terminal } from './output.ts';
import { androidProvider, iosProvider } from './providers.ts';
import { ATTACH_TIMEOUT_MS, attachLogs, ensureIosProxy, logAdbPath } from './runtime.ts';

export interface AppOverrideInput {
    ctx: CliContext;
    /** Chosen by --platform or by the phone that is connected. */
    driver: DeviceDriver;
    preset: FrameworkPreset;
}

/** Called before anything is started: flags that this provider cannot do without are checked here. */
export type AppOverrides = Readonly<
    Record<Platform, (input: AppOverrideInput) => CreateAppOverride>
>;

const android: AppOverrides['android'] = ({ ctx, driver, preset }) => {
    const { transport, serial, port, linkPort, isTarget, targetOptions } = ctx;
    const create = createAndroidAppOverride({
        override: androidProvider({ driver }).override,
        phones: createPhoneLink({
            transport,
            serial,
            log: targetOptions.log,
            warn: terminal.error,
        }),
        port,
        linkPort,
        isTarget,
        target: targetOptions,
        logger: requestLog,
        pageLog,
        warn: terminal.error,
    });

    return (request, stage) => {
        logAdbPath();
        terminal.line(`Preset: ${preset.name} (ws: ${request.inPage.wsPrefixes.join(', ')})`);

        return create(request, stage);
    };
};

const ios: AppOverrides['ios'] = ({ ctx, driver }) => {
    const { cfg, remoteOrigin, proxyPort, targetOptions } = ctx;

    if (!remoteOrigin) {
        throw new Error(
            'iOS `dev` override needs --remote <https://stand.example.com> so the selective MITM proxy knows which host to intercept.',
        );
    }

    return createIosAppOverride({
        provider: iosProvider(driver),
        remote: remoteOrigin,
        port: proxyPort,
        target: {
            ...targetOptions,
            matches: (t) =>
                t.type === 'page' &&
                (cfg.match ? t.url.includes(cfg.match) : t.url.startsWith(remoteOrigin)),
        },
        logger: requestLog,
        warn: terminal.error,
        onListening: ({ host, port, targetHost, local }) => {
            const lines = [
                `iOS selective MITM proxy listening on ${host}:${port}`,
                `Intercepting ONLY ${targetHost} → ${local} (other domains pass through)`,
                `Certificate for the iPhone (once for this stand): http://${host}:${port}/`,
                renderQrTerminal(`http://${host}:${port}/webview-lens.mobileconfig`),
                `Set iPhone Wi-Fi HTTP Proxy → Manual: Server ${host}, Port ${port}. Ctrl+C exits.`,
                'The iPhone and this computer must be on the same Wi-Fi (USB carries only the inspector).',
            ];

            for (const line of lines) terminal.line(line);
        },
        ensureInspector: (own) => ensureIosProxy(terminal.line, own),
        attachLogs,
        attachTimeoutMs: ATTACH_TIMEOUT_MS,
    });
};

export const APP_OVERRIDES: AppOverrides = { android, ios };
