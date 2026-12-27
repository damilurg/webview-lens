// Every regular expression in src/, tested as it is written there: the literals are read from the
// source with the TypeScript compiler (not copied here), so a changed regex runs against these cases
// and a new one fails until it has cases. Each has positive, negative and edge cases.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import ts from 'typescript';

import { parseListDevicesPlist } from '../src/node/drivers/ios/usbmux.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'src');

/** `match`: whether it matches. `groups`: capture groups of the first match. `count`: matches of a /g regex. */
interface Case {
    input: string;
    match: boolean;
    groups?: readonly (string | undefined)[];
    count?: number;
}

interface Entry {
    /** What the regex is for, in the code that uses it. */
    purpose: string;
    positive: readonly Case[];
    negative: readonly Case[];
    /** Boundaries: empty input, case, Unicode, near misses, what it deliberately accepts. */
    edge: readonly Case[];
}

const yes = (input: string, extra: Omit<Case, 'input' | 'match'> = {}): Case => ({
    input,
    match: true,
    ...extra,
});
const no = (input: string): Case => ({ input, match: false });

// Keys: `<file under src/> <regex literal exactly as in the source>`.
const REGISTRY: Readonly<Record<string, Entry>> = {
    [String.raw`cli/audit-report.ts /[^\p{L}\p{N}]+/gu`]: {
        purpose: 'what cannot stand in the name of a report: all but letters and digits',
        positive: [yes('a/b', { count: 1 }), yes('../x y', { count: 2 })],
        negative: [no('cart2'), no('заказы')],
        edge: [no(''), yes('🙂', { count: 1 }), yes('a--b', { count: 1 }), yes('\u0000')],
    },
    [String.raw`bridge/contract.ts /^[A-Za-z_$][\w$]*$/`]: {
        purpose: 'a name in a contract of a bridge: what can stand after the dot in JavaScript',
        positive: [yes('scanCode'), yes('_private'), yes('$'), yes('on2')],
        negative: [no('2on'), no('a.b'), no('a-b'), no('a b'), no('alert(1)')],
        edge: [no(''), no('код'), no('a\n'), yes('__proto__')],
    },
    [String.raw`bridge/contract.ts /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/`]: {
        purpose: 'the version of a contract: three numbers',
        positive: [
            yes('1.2.0', { groups: ['1', '2', '0'] }),
            yes('10.0.123456', { groups: ['10', '0', '123456'] }),
        ],
        negative: [no('1.2'), no('v1.2.0'), no('1.2.0-beta'), no('01.2.0'), no('1.2.x')],
        edge: [no(''), no('1.2.0\n'), no('1.2.1234567'), yes('0.0.0')],
    },
    [String.raw`bridge/contract.ts /^webview-lens\/bridge-\d+$/`]: {
        purpose: 'a contract in another form than the one that is known here',
        positive: [yes('webview-lens/bridge-1'), yes('webview-lens/bridge-20')],
        negative: [no('webview-lens/bridge'), no('bridge-1'), no('webview-lens/bridge-1.1')],
        edge: [
            no(''),
            no('webview-lens/bridge-1 '),
            no('webview-lens/bridge-'),
            no('my webview-lens/bridge-1'),
        ],
    },
    [String.raw`cli/rum-reports.ts /\p{C}/gu`]: {
        purpose:
            'what steers a terminal in a name that anyone can post: control and invisible characters',
        positive: [yes('a\u001b[31m', { count: 1 }), yes('a\n\u009b', { count: 2 })],
        negative: [no('ios-wkwebview'), no('/event/:id'), no('корзина 🙂')],
        edge: [no(''), no(' '), yes('\u202e', { count: 1 }), yes('\u0000')],
    },
    [String.raw`node/credentials.ts /(?:^|\.)localhost$/`]: {
        purpose: 'a name that never leaves this computer (RFC 6761)',
        positive: [yes('localhost'), yes('app.localhost')],
        negative: [no('localhost.example.test'), no('notlocalhost'), no('192.168.1.10')],
        edge: [no(''), yes('.localhost'), no('localhost.')],
    },
    [String.raw`node/credentials.ts /auth/i`]: {
        purpose: 'a header about who the person is, by its name',
        positive: [yes('X-Auth'), yes('x-goog-authenticated-user')],
        negative: [no('accept'), no('x-app-version')],
        // Rather one too many: what is held back is only for a server on another computer.
        edge: [no(''), yes('x-author')],
    },
    [String.raw`node/credentials.ts /\b(?:bearer|basic)\s+\S|\beyJ[\w-]+\.[\w-]+\.[\w-]/i`]: {
        purpose: 'a token in a header whose name does not tell',
        positive: [yes('Bearer abc'), yes('basic dTpw'), yes('eyJhbGciOi.eyJzdWIi.c2ln')],
        negative: [no('vite-hmr'), no('basics'), no('eyJ a.example.test'), no('text/html;q=0.9')],
        edge: [no(''), no('bearer'), no('eyJhbGciOi.eyJzdWIi'), yes('bearer, eyJh.eyJz.c2ln')],
    },
    [String.raw`node/adb.ts /\r?\n/`]: {
        purpose: 'splits adb output into lines (LF or CRLF)',
        positive: [yes('a\nb'), yes('a\r\nb')],
        negative: [no('a b'), no('')],
        edge: [no('a\rb'), yes('\n')],
    },
    [String.raw`node/adb.ts /\s+/`]: {
        purpose: 'splits a line of adb output into columns',
        positive: [yes('serial device'), yes('a\t  b')],
        negative: [no('serial'), no('')],
        edge: [yes(' '), yes('a\u00a0b')],
    },
    [String.raw`node/adb.ts /mFocusedApp=ActivityRecord\{[^}]*?\s([\w.]+)\/[^}\s]+/`]: {
        purpose: 'package of the focused app in dumpsys window',
        positive: [
            yes(
                '  mFocusedApp=ActivityRecord{4e1e9bf u0 dev.webviewlens.playground.kotlin/.WebActivity t533}',
                {
                    groups: ['dev.webviewlens.playground.kotlin'],
                },
            ),
            yes(
                'mFocusedApp=ActivityRecord{a u0 com.android.chrome/com.google.android.apps.chrome.Main}',
                {
                    groups: ['com.android.chrome'],
                },
            ),
        ],
        negative: [
            no('mFocusedApp=null'),
            no('mResumedActivity: ActivityRecord{4e1e9bf u0 com.x/.Main t1}'),
        ],
        edge: [
            yes('mFocusedApp=ActivityRecord{x u0 com.a_b.c/.Main}', { groups: ['com.a_b.c'] }),
            no('mFocusedApp=ActivityRecord{}'),
            no('mFocusedApp=ActivityRecord{a u0 /.Act}'),
            no('mFocusedApp=ActivityRecord{a} u0 com.p/.A'),
        ],
    },
    [String.raw`node/adb.ts /mCurrentFocus=Window\{[^}]*?\s([\w.]+)\/[^}\s]+\}/`]: {
        purpose: 'package of the focused window (fallback when mFocusedApp is missing)',
        positive: [
            yes('mCurrentFocus=Window{a1b2 u0 com.miui.home/com.miui.home.launcher.Launcher}', {
                groups: ['com.miui.home'],
            }),
        ],
        negative: [no('mCurrentFocus=Window{a1b2 u0 StatusBar}'), no('mCurrentFocus=null')],
        edge: [
            no('mCurrentFocus=Window{a u0 com.x/.A'),
            no(''),
            no('mCurrentFocus=Window{a u0 /.Act}'),
            no('mCurrentFocus=Window{a} b com.p/.A}'),
        ],
    },
    [String.raw`node/adb.ts /^\d+$/`]: {
        purpose: 'a PID column of ps output',
        positive: [yes('1234'), yes('0')],
        negative: [no('12a'), no(''), no(' 12')],
        edge: [no('١٢'), no('12\n')],
    },
    [String.raw`node/adb.ts /webview_devtools_remote_\d+/g`]: {
        purpose: 'WebView DevTools sockets in /proc/net/unix',
        positive: [
            yes('0000: 00000002 0 10000 0001 01 123 @webview_devtools_remote_9188', { count: 1 }),
            yes('@webview_devtools_remote_1\n@webview_devtools_remote_22', { count: 2 }),
        ],
        negative: [no('@chrome_devtools_remote'), no('@webview_devtools_remote_')],
        edge: [yes('@webview_devtools_remote_12_extra', { count: 1 }), no('')],
    },
    [String.raw`node/adb.ts /isKeyguardShowing=true|mDreamingLockscreen=true/`]: {
        purpose: 'the phone screen is locked',
        positive: [yes('    isKeyguardShowing=true'), yes('mDreamingLockscreen=true')],
        negative: [no('isKeyguardShowing=false'), no('mDreamingLockscreen=false')],
        edge: [no('mShowingLockscreen=true'), no('')],
    },
    [String.raw`node/adb.ts /^emulator-\d+$/`]: {
        purpose: 'the serial of an emulator',
        positive: [yes('emulator-5554'), yes('emulator-1')],
        negative: [no('R5CR30ABCDE'), no('192.168.1.86:5555')],
        edge: [no('emulator-'), no('emulator-5554 '), no('my-emulator-5554')],
    },
    [String.raw`node/adb.ts /:\d+$|\._adb(?:-tls-connect)?\._tcp\.?$/`]: {
        purpose: 'the serial of a phone over the network: an address or an mDNS name',
        positive: [
            yes('192.168.1.86:41235'),
            yes('adb-R5CR30ABCDE-x7Kq2z._adb-tls-connect._tcp'),
            yes('adb-R5CR30ABCDE-x7Kq2z (2)._adb-tls-connect._tcp.'),
        ],
        negative: [no('R5CR30ABCDE'), no('emulator-5554'), no('')],
        edge: [
            yes('adb-R5CR30ABCDE._adb._tcp'),
            no('adb-X._adb-tls-pairing._tcp'),
            no('adb-X._adb._tcp.local'),
            no('host:'),
        ],
    },
    [String.raw`node/adb.ts /^(.+?)\s+(no permissions|device|offline|unauthorized|authorizing|connecting|bootloader|recovery|rescue|sideload|host|detached|unknown)(?=\s|$)(.*)$/`]:
        {
            purpose: 'serial, state and details in a line of `adb devices -l`',
            positive: [
                yes('127.0.0.1:37098        offline transport_id:1', {
                    groups: ['127.0.0.1:37098', 'offline', ' transport_id:1'],
                }),
                yes('adb-X-y (2)._adb-tls-connect._tcp device model:Pixel_7', {
                    groups: ['adb-X-y (2)._adb-tls-connect._tcp', 'device', ' model:Pixel_7'],
                }),
                yes('abc no permissions (missing udev rules?) usb:1-1', {
                    groups: ['abc', 'no permissions', ' (missing udev rules?) usb:1-1'],
                }),
            ],
            negative: [no('List of attached'), no(''), no('* daemon started successfully *')],
            edge: [
                yes('abc device', { groups: ['abc', 'device', ''] }),
                yes('(no serial number) device usb:1-1', {
                    groups: ['(no serial number)', 'device', ' usb:1-1'],
                }),
                no('abc devices'),
                no(' device'),
                no('a\nb device'),
                no('abc device\nx'),
                no('device'),
            ],
        },
    [String.raw`node/adb.ts /\smodel:(\S+)/`]: {
        purpose: 'the phone model in the details of `adb devices -l`',
        positive: [
            yes(' usb:1-1 model:Redmi_Note_8_Pro device:x', { groups: ['Redmi_Note_8_Pro'] }),
        ],
        negative: [no(' usb:1-1 transport_id:1'), no('')],
        edge: [no(' model: device:x'), no('model:X'), no(' submodel:X')],
    },
    [String.raw`node/adb-pair.ts /\r?\n/`]: {
        purpose: 'splits the output of `adb mdns services` into lines (LF or CRLF)',
        positive: [yes('a\nb'), yes('a\r\nb')],
        negative: [no('a\tb'), no('')],
        edge: [no('a\rb')],
    },
    [String.raw`node/adb-pair.ts /^(?:\[[\w.:%-]+\]|\w[\w.-]*):(\d{1,5})$/`]: {
        purpose: 'host:port as the phone shows it, never an option for adb',
        positive: [
            yes('192.168.1.86:37099', { groups: ['37099'] }),
            yes('[fe80::1%en0]:37099', { groups: ['37099'] }),
            yes('pixel-7.local:1', { groups: ['1'] }),
        ],
        negative: [no('192.168.1.86'), no('482915'), no('-L:1'), no('')],
        edge: [
            no('a b:1'),
            no('fe80::1:37099'),
            no('[]:1'),
            no('[a b]:1'),
            no('1.2.3.4:123456'),
            no('1.2.3.4:1\n'),
        ],
    },
    [String.raw`node/adb-pair.ts /^_adb-tls-(pairing|connect)\._tcp\.?$/`]: {
        purpose: 'the mDNS services of Wi-Fi debugging',
        positive: [
            yes('_adb-tls-pairing._tcp', { groups: ['pairing'] }),
            yes('_adb-tls-connect._tcp.', { groups: ['connect'] }),
        ],
        negative: [no('_adb._tcp'), no('_http._tcp'), no('')],
        edge: [no('x_adb-tls-pairing._tcp'), no('_adb-tls-pairing._tcp.local')],
    },
    [String.raw`node/adb-pair.ts /\s/g`]: {
        purpose: 'spaces in a typed pairing code',
        positive: [yes('482 915', { count: 1 }), yes(' 482915\r\n', { count: 3 })],
        negative: [no('482915'), no('')],
        edge: [yes('482\u00a0915', { count: 1 })],
    },
    [String.raw`node/adb-pair.ts /^\d{6}$/`]: {
        purpose: 'a pairing code',
        positive: [yes('482915'), yes('000000')],
        negative: [no('48291'), no('4829155'), no('48291a')],
        edge: [no(''), no('482915\n'), no('٤٨٢٩١٥')],
    },
    [String.raw`node/adb-pair.ts /Successfully paired to \S+(?: \[guid=([^\]]+)\])?/`]: {
        purpose: 'adb paired, and the name of the phone',
        positive: [
            yes('Enter pairing code: Successfully paired to 10.0.0.7:4000 [guid=adb-X-y]', {
                groups: ['adb-X-y'],
            }),
            yes('Successfully paired to 10.0.0.7:4000', { groups: [undefined] }),
        ],
        negative: [
            no('Failed: Wrong password or connection was dropped.'),
            no('Failed: Unable to start pairing client.'),
        ],
        edge: [
            no('Failed: Successfully paired but server returned unknown response=1'),
            yes('Successfully paired to 10.0.0.7:4000 [guid=]', { groups: [undefined] }),
            yes('Successfully paired to 10.0.0.7:4000 [guid=a] [b]', { groups: ['a'] }),
            no('Successfully paired to '),
            no(''),
        ],
    },
    [String.raw`node/adb-pair.ts /^(?:already )?connected to/m`]: {
        purpose: 'adb connect succeeded (it ends with code 0 either way)',
        positive: [yes('connected to 10.0.0.7:4000'), yes('already connected to 10.0.0.7:4000')],
        negative: [
            no("failed to connect to '10.0.0.7:4000': Connection refused"),
            no("failed to resolve host: 'x'"),
        ],
        edge: [yes('* daemon started\nconnected to x:1'), no('not connected to x'), no('')],
    },
    [String.raw`node/devtools-frontend.ts /<meta[^>]+http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi`]:
        {
            purpose: 'CSP meta tags stripped from the served DevTools frontend',
            positive: [
                yes(`<meta http-equiv="Content-Security-Policy" content="default-src 'self'">`, {
                    count: 1,
                }),
                yes('<META HTTP-EQUIV=content-security-policy CONTENT=x>', { count: 1 }),
            ],
            negative: [
                no('<meta name="viewport" content="width=device-width">'),
                no('<meta charset="utf-8">'),
            ],
            edge: [
                yes(`<meta http-equiv='Content-Security-Policy-Report-Only' content=x>`, {
                    count: 1,
                }),
                no(''),
                no('<metahttp-equiv=Content-Security-Policy>'),
                no('<meta charset=utf-8><p http-equiv=Content-Security-Policy>'),
            ],
        },
    [String.raw`node/devtools-link.ts /serve_rev\/@([0-9a-f]+)\//`]: {
        purpose: 'DevTools revision in the page frontend URL',
        positive: [
            yes(
                'https://chrome-devtools-frontend.appspot.com/serve_rev/@0985600c06a6/inspector.html',
                {
                    groups: ['0985600c06a6'],
                },
            ),
        ],
        negative: [
            no('/devtools/inspector.html?ws=localhost:9223/devtools/page/1'),
            no('serve_rev/0985600c/'),
        ],
        edge: [no('serve_rev/@ABCDEF/'), no('serve_rev/@abc'), no('serve_rev/@/')],
    },
    [String.raw`node/devtools-link.ts /@([0-9a-f]+)/`]: {
        purpose: 'DevTools revision in WebKit-Version',
        positive: [
            yes('537.36 (@0985600c06a688b9c669e74afde7dacd5aaed047)', {
                groups: ['0985600c06a688b9c669e74afde7dacd5aaed047'],
            }),
        ],
        negative: [no('537.36'), no('')],
        edge: [yes('@a', { groups: ['a'] }), no('@G12')],
    },
    [String.raw`node/drivers/ios/certs.ts /[^a-z\d.-]/g`]: {
        purpose:
            'what does not go into the name of a folder: all but letters, digits, dots, dashes',
        positive: [yes('2001:db8::1', { count: 3 }), yes('a/../b', { count: 2 })],
        negative: [no('stand.example.test'), no('xn--80ak6aa92e.test')],
        edge: [no(''), no('..'), yes('a_b', { count: 1 }), yes('A', { count: 1 })],
    },
    [String.raw`node/drivers/ios/certs.ts /.{1,64}/g`]: {
        purpose: 'wraps base64 into 64-character PEM lines',
        positive: [yes('a'.repeat(64), { count: 1 }), yes('a'.repeat(130), { count: 3 })],
        negative: [no('')],
        edge: [yes('a'.repeat(65), { count: 2 }), yes('a\nb', { count: 2 })],
    },
    [String.raw`node/drivers/ios/certs.ts /-----[^-]+-----|\s+/g`]: {
        // Two armour lines and three newlines; four dashes are not armour, only the spaces go.
        purpose: 'PEM armour and whitespace removed before base64 decoding',
        positive: [
            yes('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n', { count: 5 }),
            yes('MII B', { count: 1 }),
        ],
        negative: [no('MIIBCgKCAQEA'), no('')],
        edge: [
            yes('---- BEGIN ----', { count: 2 }),
            yes('-----BEGIN-----', { count: 1 }),
            no('----------'),
            yes('-----A-----X-----B-----', { count: 2 }),
        ],
    },
    [String.raw`node/drivers/ios/certs.ts /CN=([^\n]+)/`]: {
        purpose: 'common name of the CA subject (X509Certificate.subject is one field per line)',
        positive: [
            yes('O=webview-lens\nCN=webview-lens Local CA', { groups: ['webview-lens Local CA'] }),
        ],
        negative: [no('O=webview-lens'), no('')],
        edge: [
            yes('CN=a\nO=b', { groups: ['a'] }),
            no('CN='),
            yes('CN=a\rb', { groups: ['a\rb'] }),
        ],
    },
    [String.raw`node/drivers/ios/wip-cdp-bridge.ts /^\d+$/`]: {
        purpose: "Chrome DevTools' uniqueContextId that is a WebKit context id (a number)",
        positive: [yes('4'), yes('12')],
        negative: [no('4.1'), no('-1'), no('abc-4')],
        edge: [no(''), no('4\n'), no('٤')],
    },
    [String.raw`node/drivers/ios/devtools-bridge.ts /;+$/`]: {
        purpose: 'trailing semicolons of a Console command, dropped before wrapping it',
        positive: [yes('a;'), yes('a;;;')],
        negative: [no('a'), no('a; b')],
        edge: [no(''), no('a; '), yes(';')],
    },
    [String.raw`node/drivers/ios/devtools-bridge.ts /\bawait\b/`]: {
        purpose: 'a Console command that awaits at the top level',
        positive: [yes("await fetch('/')"), yes('const r = await f(); r')],
        negative: [no('fetch("/").then(f)'), no('awaited + 1')],
        edge: [no('_await()'), yes("'await' in a string"), no('AWAIT x')],
    },
    [String.raw`node/drivers/ios/devtools-bridge.ts /^(?:\s+|\/\/.*|\/\*[\s\S]*?\*\/)+/`]: {
        purpose: "comments and whitespace before the last statement's code",
        positive: [
            yes('  x', { groups: [] }),
            yes('/* a;b */ x', { groups: [] }),
            yes('// c\nx', { groups: [] }),
        ],
        negative: [no('x'), no('a // b')],
        edge: [no(''), yes('/* multi\nline */x', { groups: [] }), no('/ x')],
    },
    [String.raw`node/drivers/ios/devtools-bridge.ts /^(const|let|var|function|class|if|for|while|do|try|switch|throw|return)\b/`]:
        {
            purpose: 'a statement that has no value to return',
            positive: [
                yes('const x = 1', { groups: ['const'] }),
                yes('for (;;) {}', { groups: ['for'] }),
                yes('return 1', { groups: ['return'] }),
            ],
            negative: [no('x = 1'), no('await f()'), no('f(const)')],
            edge: [no('constant'), no('done'), yes('if(x){}', { groups: ['if'] })],
        },
    [String.raw`node/drivers/ios/devtools-bridge.ts /^[0-9a-f]{40}$/`]: {
        purpose: 'a Chromium DevTools frontend revision (40 hex characters)',
        positive: [yes('0985600c06a688b9c669e74afde7dacd5aaed047')],
        negative: [no('0985600c'), no('')],
        edge: [
            no('0985600C06A688B9C669E74AFDE7DACD5AAED047'),
            no('0985600c06a688b9c669e74afde7dacd5aaed0471'),
        ],
    },
    [String.raw`node/drivers/ios/devtools-bridge.ts /^\/devtools\/page\/([^?]+)/`]: {
        purpose: 'page id in a DevTools WebSocket upgrade URL',
        positive: [
            yes('/devtools/page/ios-2', { groups: ['ios-2'] }),
            yes('/devtools/page/abc?x=1', { groups: ['abc'] }),
        ],
        negative: [no('/devtools/browser/abc'), no('/json/list')],
        edge: [no('/devtools/page/'), no('x/devtools/page/abc')],
    },
    [String.raw`node/drivers/ios/index.ts /was not found|not supported/i`]: {
        purpose: 'a WebKit domain that this iOS version lacks (ignored, not an error)',
        positive: [yes("'Network' domain was not found"), yes('Method Not Supported')],
        negative: [no('Connection closed'), no('')],
        edge: [no('was found'), yes('NOT SUPPORTED')],
    },
    [String.raw`node/drivers/ios/index.ts /:(\d+)$/`]: {
        purpose: 'port at the end of an ios_webkit_debug_proxy device URL',
        positive: [
            yes('localhost:9222', { groups: ['9222'] }),
            yes('[::1]:9223', { groups: ['9223'] }),
        ],
        negative: [no('localhost'), no('localhost:9222/')],
        edge: [no(':'), no('localhost:92a2')],
    },
    [String.raw`node/drivers/ios/provider.ts /:(\d+)(?:\/|$)/`]: {
        purpose: 'port in a device or page address of ios_webkit_debug_proxy: which iPhone it is',
        positive: [
            yes('localhost:9222', { groups: ['9222'] }),
            yes('ws://localhost:9223/devtools/page/1', { groups: ['9223'] }),
        ],
        negative: [no('localhost'), no('ws://localhost/devtools/page/1')],
        edge: [no(''), no('localhost:92a2'), yes('ws://[::1]:9222/', { groups: ['9222'] })],
    },
    [String.raw`node/drivers/ios/mitm-proxy.ts /^\[([^\]]+)\](?::(\d+))?$/`]: {
        purpose: 'IPv6 CONNECT authority, with an optional port',
        positive: [
            yes('[::1]:443', { groups: ['::1', '443'] }),
            yes('[fe80::1]', { groups: ['fe80::1', undefined] }),
        ],
        negative: [no('::1:443'), no('[::1]:')],
        edge: [no('[]:443'), no('[::1]:443x'), no('[a]b]:1'), no('x[::1]:443')],
    },
    [String.raw`node/drivers/ios/mitm-proxy.ts /[^\w.:-]/g`]: {
        purpose: 'what a client put in a host name and must not reach the terminal as it is',
        positive: [yes('a\u001b[31m', { count: 2 }), yes('a b', { count: 1 })],
        negative: [no('api.example.test'), no('fe80::1'), no('my-mac_2.local')],
        edge: [no(''), yes('\u009b'), yes('хост', { count: 4 }), yes('[::1]', { count: 2 })],
    },
    [String.raw`node/drivers/ios/mitm-proxy.ts /unknown[_\s]ca|certificate[_\s]unknown|bad[_\s]certificate|alert.*certificate/i`]:
        {
            purpose: 'TLS errors that mean iOS does not trust the proxy CA',
            positive: [
                yes('SSL routines:ssl3_read_bytes:tlsv1 alert unknown ca'),
                yes('ssl/tls alert certificate unknown:SSL alert number 46'),
                yes('alert bad certificate'),
            ],
            negative: [no('read ECONNRESET'), no('wrong version number')],
            edge: [yes('UNKNOWN_CA'), no('unknowncertificate'), no('unknown-ca')],
        },
    [String.raw`node/drivers/ios/mitm-proxy.ts /alert ([a-z ]+?)(?::|$)/i`]: {
        purpose: 'name of the TLS alert, for the message',
        positive: [
            yes('ssl/tls alert certificate unknown:SSL alert number 46', {
                groups: ['certificate unknown'],
            }),
            yes('tlsv1 alert unknown ca', { groups: ['unknown ca'] }),
        ],
        negative: [no('handshake failure'), no('')],
        edge: [
            yes('ALERT Bad Certificate', { groups: ['Bad Certificate'] }),
            no('alert 46'),
            no('alert :x'),
        ],
    },
    [String.raw`node/drivers/ios/mitm-proxy.ts /ECONNRESET|socket hang up/i`]: {
        purpose: 'iOS dropped the handshake without an alert',
        positive: [yes('read ECONNRESET'), yes('socket hang up')],
        negative: [no('ETIMEDOUT'), no('')],
        edge: [yes('econnreset'), no('socket hung up')],
    },
    [String.raw`node/drivers/ios/mitm-proxy.ts /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i`]: {
        purpose: 'fetch to the stand failed on its certificate (hint: NODE_EXTRA_CA_CERTS)',
        positive: [
            yes('UNABLE_TO_VERIFY_LEAF_SIGNATURE'),
            yes('SELF_SIGNED_CERT_IN_CHAIN'),
            yes('ERR_TLS_CERT_ALTNAME_INVALID'),
        ],
        negative: [no('ECONNREFUSED'), no('fetch failed')],
        edge: [yes('self_signed'), no('')],
    },
    [String.raw`node/drivers/ios/mitm-proxy.ts /^http:\/\//i`]: {
        purpose: 'absolute-form plain HTTP request through the proxy',
        positive: [yes('http://webview-lens.check/'), yes('HTTP://stand.test/path')],
        negative: [no('/'), no('https://stand.test/')],
        edge: [no(''), no(' http://x/')],
    },
    [String.raw`node/drivers/ios/usbmux.ts /<key>DeviceList<\/key>\s*<array>([\s\S]*?)<\/array>/`]:
        {
            purpose: 'the device list in a usbmuxd ListDevices plist',
            positive: [
                yes('<dict><key>DeviceList</key>\n\t<array><dict>x</dict></array></dict>', {
                    groups: ['<dict>x</dict>'],
                }),
                yes('<key>DeviceList</key><array></array>', { groups: [''] }),
            ],
            negative: [no('<key>MessageType</key><string>Result</string>'), no('')],
            edge: [
                yes('<key>DeviceList</key><array>a</array><array>b</array>', { groups: ['a'] }),
                no('<key>DeviceList</key><dict></dict>'),
                yes('<key>DeviceList</key><array>a\nb</array>', { groups: ['a\nb'] }),
            ],
        },
    [String.raw`node/drivers/ios/usbmux.ts /<key>Properties<\/key>\s*<dict>([\s\S]*?)<\/dict>/g`]: {
        purpose: 'each device entry in a ListDevices plist',
        positive: [
            yes('<key>Properties</key><dict>a</dict>', { count: 1 }),
            yes('<key>Properties</key><dict>a</dict><key>Properties</key>\n<dict>b</dict>', {
                count: 2,
            }),
        ],
        negative: [no('<key>DeviceID</key><integer>1</integer>'), no('')],
        edge: [
            yes('<key>Properties</key><dict></dict>', { count: 1 }),
            no('<key>Properties</key><array></array>'),
            yes('<key>Properties</key><dict>a\nb</dict>', { count: 1 }),
        ],
    },
    [String.raw`node/drivers/ios/network.ts /^(utun|ipsec|ppp|tun|tap|wg)/`]: {
        purpose: 'a VPN or tunnel interface (the phone cannot reach its address)',
        positive: [
            yes('utun4', { groups: ['utun'] }),
            yes('wg0', { groups: ['wg'] }),
            yes('ppp0', { groups: ['ppp'] }),
        ],
        negative: [no('en0'), no('eth0'), no('Wi-Fi')],
        edge: [no('xutun0'), yes('tun', { groups: ['tun'] }), no('')],
    },
    [String.raw`node/drivers/ios/network.ts /^(docker|podman|cni|br-|virbr|veth|lxcbr|lxdbr|vboxnet|vmnet)/`]:
        {
            purpose: 'a bridge of containers or virtual machines (no phone is behind it)',
            positive: [
                yes('docker0', { groups: ['docker'] }),
                yes('br-3f0c9e1a77b2', { groups: ['br-'] }),
                yes('virbr0', { groups: ['virbr'] }),
                yes('vboxnet0', { groups: ['vboxnet'] }),
            ],
            negative: [no('wlp3s0'), no('eth0'), no('enp0s31f6'), no('en0')],
            edge: [no('br0'), no('bridge100'), no('xdocker0'), no('')],
        },
    [String.raw`node/drivers/ios/network.ts /^169\.254\./`]: {
        purpose: 'a link-local address (a cable or adapter with no network behind it)',
        positive: [yes('169.254.30.97'), yes('169.254.0.1')],
        negative: [no('192.168.86.130'), no('10.0.0.1')],
        edge: [no('169.2541.0.1'), no('1169.254.0.1'), no('169-254-0-1')],
    },
    [String.raw`node/override.ts /^text\/event-stream\b/i`]: {
        purpose: 'a Server-Sent Events response (CDP Fetch cannot stream it)',
        positive: [yes('text/event-stream'), yes('text/event-stream; charset=utf-8')],
        negative: [no('text/html'), no('application/json')],
        edge: [yes('Text/Event-Stream'), no('text/event-streamer'), no('foo text/event-stream')],
    },
    [String.raw`node/override.ts /:$/`]: {
        purpose: 'drops the colon of URL.protocol for X-Forwarded-Proto',
        positive: [yes('https:'), yes('http:')],
        negative: [no('https'), no('')],
        edge: [no('a:b'), yes(':')],
    },
    [String.raw`node/paths.ts /^[A-Za-z]:\/(?:[^?]*?\/)?Git(\/.*)$/`]: {
        purpose: 'Git Bash rewrote an argument like /faq into C:/Program Files/Git/faq',
        positive: [
            yes('C:/Program Files/Git/faq', { groups: ['/faq'] }),
            yes('D:/Git/catalog/item', { groups: ['/catalog/item'] }),
        ],
        negative: [no('/faq'), no('C:/Users/me/project/faq')],
        edge: [
            no('C:/Program Files/Git'),
            yes('c:/tools/Git/', { groups: ['/'] }),
            no('1:/Git/faq'),
            no('C:/Git/faq\nx'),
            no('xC:/Git/faq'),
        ],
    },
    [String.raw`rum/aggregator.ts /\\/g`]: {
        purpose: 'backslashes escaped in Prometheus label values',
        positive: [yes('a\\b', { count: 1 }), yes('\\\\', { count: 2 })],
        negative: [no('a/b'), no('')],
        edge: [no('\n')],
    },
    [String.raw`rum/aggregator.ts /"/g`]: {
        purpose: 'double quotes escaped in Prometheus label values',
        positive: [yes('say "hi"', { count: 2 })],
        negative: [no("it's"), no('')],
        edge: [no('\u201chi\u201d')],
    },
    [String.raw`rum/aggregator.ts /\n/g`]: {
        purpose: 'newlines escaped in Prometheus label values',
        positive: [yes('a\nb', { count: 1 }), yes('a\r\nb', { count: 1 })],
        negative: [no('a b'), no('')],
        edge: [no('a\rb'), no('\\n')],
    },
    [String.raw`rum/context.ts /;\s*wv\)|\bVersion\/\d+\.\d+\s+Chrome\//i`]: {
        purpose: 'an Android WebView User-Agent',
        positive: [
            yes(
                'Mozilla/5.0 (Linux; Android 11; Redmi Note 8 Pro Build/RP1A; wv) AppleWebKit/537.36 Chrome/157.0 Mobile',
            ),
            yes(
                'Mozilla/5.0 (Linux; Android 4.4.2) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/30.0 Mobile',
            ),
        ],
        negative: [
            no(
                'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/157.0 Mobile Safari/537.36',
            ),
            no(
                'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
            ),
        ],
        edge: [
            yes('(Linux;wv)'),
            no('(Linux; wvx)'),
            no('Version/.0 Chrome/30'),
            yes('(Linux; WV)'),
        ],
    },
    [String.raw`rum/context.ts /\b(iPhone|iPad|iPod)\b/i`]: {
        purpose: 'an iOS device in the User-Agent',
        positive: [
            yes('Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X)', { groups: ['iPhone'] }),
            yes('(iPad; CPU OS 18_0)', { groups: ['iPad'] }),
        ],
        negative: [no('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'), no('Android')],
        edge: [yes('IPHONE', { groups: ['IPHONE'] }), no('iPhoneX')],
    },
    [String.raw`rum/context.ts /\b(Safari|CriOS|FxiOS|EdgiOS|OPiOS)\//i`]: {
        purpose: 'an iOS browser rather than an app WKWebView (they add their own token)',
        positive: [
            yes('Version/26.6 Mobile/15E148 Safari/604.1', { groups: ['Safari'] }),
            yes('CriOS/131.0 Mobile/15E148', { groups: ['CriOS'] }),
        ],
        negative: [
            no('Mobile/15E148'),
            no('Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 PlaygroundFlutter/1.0'),
        ],
        edge: [no('Safari'), yes('safari/1', { groups: ['safari'] })],
    },
    [String.raw`rum/context.ts /[?#]/`]: {
        purpose: 'cuts query and hash off a reported path (they carry user data)',
        positive: [yes('/search?q=secret'), yes('/page#token')],
        negative: [no('/event/:id'), no('')],
        edge: [yes('?'), no('/a%3Fb')],
    },
    [String.raw`rum/context.ts /[^\w\-./[\]:]/g`]: {
        purpose: 'characters a reported path may not contain (replaced by _)',
        positive: [yes('/a b', { count: 1 }), yes('/ü<x>', { count: 3 })],
        negative: [no('/event/:id/[slug]'), no('/a-b.c_d')],
        edge: [no(''), yes('/a%20b', { count: 1 })],
    },
    [String.raw`rum/envelope.ts /^[\w.+-]{1,64}$/`]: {
        purpose: 'the version of an app as an envelope may have it',
        positive: [yes('1.4.0'), yes('2026.12.25+build-7_a')],
        negative: [no('a b'), no('app@1.0'), no('')],
        edge: [yes('r'.repeat(64)), no('r'.repeat(65)), no('1.0\n')],
    },
    [String.raw`rum/envelope.ts /^[0-9a-f]{32}$/`]: {
        purpose: 'an event id: 32 random hex digits',
        positive: [yes('0123456789abcdef0123456789abcdef')],
        negative: [no('user-7'), no('')],
        edge: [no('0123456789ABCDEF0123456789ABCDEF'), no('a'.repeat(31)), no('a'.repeat(33))],
    },
    [String.raw`rum/envelope.ts /[^\w.+-]/g`]: {
        purpose: 'characters a release may not contain (replaced by _)',
        positive: [yes('shop@2.0 beta', { count: 2 })],
        negative: [no('1.4.0+b-1_a')],
        edge: [no(''), yes('ü', { count: 1 })],
    },
    [String.raw`rum/envelope.ts /^(?::[\w-]{1,40}|\[{1,2}(?:\.{3})?[\w-]{1,40}\]{1,2})$/`]: {
        purpose: 'a part of a route template, not a value',
        positive: [yes(':id'), yes('[id]'), yes('[...slug]'), yes('[[...slug]]')],
        negative: [no('a:id'), no(':a b'), no('id'), no('[id'), no('')],
        edge: [no(':'), no('[]'), no('[id].json'), no(`:${'a'.repeat(41)}`)],
    },
    [String.raw`rum/envelope.ts /^[\w.~-]*$/`]: {
        purpose: 'a part of a path without encoded or foreign characters',
        positive: [yes('how-to-buy'), yes('v1.2~a_b')],
        negative: [no('%40'), no('a@b'), no('анна'), no('a;b=1')],
        edge: [yes(''), no('a b')],
    },
    [String.raw`rum/envelope.ts /\d/`]: {
        purpose: 'whether a part of a path has a digit',
        positive: [yes('v2')],
        negative: [no('cart'), no('')],
        edge: [no('٣')],
    },
    [String.raw`rum/envelope.ts /^\d+$|\d{5}/`]: {
        purpose: 'a number in a path: alone, or long enough for an id inside a word',
        positive: [yes('7'), yes('order-12345')],
        negative: [no('step-2'), no('a1234'), no('')],
        edge: [yes('12345a'), no('1234-5678a')],
    },
    [String.raw`rum/envelope.ts /[?#]/`]: {
        purpose: 'cuts query and hash off a path before its parts are looked at',
        positive: [yes('/a?b=1'), yes('/a#b')],
        negative: [no('/event/:id'), no('')],
        edge: [yes('?'), no('/a%3Fb')],
    },
    [String.raw`rum/envelope.ts /^(?:id|ip|iin|inn|ssn|dob|pin|otp|pan|sid|auth|name|login|user|customer|client|account|member)$|(?:user|customer|client|account|member|person|profile|visitor|device|session|advertising)(?:id|uid|uuid|name|login)$|(?:first|last|full|middle|sur)name|patronymic|mail|phone|msisdn|passport|birth|address|cardnum|token|secret|passw|pwd|cookie|authorization|credential|signature|csrf|xsrf|apikey|jwt/`]:
        {
            purpose:
                'a tag that names the user or a secret; compared in lower case without separators',
            positive: [
                yes('userid'),
                yes('email'),
                yes('phonenumber'),
                yes('customername'),
                yes('accesstoken'),
                yes('iin'),
            ],
            negative: [no('env'), no('appversion'), no('release'), no('usertype'), no('locale')],
            edge: [
                no('author'),
                no('authmethod'),
                no('grid'),
                no('pinned'),
                yes('username'),
                no(''),
            ],
        },
    [String.raw`rum/envelope.ts /[_.-]/g`]: {
        purpose: 'separators in the name of a tag',
        positive: [yes('user_id', { count: 1 }), yes('a.b-c_d', { count: 3 })],
        negative: [no('userId')],
        edge: [no('')],
    },
    [String.raw`rum/delivery.ts /^\d+$/`]: {
        purpose: 'seconds in `Retry-After`, not a date',
        positive: [yes('0'), yes('120')],
        negative: [no('Fri, 25 Dec 2026 10:00:00 GMT'), no('')],
        edge: [no('-5'), no('1.5'), no(' 5'), no('5s')],
    },
    [String.raw`rum/scrub.ts /\{\s*(?:\\*["'{[]|[\w$]+\s*:)|\[\s*(?:\\*["'{[]|(?:-?\d[\d.]*|true|false|null)\s*,)/g`]:
        {
            purpose:
                'the start of an object or a list in a text: JSON, JSON in a string, printed by a page',
            positive: [
                yes('got {"a":1}', { count: 1 }),
                yes(String.raw`{\"a\":1}`, { count: 1 }),
                yes('{name: Ann}', { count: 1 }),
                yes('["a"]', { count: 1 }),
                yes('[1, 2]', { count: 1 }),
            ],
            negative: [no('items[0]'), no('at Object.f [as g] (x)'), no('{}'), no('[id]')],
            edge: [
                no('{ : }'),
                no(''),
                yes('{\n  "a"', { count: 1 }),
                yes('[null,', { count: 1 }),
                no('{id, name}'),
            ],
        },
    [String.raw`rum/scrub.ts /"[\s\S]*"/`]: {
        purpose:
            'what a browser quotes of a text that is not JSON, from the first quote to the last',
        positive: [yes('at "a" b "c"')],
        negative: [no('no quotes'), no('one "')],
        edge: [yes('""'), yes('"a\nb"'), no('')],
    },
    [String.raw`rum/scrub.ts /(\.(?:[cm]?[jt]sx?|vue|svelte))\?[^\s"'<>()?]*?(:\d{1,7}:\d{1,7})(?=[)\s]|$)/gi`]:
        {
            purpose: 'the query between a script and its line and column',
            positive: [
                yes('(/a.js?v=1:12:5)', { groups: ['.js', ':12:5'], count: 1 }),
                yes('/App.tsx?t=17:1:2', { groups: ['.tsx', ':1:2'] }),
            ],
            negative: [no('/a.js:12:5'), no('/a.js?v=1'), no('/page?x=1:2:3')],
            edge: [
                yes('/A.JS?v=1:2:3'),
                no('/a.xjs?v=1:2:3'),
                no('/a.js?v=1:2'),
                no('.js?a:12345678:1'),
                no(''),
            ],
        },
    [String.raw`rum/scrub.ts /([\w/.~%\]-])[?#](?=[^\s.?#"'<>)])(?:[^\s"'<>)]|[')](?=[\w&%=]))*/g`]:
        {
            purpose: 'a query or fragment after a path',
            positive: [
                yes('/pay?card=1 x', { groups: ['y'], count: 1 }),
                yes('/in#code', { groups: ['n'] }),
                yes('/in?f=fn(1)&t=S', { count: 1 }),
            ],
            negative: [no('Is this ok? Yes'), no('error #418'), no('a?.b')],
            edge: [no('/in?'), no('(/in?)'), yes('%2Fin?a', { count: 1 }), no('')],
        },
    [String.raw`rum/scrub.ts /[?#][\w.~%[\]-]+=(?:[^\s"'<>)]|[')](?=[\w&%=]))*/g`]: {
        purpose: 'a query or fragment on its own, with a value',
        positive: [yes('go ?code=1', { count: 1 }), yes('#access_token=1&a=2', { count: 1 })],
        negative: [no('#418'), no('? a=1')],
        edge: [yes('?a='), no('?=1'), no('')],
    },
    [String.raw`rum/scrub.ts /%(?:25)*(?:3f|23)(?:[^\s"'<>)]|[')](?=[\w&%=]))*/gi`]: {
        purpose: 'a percent-encoded query inside another address',
        positive: [yes('%2Fin%3Fticket%3D1', { count: 1 }), yes('%253fa', { count: 1 })],
        negative: [no('%2Fin'), no('100% 3f')],
        edge: [yes('%3fa=1 b %3fc', { count: 2 }), yes('%3F'), yes('%23a'), no('')],
    },
    [String.raw`rum/scrub.ts /(\/\/)[^\s"'<>/]+@/g`]: {
        purpose: 'a user and a password in an address',
        positive: [
            yes('https://u:p@h.test/a', { groups: ['//'], count: 1 }),
            yes('//u:p@ss@h.test', { count: 1 }),
        ],
        negative: [no('https://h.test/a@b'), no('a@b.test')],
        edge: [no('//@'), no('')],
    },
    [String.raw`rum/scrub.ts /(authorization|cookies?)["'\\]{0,4}\s{0,3}[:=][^\n]*/gi`]: {
        purpose: 'an Authorization or Cookie header, to the end of the line',
        positive: [
            yes('Authorization: Basic S', { groups: ['Authorization'], count: 1 }),
            yes('document.cookie = "a=1"', { groups: ['cookie'] }),
        ],
        negative: [no('cookie jar: x'), no('cookies are off'), no('authorization failed')],
        edge: [yes('cookie:'), yes('cookie: a\nb', { count: 1 }), no('')],
    },
    [String.raw`rum/scrub.ts /\bbearer\s+[^\s"',;)]+/gi`]: {
        purpose: 'a bearer token after its word',
        positive: [yes('bearer a, bearer b', { count: 2 }), yes('Bearer abc.def', { count: 1 })],
        negative: [no('bearer'), no('forbearer x')],
        edge: [yes('BEARER  x'), no('bearer: x'), no('')],
    },
    [String.raw`rum/scrub.ts /(^|[^\w-])eyJ[\w-]{4,}[\w.-]*/g`]: {
        purpose: 'a JWT, also one that was cut short',
        positive: [
            yes('t eyJhbGciOi.eyJzdWIi.c2ln', { groups: [' '], count: 1 }),
            yes('eyJhbGciOi', { groups: [''] }),
        ],
        negative: [no('eyJ'), no('monkeyJohnny')],
        edge: [yes('(eyJhbGc-_'), no('eyJabc'), no('')],
    },
    [String.raw`rum/scrub.ts /((?:token|secret|passw|passcode|passphrase|pwd|session|sessid|jwt|credential|signature|csrf|xsrf|(?:api|access|private)[_-]?key)[\w-]{0,40}["'\\\]]{0,4}\s{0,3}[:=]>?\s{0,3})(?!\[redacted\])(?:"[^"\n]*"?|'[^'\n]*'?|[^\s"'&;,)}\]]+)/gi`]:
        {
            purpose: 'a value under the name of a secret',
            positive: [
                yes('accessToken=abc&n=1', { groups: ['Token='], count: 1 }),
                yes('password: "a b"', { groups: ['password: '] }),
                yes("api_key => 'x'", { groups: ['api_key => '] }),
            ],
            negative: [no('api.key: x'), no('no token here'), no('session.ts:10:5'), no('token=')],
            edge: [no('token=[redacted]'), yes('sessionStorage: full'), no('')],
        },
    [String.raw`rum/scrub.ts /((?:^|[^a-z])(?:pin|otp|cvv2?|cvc2?|csc|pan|sid|pass|auth|mfa|2fa)(?:[_ -]?code)?["'\\\]]{0,4}\s{0,3}[:=]>?\s{0,3})(?!\[redacted\])(?:"[^"\n]*"?|'[^'\n]*'?|[^\s"'&;,)}\]]+)/gi`]:
        {
            purpose: 'a value under a short name of a secret, a word of its own',
            positive: [
                yes('PIN=1'),
                yes('pin: 1234', { groups: ['pin: '], count: 1 }),
                yes('x-otp-code=5', { groups: ['-otp-code='] }),
                yes('card[cvc]=123', { groups: ['[cvc]='] }),
            ],
            negative: [no('spin: 5'), no('spinner: 5'), no('mapping: 1'), no('author: x')],
            edge: [no('pin: [redacted]'), no('pin code'), no('')],
        },
    [String.raw`rum/scrub.ts /[\p{L}\p{N}._%+-]{1,64}(?:@|%(?:25)*40)[\p{L}\p{N}.-]{1,253}\.\p{L}{2,24}/gu`]:
        {
            purpose: 'an e-mail, the @ percent-encoded or not',
            positive: [
                yes('to ann.k+1@mail.example.test.', { count: 1 }),
                yes('анна@почта.рф'),
                yes('ann%40a.test', { count: 1 }),
                yes('ann%2540a.test'),
            ],
            negative: [no('react-dom@19.2.0'), no('@scope/pkg'), no('render@https://a.test')],
            edge: [yes('+@a.test'), no('(@a.test'), no('a@b'), no('@a.test'), no('')],
        },
    [String.raw`rum/scrub.ts /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi`]: {
        purpose: 'a UUID',
        positive: [yes('a1b2c3d4-0000-4000-8000-00000000abcd', { count: 1 })],
        negative: [no('zzzzzzzz-0000-4000-8000-00000000abcd'), no('page-1a2b3c4d5e6f7a8b'), no('')],
        edge: [yes('A1B2C3D4-0000-4000-8000-00000000ABCD'), no('a1b2c3d4-0000-4000-8000')],
    },
    [String.raw`rum/scrub.ts /\+?\d(?:[ ()-]{0,2}\d){8,}/g`]: {
        purpose: 'nine digits or more, in groups or not: a phone, a card, an account',
        positive: [
            yes('+996 (700) 12-34-56', { count: 1 }),
            yes('4111 1111 1111 1111', { count: 1 }),
            yes('0700123456'),
        ],
        negative: [no('30000 ms'), no('1:23456789'), no('19.2.0')],
        edge: [no('12345678'), yes('123456789'), no('')],
    },
    [String.raw`rum/scrub.ts /(\/[\w.~%:[\]-]+)(?:\/\d+)+(?=[/\s"'),;:]|\.(?!\w)|$)/g`]: {
        purpose: 'numbers in a path, the ids of a page',
        positive: [
            yes('/orders/9/2 x', { groups: ['/orders'], count: 1 }),
            yes('https://a.test/u/5:1:2)', { groups: ['/u'] }),
            yes('/u/5.', { groups: ['/u'] }),
        ],
        negative: [no('//5'), no('/a b/5'), no('Chrome/126'), no('/chunks/123.js'), no('1/2')],
        edge: [no('/5'), yes('/a/5'), no('/a/5b'), no('')],
    },
    [String.raw`shared/thresholds.ts /^\/[\w\-./[\]:]*$/`]: {
        purpose: 'a valid reported path on the server',
        positive: [yes('/'), yes('/event/:id/[slug]')],
        negative: [no('event'), no('/a b'), no('/a?b')],
        edge: [no(''), no('/ü'), no('a/b')],
    },
    [String.raw`shared/thresholds.ts /^[\w.-]{1,40}$/`]: {
        purpose: 'a context tag key (bounded, safe characters)',
        positive: [yes('env'), yes('app.version-2')],
        negative: [no('a b'), no(''), no('key:value')],
        edge: [yes('k'.repeat(40)), no('k'.repeat(41))],
    },
    [String.raw`shared/thresholds.ts /^[\w.-]{1,64}$/`]: {
        purpose: 'a custom timing name',
        positive: [yes('bridge.init'), yes('checkout-step_2')],
        negative: [no('bridge init'), no('')],
        edge: [yes('t'.repeat(64)), no('t'.repeat(65))],
    },
    [String.raw`shared/utils.ts /\/+$/`]: {
        purpose: 'trailing slashes of an origin or base path',
        positive: [yes('https://stand.test/'), yes('/shop///')],
        negative: [no('https://stand.test'), no('')],
        edge: [yes('/'), no('/shop/ ')],
    },
    [String.raw`shared/utils.ts /^https?:/i`]: {
        purpose: 'a web page (not about:, file:, chrome-extension:)',
        positive: [yes('https://stand.test/'), yes('http://localhost:5173')],
        negative: [
            no('about:blank'),
            no('file:///var/app/index.html'),
            no('chrome-extension://abc/'),
        ],
        edge: [yes('HTTPS://stand.test'), no('httpx://a'), no(''), no('see https://stand.test')],
    },
    [String.raw`shared/utils.ts /^http/i`]: {
        purpose: 'the scheme turned into ws / wss',
        positive: [yes('http://localhost:5173/'), yes('https://stand.test/')],
        negative: [no('ws://already'), no('')],
        edge: [yes('HTTPS://stand.test'), no(' http://x')],
    },
    [String.raw`shared/utils.ts /^\[|\]$/g`]: {
        purpose: 'IPv6 brackets of a URL hostname',
        positive: [yes('[::1]', { count: 2 }), yes('[fe80::1]', { count: 2 })],
        negative: [no('localhost'), no('127.0.0.1')],
        edge: [yes('[::1', { count: 1 }), no(''), no('a]b'), no('a[b')],
    },
    [String.raw`node/redact.ts /:\/\/(?<=(\b[a-z][\w+.-]*):\/\/)(?:[^\s"'<>)]|[')](?=[\w&%=]))+/gi`]:
        {
            purpose: 'absolute addresses in a log line, to cut their query (read_logs)',
            positive: [
                yes('fetch https://api.test/me?token=x', { count: 1 }),
                yes('wss://a.test/live http://b.test/', { count: 2 }),
            ],
            negative: [no('/relative?token=x'), no('localhost:5173'), no('')],
            edge: [
                yes('HTTPS://STAND.TEST/', { count: 1 }),
                yes('a+1://x', { count: 1 }),
                no('1http://x'),
                yes('1.http://x', { count: 1 }),
                yes('(https://a.test/x)', { count: 1 }),
                yes('https://a.test/?f=(1)&t=http://b.test/', { count: 1 }),
            ],
        },
    [String.raw`node/redact.ts /(\/\\*\/)[^\s"'<>/?#@]+@/g`]: {
        purpose: 'credentials in an address without a scheme (read_logs, read_dom)',
        positive: [yes('//user:pw@a.test/', { count: 1 }), yes('//a@b //c@d', { count: 2 })],
        negative: [no('//a.test/x'), no('a@b.test'), no('')],
        edge: [
            no('//@a.test'),
            no('//a.test/x@2'),
            no('// todo @anna'),
            no('//a?b@c'),
            yes(String.raw`https:\/\/a:b@c`, { groups: [String.raw`/\/`] }),
            yes(String.raw`\\\/\\\/a@c`, { groups: [String.raw`/\\\/`] }),
        ],
    },
    [String.raw`node/redact.ts /(?:\b|(?<=\\[nrt]))(authorization|cookie)((?:\\*["'])?\s*[:=](?!\s*\[redacted\])\s*)(?:[^"'\\\r\n,}]|\\+(?!["'\\]))+/gi`]:
        {
            purpose: 'Authorization and Cookie values without quotes in a log line (read_logs)',
            positive: [
                yes('Authorization: Bearer x', { count: 1 }),
                yes('{"cookie":a=1; b=2}', { count: 1 }),
                yes(String.raw`x: 1\r\ncookie: a=1\r\nauthorization: b`, { count: 1 }),
            ],
            negative: [
                no('cookies sid=1'),
                no('authorized: yes'),
                no('{"cookie":"a=1; b=2"}'),
                no(''),
            ],
            edge: [
                yes('Set-Cookie: s=1', { count: 1 }),
                no('cookie='),
                no('cookieX: 1'),
                no('cookie: [redacted] and more'),
                no(String.raw`\"cookie\":\"`),
                yes(String.raw`\"cookie\":a\/b\"`, { groups: ['cookie', String.raw`\":`] }),
            ],
        },
    [String.raw`node/redact.ts /(?:\b|(?<=\\[nrt]))(?:bearer\s+)+(?:[\w~+/.=-]|\\+\/)+/gi`]: {
        purpose: 'a bearer token in a log line (read_logs)',
        positive: [
            yes('Bearer abc.def', { count: 1 }),
            yes('bearer a b bearer c', { count: 2 }),
            yes(String.raw`one\nBearer ab\/cd two`, { count: 1 }),
        ],
        negative: [no('bearerabc'), no('the bearer'), no('')],
        edge: [
            no('Bearer )'),
            no('xbearer a'),
            no('nbearer a'),
            yes('BEARER\tx', { count: 1 }),
            yes('Bearer Bearer x', { count: 1 }),
        ],
    },
    [String.raw`node/redact.ts /(?:\b|(?<=\\[nrt]))eyJ(?<!(?:\b|(?<=\\[nrt]))eyJ[\w-]*?eyJ)[\w-]+\.[\w-]+\.[\w-]*/g`]:
        {
            purpose: 'a JSON Web Token in a log line (read_logs)',
            positive: [
                yes('t=eyJhbGci.eyJzdWIi.c2ln', { count: 1 }),
                yes('eyJa.b.', { count: 1 }),
                yes(String.raw`got\neyJa.b.c`, { count: 1 }),
            ],
            negative: [no('eyJa.b'), no('eyj.a.b'), no('')],
            edge: [
                no('eyJ.a.b'),
                no('eyJ!.a.b'),
                no('xeyJa.b.c'),
                no('neyJa.b.c'),
                yes('eyJ-eyJa.b. eyJc.d.', { count: 2 }),
            ],
        },
    [String.raw`node/redact.ts /(?<![\w.-])[\w.-]+=(?<![\w.-]=[^;\s]*?=)[^;\s]*(?:;\s*[\w.-]+=[^;\s]*)+/g`]:
        {
            purpose:
                'a cookie string (two or more name=value joined by ;) in a log line (read_logs)',
            positive: [yes('sid=1; theme=dark', { count: 1 }), yes('a=1;b=2;c=', { count: 1 })],
            negative: [no('sid=1'), no('a=1, b=2'), no('')],
            edge: [
                no('!=1; b=2'),
                yes('a.b=1; c-d=2', { count: 1 }),
                no('a=1 b=2'),
                yes('x !=a=1=2;b=3', { count: 1 }),
            ],
        },
    [String.raw`node/redact.ts /(?:([a-z_$](?<![a-z_$][\w$.-]*?.)[\w$.-]*)|\]|%(?:25)*5d)(?:(\\*)(?:["']|(?<=\\)u002[27]))?\s*(?:[:=]>?|\\+u003[ad])\s*/gi`]:
        {
            purpose: 'a name up to its value, also in JSON inside a string (read_logs, read_dom)',
            positive: [
                yes('token: abc, user=anna', { count: 2 }),
                yes('{"otp":123}', { count: 1 }),
                yes(String.raw`{\"otp\" : 123}`, { count: 1 }),
                yes('user: token=x', { count: 2 }),
                yes('a[b]=1&a%5Bb%5D=1&a%255Bb%255D=1', { count: 3 }),
                yes('{"a[b]":1}', { count: 1 }),
                yes(String.raw`\u0022token\u0022:\u0022x`, { count: 1 }),
            ],
            negative: [no('just words'), no('1=2'), no('"token","abc"'), no('[a] b'), no('')],
            edge: [
                yes('A=1', { count: 1 }),
                no('!a!=1'),
                yes('1a.b1=2 "c-d":3', { count: 2 }),
                yes('a => 1', { count: 1 }),
                yes(String.raw`pwd\u003dx`, { count: 1 }),
                no('tokenu0022 x'),
            ],
        },
    [String.raw`node/redact.ts /\[\s*(\\*)(["']|(?<=\\)u002[27])([^\s"'\\]*)\1\2\s*,\s*/g`]: {
        purpose: 'a list that starts with a name, up to what follows it (read_logs, read_dom)',
        positive: [
            yes('["accessToken","x"]', { count: 1 }),
            yes(String.raw`[[\"a\", \"x\"],[\"b\",1]]`, { count: 2 }),
            yes(String.raw`[\u0022a\u0022,1]`, { count: 1 }),
        ],
        negative: [no('["token"]'), no('{"token":"x"}'), no('')],
        edge: [
            no('["two words","x"]'),
            no(String.raw`["a\",1]`),
            yes("[ 'a' , 1", { count: 1 }),
            no('[a, 1]'),
            no('[xax,1]'),
        ],
    },
    [String.raw`node/redact.ts /(?:(?:\b|(?<=\\u0022))(?:name|key|id|type)|\{0)(?:\\*["']|\\+u0022)?\s*:\s*(?:\\*["']|\\+u0022)?([^\s"'\\,]{1,99})(?:\\*["']|\\+u0022)?\s*,\s*(?:\\*["']|\\+u0022)?(?:value|1)(?:(\\*)(?:["']|(?<=\\)u0022))?\s*:\s*/g`]:
        {
            purpose: 'a name in a field and the field of its value after it (read_logs, read_dom)',
            positive: [
                yes('{"name":"sid","value":"x"}', { count: 1 }),
                yes('{name: sid, value: x}', { count: 1 }),
                yes('{0: sid, 1: x}', { count: 1 }),
                yes(String.raw`{\"key\":\"sid\",\"value\":\"x\"}`, { count: 1 }),
                yes(String.raw`{\u0022name\u0022:\u0022sid\u0022,\u0022value\u0022:1}`, {
                    count: 1,
                }),
            ],
            negative: [no('{"name":"sid","path":"/"}'), no('{0: sid}'), no('')],
            edge: [
                no('{hostname: a, value: 1}'),
                no('{names: a, value: 1}'),
                no('{name: two words, value: 1}'),
                no('{name: , value: 1}'),
                no(`{name: ${'a'.repeat(100)}, value: 1}`),
                yes('type : a , value : 1', { count: 1 }),
            ],
        },
    [String.raw`node/redact.ts /(?:([a-z_$](?<![a-z_$][\w$.-]*?.)[\w$.-]*)|\]|%(?:25)*5d)(?:(?:%(?:25)*5c){0,31}%(?:25)*2[27](?:%(?:25)*20|\+)*(?:%(?:25)*3[ad]|[:=])|%(?:25)*3[ad])/gi`]:
        {
            purpose: 'a percent-encoded name up to its value (read_logs, read_dom)',
            positive: [
                yes('%22token%22%3A%22x%22', { count: 1 }),
                yes('token%3Dx sid%253Dx', { count: 2 }),
                yes('%5C%22a%5C%22%3A1', { count: 1 }),
                yes('a%5Bb%5D%3D1 a[b]%3D1 a%5Bb%5D%22%3A1', { count: 3 }),
            ],
            negative: [no('%22token%22'), no('token=x'), no('a%5Bb%5D=x'), no('')],
            edge: [
                yes('%22a%22:1', { count: 1 }),
                yes('A%22+%3a+1', { count: 1 }),
                no('1%3A2'),
                yes('%2522a%2522%2520%253A1', { count: 1 }),
                no('%22a%22%2C1'),
            ],
        },
    [String.raw`node/redact.ts /(?:([a-z_$](?<![a-z_$][\w$.-]*?.)[\w$.-]*)|\]|%(?:25)*5d)\s+/gi`]: {
        purpose: 'a word up to the next one: console.log("token", token) (read_logs, read_dom)',
        positive: [
            yes('token x', { count: 1 }),
            yes('the token\tx', { count: 2 }),
            yes('a[1] x%5D x', { count: 2 }),
        ],
        negative: [no('token'), no('1 2'), no('')],
        edge: [
            yes('Token X', { count: 1 }),
            yes('a.b-c 1', { count: 1 }),
            no('token: 1'),
            yes('A 1', { count: 1 }),
        ],
    },
    [String.raw`node/redact.ts /(\\*)(["']|(?<=\\)u002[27]|[[{])/y`]: {
        purpose:
            'what opens a value that has a closing mark: a quote, a bracket (read_logs, read_dom)',
        positive: [
            yes('"x"', { groups: ['', '"'] }),
            yes(String.raw`\"x`, { groups: ['\\', '"'] }),
            yes('[1]', { groups: ['', '['] }),
            yes('{', { groups: ['', '{'] }),
        ],
        negative: [no('x"'), no(']'), no('')],
        edge: [
            yes(String.raw`\\u0022x`, { groups: ['\\'.repeat(2), 'u0022'] }),
            no('u0022'),
            no(' "'),
        ],
    },
    [String.raw`node/redact.ts /(?:[^\s"'&;,)}\][\\]|\\+(?!["'\\]|u002[267]))(?:[^\s"'&;,)}\]\\]|\\+(?!["'\\]|u002[267]))*/y`]:
        {
            purpose: 'a value without quotes (read_logs, read_dom)',
            positive: [yes('abc, d'), yes('123}'), yes(String.raw`b\/c\"`)],
            negative: [no('"x"'), no('[1]'), no(''), no(' x')],
            edge: [
                yes('{x'),
                no(String.raw`\"x`),
                no(String.raw`\u0022x`),
                no(String.raw`\u0026`),
                yes(String.raw`\x`),
            ],
        },
    [String.raw`node/redact.ts /(?:[^\s"'<>)]|[')]{1,99}(?=[\w&%=]))+/y`]: {
        purpose: 'the rest of a percent-encoded word (read_logs, read_dom)',
        positive: [yes('%22x%22%7D'), yes("a''b")],
        negative: [no(' x'), no('"x"'), no('')],
        edge: [no("')"), no(') x'), yes("')x")],
    },
    [String.raw`node/redact.ts /[\w+-]{16,}[\w.~+/=-]*/y`]: {
        purpose: 'a word as long as a key after a name and a space (read_logs, read_dom)',
        positive: [yes('a'.repeat(16)), yes('a1b2c3d4e5f6a7b8/x+y==')],
        negative: [no('refreshed'), no('a'.repeat(15)), no('')],
        edge: [
            no(`/${'a'.repeat(16)}`),
            no(`${'a'.repeat(8)}.${'a'.repeat(8)}`),
            yes('+'.repeat(16)),
        ],
    },
    [String.raw`node/redact.ts /"|(?<=\\)u002[27]/g`]: {
        purpose: 'the end of a value whose quotes are written as \\u0022 (read_logs, read_dom)',
        positive: [
            yes(String.raw`x\u0022,"`, { count: 2 }),
            yes(String.raw`x\\u0027`, { count: 1 }),
        ],
        negative: [no('u0022'), no("'"), no('')],
        edge: [no(String.raw`\u0023`), yes(String.raw`\"`, { count: 1 })],
    },
    [String.raw`node/redact.ts /["']/g`]: {
        purpose: 'the end of a quoted value (read_logs, read_dom)',
        positive: [yes('x"', { count: 1 }), yes(`'"`, { count: 2 })],
        negative: [no('x'), no('')],
        edge: [yes(String.raw`\"`, { count: 1 }), no('`')],
    },
    [String.raw`node/redact.ts /[[\]{}"']|(?<=\\)u002[27]/g`]: {
        purpose: 'brackets and quotes inside an object or a list (read_logs, read_dom)',
        positive: [
            yes('{"a":[1]}', { count: 6 }),
            yes(String.raw`{\u0022a\u0022:1}`, { count: 4 }),
        ],
        negative: [no('a: (1)'), no('')],
        edge: [no('u0022'), yes("don't", { count: 1 })],
    },
    [String.raw`node/redact.ts /([?#])[^\s"'<>)=?#]+=(?:[^\s"'<>)]|[')](?=[\w&%=]))*/g`]: {
        purpose: 'the query or fragment of an address that may be relative (read_logs, read_dom)',
        positive: [
            yes('/in?ticket=x', { count: 1 }),
            yes('/a?b=1 /c#d=2', { count: 2 }),
            yes('0; url=/in?t=x', { count: 1 }),
        ],
        negative: [no('/in?ticket'), no('#section'), no('a=b'), no('')],
        edge: [
            no('ready? a=b'),
            no('?=x'),
            yes('?a=', { count: 1 }),
            yes('??a=1#b=2', { count: 1 }),
            yes('?a=(1)&b=?c=2', { count: 1 }),
            yes('(?a=1), ?b=2', { count: 2 }),
        ],
    },
    [String.raw`node/redact.ts /([?#…])(?<=\/[^\s"'<>?#…]*.)(?![.,:;!?…[\]}])(?:[^\s"'<>)]|[')](?=[\w&%=]))+/g`]:
        {
            purpose: 'what follows the path of an address: a query without a name, a cut middle',
            positive: [
                yes('/reset?abc', { count: 1 }),
                yes('https://a.test/ca…et=x /b#c', { count: 2 }),
                yes('#/in?abc', { count: 1 }),
            ],
            negative: [no('ready?yes'), no('/faq? yes'), no('/a/b'), no('')],
            edge: [
                no('(/faq?), /src/app…'),
                no('/a?[redacted]'),
                no('/a b?c'),
                yes('/a?(1)&b#c', { count: 1 }),
                yes('/a?b?c#d', { count: 1 }),
            ],
        },
    [String.raw`node/redact.ts /(%(?:25)*(?:3f|23))[\w.~+-]+%(?:25)*3d(?:[^\s"'<>)]|[')](?=[\w&%=]))*/gi`]:
        {
            purpose: 'a percent-encoded query inside another address (read_logs, read_dom)',
            positive: [
                yes('%2Fin%3Fticket%3Dx', { count: 1 }),
                yes('%253Ft%253Dx %23code%3dx', { count: 2 }),
            ],
            negative: [no('%3Fticket'), no('ticket%3Dx'), no('%2Fin'), no('')],
            edge: [
                no('%3F%3Dx'),
                no("fill='%23fff'"),
                yes('%3fa%3d', { count: 1 }),
                yes('%3Fa+b%3Dx', { count: 1 }),
                yes('%3Fa%3D(1)&b%3Fc%3Dd', { count: 1 }),
            ],
        },
    [String.raw`node/redact.ts /(?<![\w.:/+-])[\w+/]{32,}={0,2}/g`]: {
        purpose: 'standard base64 in a text or an attribute, not the path of an address (read_dom)',
        positive: [
            yes(`${'aB3/'.repeat(8)}==`, { count: 1 }),
            yes(`${'a'.repeat(32)} ${'b+'.repeat(16)}`, { count: 2 }),
        ],
        negative: [no('a'.repeat(31)), no(`a.test/${'static/a'.repeat(5)}`), no('')],
        edge: [
            no(`https://${'a'.repeat(40)}`),
            no(`.${'a'.repeat(40)}`),
            no(`-+${'a'.repeat(40)}`),
            no(`${'a'.repeat(20)} ${'a'.repeat(20)}`),
        ],
    },
    [String.raw`node/redact.ts /[\w-]{20,}/g`]: {
        purpose: 'a word long enough for a key, a session id or a UUID (read_dom)',
        positive: [
            yes('a'.repeat(20), { count: 1 }),
            yes('3f2504e0-4f89-41d3-9a0c-0305e82c3301', { count: 1 }),
        ],
        negative: [no('a'.repeat(19)), no('a short text of many words'), no('')],
        edge: [no(`${'a'.repeat(10)}.${'a'.repeat(10)}`), yes('_'.repeat(20), { count: 1 })],
    },
    [String.raw`node/redact.ts /[^A-Za-z]+|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/`]: {
        purpose: 'where one word of a name ends and the next starts (read_logs, read_dom, run_js)',
        positive: [yes('card-pin'), yes('cardPin'), yes('PINCode'), yes('cvv2')],
        negative: [no('spinner'), no('PIN'), no('Pin'), no('')],
        edge: [yes('_'), yes('код'), no('Pi')],
    },
    [String.raw`node/redact.ts /(?:[[\]"'\\]|%(?:25)*5[bcd])+/i`]: {
        purpose: 'between the parts of a name in brackets (read_logs, read_dom, run_js)',
        positive: [yes('user[pin]'), yes('a%5Bb'), yes('a%255D'), yes(String.raw`a\"b`)],
        negative: [no('user.pin'), no('a%3Db'), no('')],
        edge: [yes('%5b'), no('%5A'), no('5B'), no('a(b)')],
    },
    [String.raw`node/redact.ts /$(?<=([\w$.%[\]"'\\-]+))/`]: {
        purpose: 'a name in brackets that a text ends with, read back from its last bracket',
        positive: [
            yes('n=1&user[pin', { groups: ['user[pin'] }),
            yes('{"a[b][c-d', { groups: ['"a[b][c-d'] }),
            yes('a%5Bb', { groups: ['a%5Bb'] }),
        ],
        negative: [no('a[b '), no('a[b]='), no('')],
        edge: [yes('a b', { groups: ['b'] }), yes('ü]', { groups: [']'] }), no('a[b\n')],
    },
    [String.raw`node/redact.ts /\\+u00(?:26|3[ad])|%(?:25)*(?:26|3[ad])/i`]: {
        purpose: 'between two pairs, when `&`, `=` and `:` are encoded',
        positive: [yes(String.raw`a\u0026b`), yes('a%3Db'), yes('a%2526b')],
        negative: [no('a&b=c'), no('a%5Bb'), no('')],
        edge: [
            no('u0026'),
            no(String.raw`\u0030`),
            yes(String.raw`\\u003D`),
            yes('%3a'),
            no('%27'),
        ],
    },
    [String.raw`node/redact.ts /\[|%(?:25)*5b/i`]: {
        purpose: 'the opening bracket of a name in brackets',
        positive: [yes('a[b'), yes('a%5Bb'), yes('a%25255Bb')],
        negative: [no('a]'), no('a%5D'), no('')],
        edge: [yes('%5b'), no('5B')],
    },
    [String.raw`node/redact.ts /$(?<=(?<![\w-])([\w-]{2,32}) {1,3})/`]: {
        purpose: 'the word before a name, `PIN` in `PIN code: 1234`',
        positive: [
            yes('the PIN ', { groups: ['PIN'] }),
            yes('one-time  ', { groups: ['one-time'] }),
        ],
        negative: [no('PIN'), no('PIN, '), no('')],
        edge: [
            no('a '),
            no('PIN\n'),
            no('PIN    '),
            no(`${'a'.repeat(33)} `),
            yes('"2FA ', { groups: ['2FA'] }),
        ],
    },
    [String.raw`node/redact.ts /(?:\\*["']|\\+u002[27])?\d(?:[ -]?\d){12,18}(?!\d)/y`]: {
        purpose: 'a payment card number under `number` (read_logs, read_dom, run_js)',
        positive: [
            yes('7797797797797977'),
            yes('"7797 7977 9779 7797"'),
            yes('7797-7977-9779-7797,'),
            yes(String.raw`\"7797797797797"`),
            yes(String.raw`\u00227797797797797`),
        ],
        negative: [no('1024'), no('+996700000000'), no('')],
        edge: [
            no('779779779779'),
            no('7'.repeat(20)),
            yes('7'.repeat(19)),
            no('x7797797797797'),
            no('7797  7977 9779 7797'),
        ],
    },
    [String.raw`node/redact.ts /\d/`]: {
        purpose: 'a digit: a code after a label, not a message (read_logs, read_dom)',
        positive: [yes('1234'), yes('a1')],
        negative: [no('incorrect'), no('')],
        edge: [no('٣')],
    },
    [String.raw`node/redact.ts /\d{3,6}(?: \d{3,6}\b)+/y`]: {
        purpose: 'a card number or a code written in groups of digits (read_logs, read_dom)',
        positive: [yes('4111 1111 1111 1111, x'), yes('123 456')],
        negative: [no('123456'), no('12 items'), no('')],
        edge: [no('123 456px'), no('x 123 456'), no('123  456'), no('123 4567890')],
    },
    [String.raw`node/redact.ts /\p{L}/u`]: {
        purpose: 'a letter of any alphabet: a text with words is not a code (read_dom, run_js)',
        positive: [yes('Enter 4 digits'), yes('Введите 4 цифры')],
        negative: [no('4111 1111'), no('•••• 1111'), no('')],
        edge: [yes('é'), no('_'), no('١٢٣')],
    },
    [String.raw`node/run-js.ts /[\w-]+/g`]: {
        purpose: 'the words of code, to find the name of a secret among them (run_js)',
        positive: [
            yes('localStorage.getItem("accessToken")', { count: 3 }),
            yes('[data-otp]', { count: 1 }),
        ],
        negative: [no(''), no('() => {}')],
        edge: [yes('a-b', { count: 1 }), yes('$token', { count: 1 }), no('ключ')],
    },
};

const collectFiles = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);

        if (entry.isDirectory()) return collectFiles(full);

        return entry.name.endsWith('.ts') ? [full] : [];
    });

/** Regex literals in src/ as `<file> <literal>` → RegExp built from that literal. */
const collectRegexes = (): Map<string, RegExp> => {
    const found = new Map<string, RegExp>();
    const walk = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
            const full = path.join(dir, entry.name);

            if (entry.isDirectory()) return walk(full);

            return entry.name.endsWith('.ts') ? [full] : [];
        });

    for (const file of walk(SRC)) {
        const source = ts.createSourceFile(
            file,
            fs.readFileSync(file, 'utf8'),
            ts.ScriptTarget.Latest,
            true,
        );
        const rel = path.relative(SRC, file).split(path.sep).join('/');
        const visit = (node: ts.Node): void => {
            if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
                const literal = node.getText(source);
                const end = literal.lastIndexOf('/');

                found.set(
                    `${rel} ${literal}`,
                    new RegExp(literal.slice(1, end), literal.slice(end + 1)),
                );
            }
            ts.forEachChild(node, visit);
        };

        visit(source);
    }

    return found;
};

/**
 * Small changes that alter what a regex means: anchors removed, a flag dropped, a quantifier or a
 * character class loosened. A case set that cannot tell the mutant from the original is too weak.
 */
const mutants = (regex: RegExp): { name: string; mutant: RegExp }[] => {
    const { source, flags } = regex;
    const candidates: { name: string; source: string; flags: string }[] = [
        { name: 'no ^', source: source.replace(/^\^/, ''), flags },
        { name: 'no $', source: source.replace(/\$$/, ''), flags },
        { name: 'no i flag', source, flags: flags.replace('i', '') },
        { name: '+ → *', source: source.replace(/(?<!\\)\+/, '*'), flags },
        {
            name: 'first class → .',
            source: source.replace(/(?<!\\)\[(?:\\.|[^\]])+\]/, '.'),
            flags,
        },
    ];

    return candidates
        .filter((candidate) => candidate.source !== source || candidate.flags !== flags)
        .flatMap(({ name, source: mutated, flags: mutatedFlags }) => {
            // A mutation that breaks the syntax is not a different meaning, just no regex.
            try {
                return [{ name, mutant: new RegExp(mutated, mutatedFlags) }];
            } catch {
                return [];
            }
        });
};

/** Runs one case against a fresh copy of the regex (a /g regex keeps state in lastIndex). */
const check = (regex: RegExp, testCase: Case): string | undefined => {
    const fresh = new RegExp(regex.source, regex.flags);

    if (regex.flags.includes('g')) {
        const count = testCase.input.match(fresh)?.length ?? 0;

        if (count > 0 !== testCase.match)
            return `expected ${testCase.match ? 'a match' : 'no match'}, got ${count}`;
        if (testCase.count !== undefined && count !== testCase.count)
            return `expected ${testCase.count} matches, got ${count}`;

        return undefined;
    }

    const result = fresh.exec(testCase.input);

    if (Boolean(result) !== testCase.match)
        return `expected ${testCase.match ? 'a match' : 'no match'}`;
    if (testCase.groups && result) {
        const groups = result.slice(1);

        if (JSON.stringify(groups) !== JSON.stringify(testCase.groups)) {
            return `expected groups ${JSON.stringify(testCase.groups)}, got ${JSON.stringify(groups)}`;
        }
    }

    return undefined;
};

describe('regular expressions in src/', () => {
    const regexes = collectRegexes();

    it('every regex in the code has cases, and no case set is left for a regex that is gone', () => {
        const missing = [...regexes.keys()].filter((key) => !(key in REGISTRY));
        const stale = Object.keys(REGISTRY).filter((key) => !regexes.has(key));

        assert.deepEqual({ missing, stale }, { missing: [], stale: [] });
    });

    it('every regex has positive, negative and edge cases, and the kinds mean what they say', () => {
        for (const [key, entry] of Object.entries(REGISTRY)) {
            assert.ok(
                entry.positive.length > 0 && entry.positive.every((c) => c.match),
                `${key}: positive cases must match`,
            );
            assert.ok(
                entry.negative.length > 0 && entry.negative.every((c) => !c.match),
                `${key}: negative cases must not match`,
            );
            assert.ok(entry.edge.length > 0, `${key}: needs edge cases`);
        }
    });

    for (const [key, entry] of Object.entries(REGISTRY)) {
        it(`${key}: ${entry.purpose}`, () => {
            const regex = regexes.get(key);

            assert.ok(regex, `${key} is not in src/ any more`);

            const failures = [...entry.positive, ...entry.negative, ...entry.edge].flatMap(
                (testCase) => {
                    const problem = check(regex, testCase);

                    return problem ? [`${JSON.stringify(testCase.input)}: ${problem}`] : [];
                },
            );

            assert.deepEqual(failures, []);
        });
    }

    it('every mutant of every regex is caught by its cases (the cases discriminate, not decorate)', () => {
        const survivors = Object.entries(REGISTRY).flatMap(([key, entry]) => {
            const regex = regexes.get(key);

            if (!regex) return [];

            const cases = [...entry.positive, ...entry.negative, ...entry.edge];

            return mutants(regex).flatMap(({ name, mutant }) =>
                cases.some((testCase) => check(mutant, testCase) !== undefined)
                    ? []
                    : [`${key}  [${name}] ${mutant}`],
            );
        });

        assert.deepEqual(survivors, []);
    });

    it('regexes built at runtime (new RegExp) are only the known ones', () => {
        const dynamic: string[] = [];

        for (const file of [...collectFiles(SRC)]) {
            const source = ts.createSourceFile(
                file,
                fs.readFileSync(file, 'utf8'),
                ts.ScriptTarget.Latest,
                true,
            );
            const visit = (node: ts.Node): void => {
                if (ts.isNewExpression(node) && node.expression.getText(source) === 'RegExp') {
                    dynamic.push(
                        `${path.relative(SRC, file).split(path.sep).join('/')} ${node.arguments?.[0]?.getText(source) ?? ''}`,
                    );
                }
                ts.forEachChild(node, visit);
            };

            visit(source);
        }

        // Each is tested through the function that builds it, below.
        assert.deepEqual(dynamic, [
            'node/drivers/ios/usbmux.ts `<key>${key}</key>\\\\s*<string>([^<]*)</string>`',
            'node/drivers/ios/usbmux.ts `<key>${key}</key>\\\\s*<integer>(-?\\\\d+)</integer>`',
        ]);
    });

    it('usbmux plist string / integer by key (the runtime regexes): positive, negative, edge', () => {
        const device = (props: string) =>
            `<plist><dict><key>DeviceList</key><array><dict><key>Properties</key><dict>${props}</dict></dict></array></dict></plist>`;
        const parse = (props: string) => parseListDevicesPlist(device(props));

        // Positive: both read, whitespace between key and value allowed.
        assert.deepEqual(
            parse(
                '<key>DeviceID</key>\n\t<integer>7</integer><key>SerialNumber</key> <string>00008150-0008</string>',
            ),
            [{ deviceId: 7, udid: '00008150-0008', connectionType: 'USB' }],
        );
        // Negative: the value under another key, or of another type, is not taken.
        assert.deepEqual(
            parse('<key>DeviceID</key><string>7</string><key>SerialNumber</key><string>x</string>'),
            [],
        );
        assert.deepEqual(
            parse(
                '<key>OtherID</key><integer>7</integer><key>SerialNumber</key><string>x</string>',
            ),
            [],
        );
        // Edge: a negative integer, an empty string (no UDID: skipped), a key that only ends the same.
        assert.deepEqual(
            parse(
                '<key>DeviceID</key><integer>-1</integer><key>SerialNumber</key><string>u</string>',
            ),
            [{ deviceId: -1, udid: 'u', connectionType: 'USB' }],
        );
        assert.deepEqual(
            parse(
                '<key>DeviceID</key><integer>1</integer><key>SerialNumber</key><string></string>',
            ),
            [],
        );
        assert.deepEqual(
            parse(
                '<key>XDeviceID</key><integer>1</integer><key>SerialNumber</key><string>u</string>',
            ),
            [],
        );
    });

    it('the check itself fails on a wrong expectation (so a passing test means something)', () => {
        const regex = /^a(b)?$/;

        assert.equal(check(regex, yes('a')), undefined);
        assert.match(check(regex, no('a')) ?? '', /expected no match/);
        assert.match(check(regex, yes('ab', { groups: ['x'] })) ?? '', /expected groups/);
        assert.match(check(/a/g, yes('aa', { count: 1 })) ?? '', /expected 1 matches, got 2/);
    });
});
