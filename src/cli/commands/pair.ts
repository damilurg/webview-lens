// `pair android`: connects a phone over Wi-Fi by the code it shows. The code is typed when asked and
// is not echoed; as an argument it is refused, since it would stay in the shell history.

import { isPhoneAddress } from '../../node/adb-pair.ts';
import { resolveAdb } from '../../node/adb.ts';
import type { CliContext } from '../context.ts';
import { askHidden } from '../ask.ts';
import { terminal } from '../output.ts';
import { androidProvider } from '../providers.ts';

const STEPS = [
    'On the phone (Android 11+, on the same Wi-Fi as this computer):',
    '  Settings → Developer options → Wireless debugging → on → Pair device with pairing code',
];

export const pair = async ({ args }: CliContext): Promise<void> => {
    const [platform, address, ...rest] = args;

    // The arguments are not repeated in these messages: one of them may be the pairing code.
    if (platform !== 'android') {
        throw new Error(
            'Only Android pairs by code: webview-lens pair android [IP:port]. An iPhone connects with a cable',
        );
    }
    if (rest.length > 0 || (address !== undefined && !isPhoneAddress(address))) {
        throw new Error(
            'Expected webview-lens pair android [IP:port], with the address from the pairing dialog, such as 192.168.1.86:37099. The code is asked for: as an argument it would stay in the shell history',
        );
    }

    const adbPath = resolveAdb();

    STEPS.forEach((line) => terminal.line(line));
    if (!address) terminal.line('Looking for the phone…');

    const { pairing, discovery } = androidProvider();
    const { address: serial, name = 'phone' } = await pairing.pair({
        ...(address ? { address } : {}),
        askCode: (at) => askHidden(`Pairing code from the phone at ${at} (not shown): `),
        log: terminal.line,
        adbPath,
    });

    terminal.line(`✓ Connected over Wi-Fi: ${name} (${serial})`);

    const others = (await discovery.list()).filter(
        (device) => device.ready && device.address !== serial,
    );

    if (others.length > 0) {
        terminal.line(
            `Several phones are connected (one on a cable and Wi-Fi counts twice): unplug the cable or pass --serial "${serial}"`,
        );
    }
    terminal.line('Next: webview-lens doctor');
};
