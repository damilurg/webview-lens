import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
    createAdbProcess,
    createAdbRunner,
    describeDevices,
    findAdb,
    forwardWebView,
    isKeyguardShowing,
    parseDeviceList,
    parseDevices,
    parseFocusedPackage,
    parseForwards,
    parsePackagesByPid,
    parseWebViewSockets,
    pickWebViewSocket,
    PortTakenError,
    readPackagesByPid,
    releaseForwards,
    removeReversePort,
    reversePort,
    runSteps,
} from '../src/node/adb.ts';
import { diagnose, waitForPage } from '../src/node/device.ts';
import { fromGitBashPath } from '../src/node/paths.ts';

const DEBUG_APP = 'com.example.app.debug';
const RELEASE_APP = 'com.example.app';

describe('createAdbProcess', () => {
    // Node stands in for adb: a real child process, so the timeout and the kill are real too.
    const resolve = () => process.execPath;

    it('returns stdout', () => {
        assert.equal(createAdbProcess({ resolve })(['-e', 'process.stdout.write("ok")']), 'ok');
    });

    it('a hanging adb is killed with a message that says what to do', () => {
        const started = Date.now();
        const run = createAdbProcess({ resolve, timeoutMs: 300 });

        assert.throws(
            () => run(['-e', 'setTimeout(() => {}, 30000)']),
            /adb did not answer in 0\.3 s.*adb kill-server/,
        );
        assert.ok(Date.now() - started < 10_000);
    });

    it('other failures keep their own error', () => {
        assert.throws(
            () => createAdbProcess({ resolve })(['-e', 'process.exit(3)']),
            (error: unknown) => error instanceof Error && 'status' in error && error.status === 3,
        );
    });
});

describe('createAdbProcess with input', () => {
    it('writes it to stdin, where neither the process list nor the log shows it', () => {
        const run = createAdbProcess({ resolve: () => process.execPath, input: 'one line\n' });

        assert.equal(run(['-e', 'process.stdin.pipe(process.stdout)']), 'one line\n');
    });
});

describe('a phone over Wi-Fi', () => {
    // After a name conflict adb puts a space into the serial.
    const serial = 'adb-26151FDF60083B-9tP4nl (2)._adb-tls-connect._tcp';

    it('adb devices: a serial with a space stays whole, and so does a state', () => {
        assert.deepEqual(
            parseDevices(
                `List of devices attached\n${serial}\tdevice\nabc\tno permissions (user in plugdev group)\n`,
            ),
            [
                { serial, state: 'device' },
                { serial: 'abc', state: 'no permissions (user in plugdev group)' },
            ],
        );
    });

    it('adb devices -l: serial, state, transport and model', () => {
        assert.deepEqual(
            parseDeviceList(
                [
                    'List of devices attached',
                    `${serial} device product:panther model:Pixel_7 device:panther transport_id:3`,
                    'R5CR30ABCDE            unauthorized usb:1-1 transport_id:1',
                    '127.0.0.1:37098        offline transport_id:1',
                    'emulator-5554          device product:sdk model:sdk_gphone64 transport_id:7',
                    '????????????           no permissions (missing udev rules?); see [http://x] usb:1-1',
                    '',
                ].join('\r\n'),
            ),
            [
                { serial, state: 'device', transport: 'wifi', model: 'Pixel 7' },
                { serial: 'R5CR30ABCDE', state: 'unauthorized', transport: 'usb' },
                { serial: '127.0.0.1:37098', state: 'offline', transport: 'wifi' },
                {
                    serial: 'emulator-5554',
                    state: 'device',
                    transport: 'emulator',
                    model: 'sdk gphone64',
                },
                { serial: '????????????', state: 'no permissions', transport: 'usb' },
            ],
        );
    });

    it('its port forwards are read with the whole serial', () => {
        assert.deepEqual(
            parseForwards(`${serial} tcp:9223 localabstract:webview_devtools_remote_1\n`),
            [{ serial, local: 'tcp:9223', remote: 'localabstract:webview_devtools_remote_1' }],
        );
    });
});

describe('describeDevices', () => {
    it('phone connected and allowed debugging: no hint', () => {
        assert.equal(describeDevices('List of devices attached\nabc123\tdevice\n'), null);
    });

    it('empty list: connect over USB and turn debugging on', () => {
        assert.match(describeDevices('List of devices attached\n\n') ?? '', /USB/);
    });

    it('unauthorized: confirm on the phone screen', () => {
        assert.match(
            describeDevices('List of devices attached\r\nabc123\tunauthorized\r\n') ?? '',
            /confirm/,
        );
    });

    it('another state (offline) is named as it is', () => {
        assert.match(describeDevices('List of devices attached\nabc\toffline\n') ?? '', /offline/);
    });

    it('an offline phone: the cable for one on a cable, Wireless debugging for one on Wi-Fi', () => {
        const wifi = '192.168.1.86:41235';
        const offline = (serial: string) => `List of devices attached\n${serial}\toffline\n`;

        for (const hint of [
            describeDevices(offline('abc')),
            describeDevices(offline('abc'), 'abc'),
        ])
            assert.match(hint ?? '', /cable/);
        for (const hint of [describeDevices(offline(wifi)), describeDevices(offline(wifi), wifi)]) {
            assert.match(hint ?? '', /Wireless debugging/);
            assert.doesNotMatch(hint ?? '', /cable/);
        }
    });

    it('multiple online devices without serial: asks to pass --serial', () => {
        const output = 'List of devices attached\ndev1\tdevice\ndev2\tdevice\n';

        assert.deepEqual(parseDevices(output), [
            { serial: 'dev1', state: 'device' },
            { serial: 'dev2', state: 'device' },
        ]);
        assert.match(describeDevices(output) ?? '', /--serial/);
        assert.equal(describeDevices(output, 'dev2'), null);
        assert.match(describeDevices(output, 'missing') ?? '', /missing/);
    });

    it('createAdbRunner prefixes device commands with -s <serial> except adb devices', () => {
        const seen: string[][] = [];
        const runner = createAdbRunner('dev2', (args) => {
            seen.push(args);

            return '';
        });

        runner(['devices']);
        runner(['shell', 'dumpsys', 'window']);

        assert.deepEqual(seen, [['devices'], ['-s', 'dev2', 'shell', 'dumpsys', 'window']]);
    });
});

describe('isKeyguardShowing', () => {
    it('locked', () => assert.equal(isKeyguardShowing('  isKeyguardShowing=true\n'), true));
    it('unlocked', () => assert.equal(isKeyguardShowing('  isKeyguardShowing=false\n'), false));
});

describe('fromGitBashPath', () => {
    it('C:/Program Files/Git/faq → /faq', () => {
        assert.equal(fromGitBashPath('C:/Program Files/Git/faq'), '/faq');
    });

    it('Git at the drive root, path with a query', () => {
        assert.equal(fromGitBashPath('D:/Git/event/12?id=3'), '/event/12?id=3');
    });

    it('a normal path is unchanged', () => {
        assert.equal(fromGitBashPath('/events'), '/events');
    });
});

describe('findAdb', () => {
    const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'adb-home-'));
    const putAdb = (dir: string) => {
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'adb.exe');

        fs.writeFileSync(file, '');

        return file;
    };

    it('unpacked platform-tools in Downloads', () => {
        const home = tempHome();
        const adb = putAdb(
            path.join(home, 'Downloads', 'platform-tools-latest-windows', 'platform-tools'),
        );

        assert.equal(findAdb({ env: { PATH: '' }, home, platform: 'win32' }).adb, adb);
    });

    it('ADB wins over the other places', () => {
        const home = tempHome();
        const own = putAdb(path.join(home, 'tools'));

        putAdb(path.join(home, 'Downloads', 'platform-tools'));

        assert.equal(findAdb({ env: { ADB: own, PATH: '' }, home, platform: 'win32' }).adb, own);
    });

    it('ADB points at a missing file: keeps looking', () => {
        const home = tempHome();
        const adb = putAdb(path.join(home, 'Downloads', 'platform-tools'));

        assert.equal(
            findAdb({
                env: { ADB: path.join(home, 'none', 'adb.exe'), PATH: '' },
                home,
                platform: 'win32',
            }).adb,
            adb,
        );
    });

    it('nowhere: undefined and the places looked at', () => {
        const home = tempHome();
        const { adb, checked } = findAdb({ env: { PATH: '' }, home, platform: 'win32' });

        assert.equal(adb, undefined);
        assert.ok(checked.some((place) => place.includes('Downloads')));
    });
});

describe('pickWebViewSocket', () => {
    const sockets = ['webview_devtools_remote_13510', 'webview_devtools_remote_17576'];
    const packages = new Map([
        [13510, DEBUG_APP],
        [17576, RELEASE_APP],
    ]);

    it('the app on screen wins over a newer process', () => {
        assert.equal(
            pickWebViewSocket(sockets, DEBUG_APP, packages),
            'webview_devtools_remote_13510',
        );
    });

    it('another app on screen: the newest process', () => {
        assert.equal(
            pickWebViewSocket(sockets, 'com.android.launcher', packages),
            'webview_devtools_remote_17576',
        );
    });

    it('no sockets: undefined', () => {
        assert.equal(pickWebViewSocket([], RELEASE_APP, packages), undefined);
    });
});

describe('adb output parsing', () => {
    it('focused package from mCurrentFocus', () => {
        assert.equal(
            parseFocusedPackage(
                `  mCurrentFocus=Window{ac6bd9b u0 ${DEBUG_APP}/com.example.WebActivity}`,
            ),
            DEBUG_APP,
        );
    });

    it('notification shade focused: the app from mFocusedApp', () => {
        const dumpsys = [
            '  mCurrentFocus=Window{7642bd3 u0 NotificationShade}',
            `  mFocusedApp=ActivityRecord{240901449 u0 ${DEBUG_APP}/.ui.Main t589}`,
        ].join('\n');

        assert.equal(parseFocusedPackage(dumpsys), DEBUG_APP);
    });

    it('nothing known: undefined', () => {
        assert.equal(
            parseFocusedPackage('  mCurrentFocus=Window{7642bd3 u0 NotificationShade}'),
            undefined,
        );
    });

    it('packages by pid from ps', () => {
        const map = parsePackagesByPid(
            `  PID NAME\r\n13510 ${DEBUG_APP}\r\n17576 ${RELEASE_APP}\r\n`,
        );

        assert.equal(map.get(13510), DEBUG_APP);
        assert.equal(map.get(17576), RELEASE_APP);
        assert.equal(map.size, 2);
    });

    it('WebView sockets, deduplicated', () => {
        const unix =
            '0: 00 @webview_devtools_remote_1\n1: 00 @webview_devtools_remote_1\n2: 00 @chrome_devtools_remote';

        assert.deepEqual(parseWebViewSockets(unix), ['webview_devtools_remote_1']);
    });
});

describe('forwardWebView and diagnose with a fake adb', () => {
    const fakeAdb = (outputs: Record<string, string>) => {
        const calls: string[] = [];

        return {
            calls,
            run: (args: string[]) => {
                const key = args.join(' ');

                calls.push(key);

                return outputs[key] ?? '';
            },
        };
    };

    it('forwards the port to the socket of the app on screen', () => {
        const adb = fakeAdb({
            'shell cat /proc/net/unix':
                '@webview_devtools_remote_10\n@webview_devtools_remote_20\n',
            'shell dumpsys window': `  mCurrentFocus=Window{1 u0 ${DEBUG_APP}/.Main}`,
            'shell ps -A -o PID,NAME': `PID NAME\n10 ${DEBUG_APP}\n20 ${RELEASE_APP}\n`,
        });

        assert.equal(forwardWebView(9223, adb.run), 'webview_devtools_remote_10');
        assert.ok(adb.calls.includes('forward tcp:9223 localabstract:webview_devtools_remote_10'));
    });

    it('no WebView: null and no forward', () => {
        const adb = fakeAdb({});

        assert.equal(forwardWebView(9223, adb.run), null);
        assert.ok(!adb.calls.some((call) => call.startsWith('forward')));
    });

    it('diagnose names a locked screen before looking for sockets', () => {
        const adb = fakeAdb({
            devices: 'List of devices attached\nabc\tdevice\n',
            'shell dumpsys window': 'isKeyguardShowing=true',
        });

        assert.match(diagnose(9223, adb.run), /locked/);
        assert.ok(!adb.calls.includes('shell cat /proc/net/unix'));
    });

    it('diagnose explains a missing debuggable WebView', () => {
        const adb = fakeAdb({ devices: 'List of devices attached\nabc\tdevice\n' });

        assert.match(diagnose(9223, adb.run), /setWebContentsDebuggingEnabled/);
    });

    it('reversePort and removeReversePort manage adb reverse tunnels', () => {
        const adb = fakeAdb({});

        reversePort(24678, 24678, adb.run);
        removeReversePort(24678, adb.run);

        assert.deepEqual(adb.calls, ['reverse tcp:24678 tcp:24678', 'reverse --remove tcp:24678']);
    });
});

describe('port forwards belong to a phone and to the process that made them', () => {
    const SOCKET = 'localabstract:webview_devtools_remote_10';

    /** An adb server with several phones: one table of forwards, keyed by local port, as in adb. */
    const adbServer = (forwards: Record<string, { serial: string; remote: string }> = {}) => {
        const table = new Map(Object.entries(forwards));
        const run = (args: string[]): string => {
            const [serial, rest] = args[0] === '-s' ? [args[1] ?? '', args.slice(2)] : ['A', args];
            const key = rest.join(' ');

            if (key === 'devices') return 'List of devices attached\nA\tdevice\nB\tdevice\n';
            if (key === 'shell cat /proc/net/unix') return '@webview_devtools_remote_10\n';
            if (key === 'forward --list') {
                return [...table].map(([l, f]) => `${f.serial} ${l} ${f.remote}\n`).join('');
            }
            if (rest[0] === 'forward' && rest[1] === '--remove') table.delete(rest[2] ?? '');
            if (rest[0] === 'forward' && rest.length === 3 && rest[1] !== '--remove') {
                table.set(rest[1] ?? '', { serial, remote: rest[2] ?? '' });
            }

            return '';
        };

        return { table, run };
    };
    const forwardTo = (adb: ReturnType<typeof adbServer>, serial: string, port: number) =>
        forwardWebView(port, createAdbRunner(serial, adb.run), { serial });

    it('parses adb forward --list, blank lines and \\r\\n included', () => {
        assert.deepEqual(parseForwards(`A tcp:9223 ${SOCKET}\r\n\r\n`), [
            { serial: 'A', local: 'tcp:9223', remote: SOCKET },
        ]);
    });

    it("another phone's port is refused and left alone", () => {
        const adb = adbServer({ 'tcp:9223': { serial: 'A', remote: SOCKET } });

        assert.throws(() => forwardTo(adb, 'B', 9223), PortTakenError);
        assert.equal(adb.table.get('tcp:9223')?.serial, 'A');
        releaseForwards();
        assert.equal(adb.table.get('tcp:9223')?.serial, 'A');
    });

    it('a phone without a WebView is told so as well: the pages behind the port are of the other one', () => {
        const adb = adbServer({ 'tcp:9223': { serial: 'A', remote: SOCKET } });
        const run = (args: string[]) =>
            args.join(' ').endsWith('cat /proc/net/unix') ? '' : adb.run(args);

        assert.throws(() => forwardTo({ ...adb, run }, 'B', 9223), PortTakenError);
        assert.equal(forwardTo({ ...adb, run }, 'A', 9223), null, 'its own port');
        assert.equal(forwardTo({ ...adb, run }, 'B', 9224), null, 'a free port');
    });

    it("waitForPage stops instead of returning the other phone's page", async () => {
        const adb = adbServer({ 'tcp:9223': { serial: 'A', remote: SOCKET } });

        await assert.rejects(
            waitForPage(9223, undefined, {
                run: adb.run,
                serial: 'B',
                listPages: async () => [
                    {
                        id: 'a',
                        type: 'page',
                        url: 'https://a.test/',
                        title: '',
                        webSocketDebuggerUrl: '',
                    },
                ],
            }),
            /another phone \(A\).*--port 9224/,
        );
    });

    it('two phones on their own ports: release removes both, once', () => {
        const adb = adbServer({ 'tcp:5000': { serial: 'A', remote: 'tcp:5000' } });

        forwardTo(adb, 'A', 9223);
        forwardTo(adb, 'B', 9224);
        assert.equal(adb.table.get('tcp:9224')?.serial, 'B');
        releaseForwards();
        assert.deepEqual([...adb.table.keys()], ['tcp:5000']);
        releaseForwards();
    });

    it('a forward another process made on the same phone is used, not removed', () => {
        const adb = adbServer({ 'tcp:9223': { serial: 'A', remote: SOCKET } });

        assert.equal(forwardTo(adb, 'A', 9223), 'webview_devtools_remote_10');
        releaseForwards();
        assert.ok(adb.table.has('tcp:9223'));
    });

    it('a forward changed by another process since is not removed', () => {
        const adb = adbServer();

        forwardTo(adb, 'A', 9223);
        adb.table.set('tcp:9223', { serial: 'B', remote: SOCKET });
        releaseForwards();
        assert.equal(adb.table.get('tcp:9223')?.serial, 'B');
    });

    it('after an app restart the old socket is replaced and still released', () => {
        const adb = adbServer({
            'tcp:9223': { serial: 'A', remote: 'localabstract:webview_devtools_remote_9' },
        });

        forwardTo(adb, 'A', 9223);
        assert.equal(adb.table.get('tcp:9223')?.remote, SOCKET);
        releaseForwards();
        assert.equal(adb.table.size, 0);
    });
});

describe('ps on old Android (toolbox, Android 5–7)', () => {
    it('parses the toolbox column layout by its header', () => {
        const toolbox = [
            'USER      PID   PPID  VSIZE  RSS   WCHAN              PC  NAME',
            'u0_a85    13510 512   1735432 98764 SyS_epoll_ 0000000000 S com.example.app.debug',
            'root      1     0     9464   1088  SyS_epoll_ 0000000000 S /init',
        ].join('\n');
        const map = parsePackagesByPid(toolbox);

        assert.equal(map.get(13510), 'com.example.app.debug');
        assert.equal(map.get(1), '/init');
    });

    it('falls back to plain ps when ps -A -o fails or prints nothing usable', () => {
        const calls: string[] = [];
        const run = (args: string[]) => {
            calls.push(args.join(' '));
            if (args.includes('-A')) throw new Error('bad option: -A');

            return 'USER PID PPID VSIZE RSS WCHAN PC NAME\nu0_a85 13510 512 1 1 0 0 S com.example.app.debug\n';
        };

        assert.equal(runSteps(readPackagesByPid(), run).get(13510), 'com.example.app.debug');
        assert.deepEqual(calls, ['shell ps -A -o PID,NAME', 'shell ps']);
        assert.equal(runSteps(readPackagesByPid(), () => '').size, 0);
    });
});
