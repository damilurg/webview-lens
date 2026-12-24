// The composition root of the providers: what each one is made of when a person runs a command.

import { createAndroidProvider } from '../node/drivers/android-provider.ts';
import { createIosProvider } from '../node/drivers/ios/provider.ts';
import { startWebKitLab } from '../node/drivers/playwright/lab.ts';
import { loadPlaywright } from '../node/drivers/playwright/load.ts';
import type { DeviceProvider } from '../node/drivers/ports.ts';
import type { DeviceDriver } from '../node/drivers/types.ts';
import { startAskingProxy } from './ios-proxy.ts';

export const androidProvider = createAndroidProvider;

export const iosProvider = (driver?: DeviceDriver) =>
    createIosProvider({ startProxy: startAskingProxy, ...(driver ? { driver } : {}) });

/** The provider around the driver that --platform or the connected phone has chosen. */
export const providerOf = (driver: DeviceDriver): DeviceProvider =>
    driver.platform === 'ios' ? iosProvider(driver) : androidProvider({ driver });

/**
 * WebKit without a phone, for `emulate` and `audit` alone. Playwright is looked for only when this is called.
 * `routing`: for a page at the origin of a stand; `headless`: without a window.
 */
export const startLab = ({ routing, headless = false }: { routing: boolean; headless?: boolean }) =>
    startWebKitLab({ playwright: loadPlaywright({ routing }), headless });
