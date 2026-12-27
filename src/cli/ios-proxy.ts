// The iOS proxy of `dev` and `cert`: a device on the network is let in by the person at the terminal.

import { PROXY_LIMITS } from '../node/drivers/ios/mitm-limits.ts';
import {
    type IosMitmProxy,
    type IosMitmProxyOptions,
    startLimitedProxy,
} from '../node/drivers/ios/mitm-proxy.ts';
import { createApprover } from './approve.ts';
import { terminal } from './output.ts';

const NO_TERMINAL =
    'there is no terminal to ask in (input or output is redirected). Start this command in a terminal window of its own';

/** `startIosMitmProxy` that asks about each new device. Without a terminal none is let in. */
export const startAskingProxy = async (options: IosMitmProxyOptions): Promise<IosMitmProxy> => {
    const { canAsk, approve } = createApprover();
    const refuse = async (client: string) => {
        terminal.error(`${client} is refused: ${NO_TERMINAL}`);

        return false;
    };
    const proxy = await startLimitedProxy(options, PROXY_LIMITS, {
        approve: canAsk ? approve : refuse,
    });

    if (!canAsk) {
        terminal.error(`Devices on the network cannot use the proxy: ${NO_TERMINAL}`);
    }

    return proxy;
};
