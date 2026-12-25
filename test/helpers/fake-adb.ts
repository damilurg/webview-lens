// A stand-in for the adb server with phones on Wi-Fi. What it says and does when the network drops was
// recorded from adb 34.0.4 on Linux with its peer behind a link that was taken down:
//   - for a long time nothing changes: `devices` still says "device", the forwards stay, and a call
//     to the phone hangs;
//   - `disconnect` works at once and takes the forwards along; `connect` ends with code 0 also when
//     it fails;
//   - when adb does notice, the phone leaves the list, and its forwards are gone after it is back.
export interface FakeWifiPhone {
    /** ro.serialno */
    id: string;
    ip: string;
    port: number;
    model: string;
    isReachable: boolean;
    /** Whether the network lets the phone announce itself over mDNS. */
    isAnnounced: boolean;
    /** The port of `adb tcpip`: a connection without encryption. */
    plainPort?: number;
}

export interface FakeForward {
    serial: string;
    local: string;
    remote: string;
}

/** The call never ends: the caller's timeout has to stop it. */
export const HANGS = Symbol('hangs');

export type AdbAnswer = string | typeof HANGS;

export const createFakePhone = (phone: Partial<FakeWifiPhone> = {}): FakeWifiPhone => ({
    id: 'R5CR30ABCDE',
    ip: '192.168.1.86',
    port: 41235,
    model: 'Pixel_7',
    isReachable: true,
    isAnnounced: true,
    ...phone,
});

export const addressOf = ({ ip, port }: FakeWifiPhone): string => `${ip}:${port}`;

const PID = 4242;
const WINDOW =
    'mFocusedApp=ActivityRecord{1 u0 com.example.app/.Main t1}\nisKeyguardShowing=false\n';

export interface FakeAdbOptions {
    phones: FakeWifiPhone[];
    onForward?: (forward: FakeForward) => void;
    onForwardGone?: (forward: FakeForward) => void;
}

export const createFakeAdb = ({
    phones,
    onForward = () => undefined,
    onForwardGone = () => undefined,
}: FakeAdbOptions) => {
    const connected = new Map<string, { phone: FakeWifiPhone; state: string }>();
    const calls: string[] = [];
    let forwards: FakeForward[] = [];

    const removeForwards = (isGone: (forward: FakeForward) => boolean) => {
        const gone = forwards.filter(isGone);

        forwards = forwards.filter((forward) => !isGone(forward));
        gone.forEach(onForwardGone);
    };
    const drop = (serial: string) => {
        connected.delete(serial);
        removeForwards((forward) => forward.serial === serial);
    };

    const shell = (phone: FakeWifiPhone, command: string): string => {
        if (command === 'cat /proc/net/unix') return `0: 2 0 1 @webview_devtools_remote_${PID}\n`;
        if (command.startsWith('dumpsys')) return WINDOW;
        if (command.startsWith('ps')) return `PID NAME\n${PID} com.example.app\n`;
        if (command === 'getprop ro.serialno') return `${phone.id}\n`;
        if (command === 'getprop service.adb.tcp.port') return `${phone.plainPort ?? ''}\n`;
        if (command.startsWith('echo ')) return `${command.slice(5)}\n`;

        return '\n';
    };

    const connect = (address: string): string => {
        if (connected.has(address)) return `already connected to ${address}\n`;

        const phone = phones.find((one) => one.isReachable && addressOf(one) === address);

        if (!phone) return `failed to connect to '${address}': No route to host\n`;
        connected.set(address, { phone, state: 'device' });

        return `connected to ${address}\n`;
    };

    const forward = (serial: string, args: string[]): string => {
        if (args[0] === '--list') {
            return forwards.map((one) => `${one.serial} ${one.local} ${one.remote}\n`).join('');
        }
        if (args[0] === '--remove') {
            removeForwards(({ local }) => local === args[1]);

            return '';
        }

        const [local = '', remote = ''] = args;
        const added = { serial, local, remote };

        removeForwards((one) => one.local === local);
        forwards.push(added);
        onForward(added);

        return '';
    };

    /** One adb call: its output, an error for a code other than 0, or HANGS. */
    const answer = (argv: string[]): AdbAnswer => {
        calls.push(argv.join(' '));

        const [serial, args] = argv[0] === '-s' ? [argv[1] ?? '', argv.slice(2)] : ['', argv];
        const [command, ...rest] = args;

        if (command === 'devices') {
            const lines = [...connected].map(
                ([name, { phone, state }]) =>
                    `${name.padEnd(22)} ${state} product:p model:${phone.model} device:p transport_id:1`,
            );

            return ['List of devices attached', ...lines, '', ''].join('\n');
        }
        if (command === 'mdns') {
            const lines = phones
                .filter((phone) => phone.isReachable && phone.isAnnounced)
                .map((one) => `adb-${one.id}-x7Kq2z\t_adb-tls-connect._tcp\t${addressOf(one)}`);

            return ['List of discovered mdns services', ...lines, ''].join('\n');
        }
        if (command === 'connect') return connect(rest[0] ?? '');
        if (command === 'disconnect') {
            if (!connected.has(rest[0] ?? ''))
                throw new Error(`error: no such device '${rest[0]}'`);
            drop(rest[0] ?? '');

            return `disconnected ${rest[0]}\n`;
        }
        if (command === 'forward' && rest[0] === '--list') return forward(serial, rest);

        // Without -s adb takes the only phone there is.
        const [only = '', ...others] = connected.keys();
        const name = serial || (others.length === 0 ? only : '');
        const entry = connected.get(name);

        if (!entry) throw new Error(`adb: device '${name}' not found`);
        if (command === 'forward') return forward(name, rest);
        if (entry.state !== 'device') throw new Error('adb: device offline');
        if (!entry.phone.isReachable) return HANGS;
        if (command === 'shell') return shell(entry.phone, rest.join(' '));

        return '';
    };

    return {
        calls,
        answer,
        connect,
        /** An AdbRunner over it, where a call that hangs ends as createAdbProcess ends it. */
        run: (argv: string[]): string => {
            const output = answer(argv);

            if (output === HANGS) throw new Error('adb did not answer in 5 s');

            return output;
        },
        /** The phone under the name adb gives it when it connects by itself over mDNS. */
        connectByName: (phone: FakeWifiPhone): string => {
            const name = `adb-${phone.id}-x7Kq2z._adb-tls-connect._tcp`;

            connected.set(name, { phone, state: 'device' });

            return name;
        },
        /** The phone on a cable, where adb calls it by its id. */
        plug: (phone: FakeWifiPhone): string => {
            connected.set(phone.id, { phone, state: 'device' });

            return phone.id;
        },
        setState: (serial: string, state: string) => {
            const entry = connected.get(serial);

            if (entry) connected.set(serial, { ...entry, state });
        },
        /** adb has noticed that the phone is gone. */
        drop,
        forwards: (): readonly FakeForward[] => forwards,
        serials: (): string[] => [...connected.keys()],
    };
};
