import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { connectCdp } from '../src/node/cdp.ts';
import { parseJson, rec } from '../src/shared/decode.ts';
import {
    configureLogging,
    createLogger,
    formatLogLine,
    type LogEntry,
    loggingFromEnv,
} from '../src/node/logger.ts';

describe('library logger', () => {
    let reset = () => undefined as void;

    afterEach(() => reset());

    it('is silent until configured, then routes entries by level', () => {
        const log = createLogger('adb');
        const seen: LogEntry[] = [];

        log.info('before configuration');
        reset = configureLogging({ sinks: [{ sink: (e) => seen.push(e), level: 'info' }] });
        log.debug('too detailed for this sink');
        log.info('forward tcp:9223 → webview_devtools_remote_1', { app: 'demo' });

        assert.equal(seen.length, 1);
        assert.equal(seen[0]?.scope, 'adb');
        assert.deepEqual(seen[0]?.data, { app: 'demo' });
    });

    it('formats one readable stderr line', () => {
        const line = formatLogLine({
            time: '2026-11-25T12:01:02.345Z',
            level: 'debug',
            scope: 'ios-targets',
            message: 'target page-46 (page)',
            data: { queued: 1 },
        });

        assert.equal(
            line,
            '12:01:02.345 debug [webview-lens:ios-targets] target page-46 (page) {"queued":1}',
        );
    });

    it('writes JSON Lines to --log-file and never throws from a broken sink', () => {
        const file = path.join(
            fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-log-')),
            'nested',
            'run.jsonl',
        );

        reset = configureLogging({
            file,
            sinks: [
                {
                    sink: () => {
                        throw new Error('disk full');
                    },
                },
            ],
        });
        assert.doesNotThrow(() => createLogger('mitm').warn('Proxy refused client'));

        const entry = JSON.parse(fs.readFileSync(file, 'utf8').trim()) as LogEntry;

        assert.equal(entry.scope, 'mitm');
        assert.equal(entry.level, 'warn');
    });

    it('removes private socket URL fields from CDP JSON Lines only', async (t) => {
        const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
        assert.ok(original);
        t.after(() => {
            Object.defineProperty(globalThis, 'WebSocket', original);
        });
        Object.defineProperty(globalThis, 'WebSocket', {
            configurable: true,
            value: class {
                static readonly OPEN = 1;
                static readonly CLOSED = 3;
                readonly readyState = 1;
                onopen?: () => void;
                onclose?: () => void;
                constructor() {
                    queueMicrotask(() => this.onopen?.());
                }
                close() {
                    this.onclose?.();
                }
            },
        });

        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-export-'));
        t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
        const file = path.join(folder, 'cdp.jsonl');
        const seen: LogEntry[] = [];
        reset = configureLogging({ file, sinks: [{ sink: (entry) => seen.push(entry) }] });
        const clean = 'ws://inspector.invalid/devtools/page/1';
        const secure = new URL('wss://inspector.invalid/devtools/page/2');
        secure.username = 'private-name';
        secure.password = 'private-value';
        secure.search = '?view=private-query';
        secure.hash = 'private-fragment';
        for (const address of [secure.href, clean]) {
            const client = await connectCdp(address);
            client.close();
            await client.closed;
        }
        createLogger('cdp').debug('socket open ws://[private-malformed');
        createLogger('probe').info('non-CDP diagnostic ?keep=literal', { queued: 1 });

        const output = fs.readFileSync(file, 'utf8');
        assert.ok(!output.includes('private-'));
        const entries = output
            .trim()
            .split('\n')
            .map((line) => rec(parseJson(line)));
        assert.deepEqual(
            entries.map((entry) => entry?.message),
            [
                'socket open wss://inspector.invalid/devtools/page/2',
                'socket closed wss://inspector.invalid/devtools/page/2',
                'socket open ' + clean,
                'socket closed ' + clean,
                'socket open (URL hidden)',
                'non-CDP diagnostic ?keep=literal',
            ],
        );
        assert.deepEqual(entries[0]?.data, { adapter: false });
        assert.deepEqual(entries[1]?.data, { pending: 0 });
        assert.deepEqual(entries[5]?.data, { queued: 1 });
        assert.equal(seen[0]?.message, 'socket open ' + secure.href);
    });

    it('reads WEBVIEW_LENS_DEBUG and WEBVIEW_LENS_LOG_FILE', () => {
        assert.deepEqual(
            loggingFromEnv({ WEBVIEW_LENS_DEBUG: '1', WEBVIEW_LENS_LOG_FILE: 'a.jsonl' }),
            {
                verbose: true,
                file: 'a.jsonl',
            },
        );
        assert.deepEqual(loggingFromEnv({}), { verbose: false });
    });
});

describe('logging from the environment in your own scripts', () => {
    const run = (env: Record<string, string>) =>
        spawnSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `import { createLogger } from ${JSON.stringify(new URL('../src/node/logger.ts', import.meta.url).href)};
                 createLogger('probe').info('hello from a script');`,
            ],
            {
                env: { ...process.env, WEBVIEW_LENS_DEBUG: '', WEBVIEW_LENS_LOG_FILE: '', ...env },
                encoding: 'utf8',
            },
        );

    it('WEBVIEW_LENS_DEBUG=1 shows library lines without any configureLogging call', () => {
        assert.match(
            run({ WEBVIEW_LENS_DEBUG: '1' }).stderr,
            /info {2}\[webview-lens:probe\] hello from a script/,
        );
    });

    it('stays silent without it, and for values that do not mean yes', () => {
        assert.equal(run({}).stderr, '');
        assert.equal(run({ WEBVIEW_LENS_DEBUG: '0' }).stderr, '');
        assert.match(run({ WEBVIEW_LENS_DEBUG: 'TRUE' }).stderr, /hello from a script/);
    });
});
