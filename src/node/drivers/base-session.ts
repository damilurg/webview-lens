// Shared protocol-backed InspectorSession composition for Android (CDP) and iOS (WIP↔CDP bridge).

import { waitWithTimeout } from '../../shared/utils.ts';
import type { Cdp } from '../cdp.ts';
import { decodeEvaluateHandle, decodeEvaluateResult } from '../protocol.ts';
import type { PageImage, ScreenArea, ScreenCapture } from '../screenshot.ts';
import { attachTelemetry, type TelemetryOptions } from '../telemetry.ts';
import type {
    EvaluateOptions,
    InspectorCapabilities,
    InspectorSession,
    NavigateOptions,
    Platform,
} from './types.ts';

export interface ProtocolSessionOptions {
    platform: Platform;
    capabilities: InspectorCapabilities;
    /** Protocol-specific domain activation executed when live telemetry attaches. */
    enableTelemetry: () => Promise<void>;
    /** The picture of the visible part of the page; the protocols have no command in common. */
    captureScreen: (area: ScreenArea) => Promise<PageImage>;
}

/**
 * Builds the shared core of `InspectorSession` on top of any CDP-shaped transport
 * (raw Chromium CDP on Android or the WIP↔CDP bridge on iOS).
 */
export const createProtocolInspectorSession = (
    transport: Cdp,
    { platform, capabilities, enableTelemetry, captureScreen }: ProtocolSessionOptions,
): InspectorSession & ScreenCapture => ({
    platform,
    capabilities,
    async evaluate(
        expression: string,
        { awaitPromise = false }: EvaluateOptions = {},
    ): Promise<unknown> {
        if (!awaitPromise) {
            const evaluated = decodeEvaluateResult(
                await transport.send('Runtime.evaluate', { expression, returnByValue: true }),
            );

            return evaluated?.value;
        }

        // By reference first: a promise cannot be returned by value, it has to be awaited by id.
        const handle = decodeEvaluateHandle(
            await transport.send('Runtime.evaluate', { expression, returnByValue: false }),
        );

        if (!handle || handle.exception !== undefined) return undefined;
        if (handle.objectId === undefined) return handle.value;

        const settled = handle.isPromise
            ? await transport.send('Runtime.awaitPromise', {
                  promiseObjectId: handle.objectId,
                  returnByValue: true,
              })
            : // Not a promise: read the object it already made, without running the expression twice.
              await transport.send('Runtime.callFunctionOn', {
                  objectId: handle.objectId,
                  functionDeclaration: 'function () { return this; }',
                  returnByValue: true,
              });

        return decodeEvaluateResult(settled)?.value;
    },
    async addInitScript(source: string): Promise<void> {
        await transport.send('Page.addScriptToEvaluateOnNewDocument', { source });
    },
    async navigate(
        url: string,
        { waitForLoad = false, timeoutMs = 30_000 }: NavigateOptions = {},
    ): Promise<void> {
        if (!waitForLoad) {
            await transport.send('Page.navigate', { url });

            return;
        }

        const loaded = transport.once('Page.loadEventFired');

        await transport.send('Page.navigate', { url });
        await waitWithTimeout(loaded, timeoutMs);
    },
    async reload({ ignoreCache = false }: { ignoreCache?: boolean } = {}): Promise<void> {
        await transport.send('Page.reload', { ignoreCache });
    },
    async setCacheDisabled(disabled: boolean): Promise<void> {
        await transport.send('Network.setCacheDisabled', { cacheDisabled: disabled });
    },
    async attachTelemetry(options?: TelemetryOptions): Promise<() => void> {
        const detach = attachTelemetry(transport, options);

        await enableTelemetry();

        return detach;
    },
    captureScreen,
    close: () => transport.close(),
    closed: transport.closed,
});
