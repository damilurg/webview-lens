import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createLogReader, type LogSource, pagesOf } from '../src/cli/commands/mcp.ts';
import { createMcpHandler, MCP_VERSION } from '../src/node/mcp.ts';
import { isRecord } from '../src/shared/utils.ts';

const CURRENT = {
    'io.modelcontextprotocol/protocolVersion': MCP_VERSION,
    'io.modelcontextprotocol/clientCapabilities': {},
};
const INITIALIZE = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't' } },
};

const server = () =>
    createMcpHandler({
        name: 'test',
        version: '1.2.3',
        instructions: 'Use it',
        tools: [
            { name: 'good', description: 'Works', run: async () => ({ value: 42 }) },
            {
                name: 'bad',
                description: 'Fails',
                run: async () => {
                    throw new Error('phone is gone');
                },
            },
        ],
    });

/** Sends a request and returns its `result` or `error` object. */
const ask = async (
    handle: ReturnType<typeof server>,
    method: string,
    params: Record<string, unknown> = {},
    meta: Record<string, unknown> | undefined = CURRENT,
): Promise<Record<string, unknown>> => {
    const reply = await handle({
        jsonrpc: '2.0',
        id: 'q',
        method,
        params: { ...params, ...(meta ? { _meta: meta } : {}) },
    });
    const body = reply?.result ?? reply?.error;

    assert.equal(reply?.id, 'q');
    assert.ok(isRecord(body));

    return body;
};

describe('MCP 2026-07-28 (no handshake)', () => {
    it('server/discover names the version, the tools capability and the server', async () => {
        const result = await ask(server(), 'server/discover');

        assert.equal(result.resultType, 'complete');
        assert.deepEqual(result.supportedVersions, [MCP_VERSION]);
        assert.deepEqual(result.capabilities, { tools: {} });
        assert.deepEqual(result._meta, {
            'io.modelcontextprotocol/serverInfo': { name: 'test', version: '1.2.3' },
        });
    });

    it('tools/list has the cache fields the version requires', async () => {
        const result = await ask(server(), 'tools/list');

        assert.equal(result.resultType, 'complete');
        assert.equal(typeof result.ttlMs, 'number');
        assert.equal(result.cacheScope, 'private');
        assert.ok(Array.isArray(result.tools));
        assert.deepEqual(
            result.tools.map((tool: { name: string }) => tool.name),
            ['good', 'bad'],
        );
    });

    it('another version is refused with the supported ones', async () => {
        const error = await ask(
            server(),
            'tools/list',
            {},
            {
                ...CURRENT,
                'io.modelcontextprotocol/protocolVersion': '2099-01-01',
            },
        );

        assert.equal(error.code, -32022);
        assert.deepEqual(error.data, { supported: [MCP_VERSION], requested: '2099-01-01' });
    });

    it('a missing version or capabilities is an invalid request', async () => {
        const { 'io.modelcontextprotocol/clientCapabilities': _, ...noCapabilities } = CURRENT;

        assert.equal((await ask(server(), 'tools/list', {}, {})).code, -32602);
        assert.equal((await ask(server(), 'server/discover', {}, {})).code, -32602);
        assert.equal((await ask(server(), 'tools/list', {}, noCapabilities)).code, -32602);
    });

    it('ping is gone in this version', async () => {
        assert.equal((await ask(server(), 'ping')).code, -32601);
    });
});

describe('MCP with the initialize handshake', () => {
    it('agrees on the requested version, or offers the newest it knows', async () => {
        const handle = server();
        const reply = await handle(INITIALIZE);
        const other = await ask(handle, 'initialize', { protocolVersion: '1999-01-01' }, {});

        assert.ok(isRecord(reply?.result));
        assert.equal(reply.result.protocolVersion, '2025-06-18');
        assert.equal(reply.result.resultType, undefined);
        assert.equal(other.protocolVersion, '2025-11-25');
    });

    it('then answers requests that carry no version, ping included', async () => {
        const handle = server();

        await handle(INITIALIZE);
        assert.deepEqual(await ask(handle, 'ping', {}, {}), {});
        assert.deepEqual(
            (await ask(handle, 'tools/call', { name: 'good' }, {})).structuredContent,
            {
                value: 42,
            },
        );
    });

    it('still works after server/discover: clients fall back when the probe times out', async () => {
        const handle = server();

        await ask(handle, 'server/discover');
        assert.ok((await handle(INITIALIZE))?.result);
        assert.ok((await ask(handle, 'tools/list', {}, {})).tools);
    });
});

describe('MCP tools and malformed input', () => {
    it('a tool that throws is a result the agent can read, not a protocol error', async () => {
        const result = await ask(server(), 'tools/call', { name: 'bad' });

        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /phone is gone/);
    });

    it('an unknown tool, an unknown method, a broken message', async () => {
        assert.equal((await ask(server(), 'tools/call', { name: 'nope' })).code, -32602);
        assert.equal((await ask(server(), 'resources/list')).code, -32601);
        for (const message of [[], null, 'x', {}, { jsonrpc: '2.0', id: null, method: 'ping' }]) {
            const reply = await server()(message);

            assert.ok(isRecord(reply?.error), JSON.stringify(message));
            assert.equal(reply.error.code, -32600);
        }
    });

    it('notifications get no reply', async () => {
        const reply = await server()({ jsonrpc: '2.0', method: 'notifications/initialized' });

        assert.equal(reply, undefined);
    });

    it('list_pages names the problem only when there is no page', () => {
        const checks = [{ ok: false, message: 'screen locked' }];
        const base = {
            schemaVersion: 1,
            command: 'doctor',
            ok: false,
            platform: 'android',
        } as const;
        const page = { id: '1', type: 'page', url: 'https://a.test/' };

        assert.equal(pagesOf({ ...base, checks, targets: [] }).problem, 'screen locked');
        assert.equal(pagesOf({ ...base, checks, targets: [page] }).problem, undefined);
    });
});

/** A page that sends `lines` once attached; `close()` ends it like an app restart. */
const fakePage = (url: string, lines: readonly { level: 'log' | 'error'; text: string }[] = []) => {
    let sink: Parameters<LogSource['attach']>[0] | undefined;
    let close = (): void => undefined;
    const closed = new Promise<void>((resolve) => {
        close = () => resolve();
    });
    const source: LogSource = {
        url,
        closed,
        close: () => close(),
        attach: async (to) => {
            sink = to;
            for (const { level, text } of lines) to[level](text);
        },
    };

    return { source, close, send: (text: string) => sink?.log(text) };
};

const reader = (open: () => Promise<LogSource | string>, limit?: number) =>
    createLogReader({ open, settleMs: 0, now: () => 0, ...(limit ? { limit } : {}) });

describe('read_logs', () => {
    it('sends no token, cookie, Authorization value or address query to the agent', async () => {
        const page = fakePage('https://stand.example.test/cabinet?session=SYNTH0#token=SYNTH00', [
            {
                level: 'log',
                text: '[console.log] fetch https://api.example.test/me?access_token=SYNTH1',
            },
            { level: 'log', text: '[console.log] {Authorization: Bearer SYNTH2, accept: json}' },
            { level: 'log', text: '[console.log] cookie sid=SYNTH3; theme=dark' },
            { level: 'error', text: '[network] 401 GET https://api.example.test/x?key=SYNTH4' },
            { level: 'error', text: '[exception] Error: {"refresh_token":"SYNTH5"}' },
        ]);
        const result = await reader(async () => page.source)();

        assert.doesNotMatch(JSON.stringify(result), /SYNTH/);
        assert.equal(result.page, 'https://stand.example.test/cabinet');
        assert.deepEqual(
            result.entries.map(({ level }) => level),
            ['info', 'log', 'log', 'log', 'error', 'error'],
        );
        assert.equal(result.entries[4]?.text, '[network] 401 GET https://api.example.test/x');
    });

    it('each call returns what came since the previous one, from one attach', async () => {
        let opened = 0;
        const page = fakePage('https://a.test/', [{ level: 'log', text: 'first' }]);
        const read = reader(async () => {
            opened += 1;

            return page.source;
        });

        assert.deepEqual((await read()).entries.map(({ text }) => text).slice(1), ['first']);
        assert.deepEqual((await read()).entries, []);
        page.send('second');
        assert.deepEqual(
            (await read()).entries.map(({ text }) => text),
            ['second'],
        );
        assert.equal(opened, 1);
    });

    it('after the page closes, keeps its last lines and attaches to the page open then', async () => {
        const first = fakePage('https://a.test/one');
        const second = fakePage('https://a.test/two', [{ level: 'log', text: 'hello' }]);
        const pages = [first.source, second.source];
        const read = reader(async () => pages.shift() ?? 'no page');

        await read();
        first.send('last words');
        first.close();
        await Promise.resolve();

        const result = await read();

        assert.equal(result.page, 'https://a.test/two');
        assert.deepEqual(
            result.entries
                .map(({ text }) => text)
                .filter((text) => !text.startsWith('[webview-lens]')),
            ['last words', 'hello'],
        );
    });

    it('no page: the problem, and no entries', async () => {
        const result = await reader(async () => 'screen locked')();

        assert.deepEqual(result, { page: null, entries: [], problem: 'screen locked' });
    });

    it('a burst keeps the newest lines and says how many were dropped; long lines are cut', async () => {
        const page = fakePage('https://a.test/');
        const read = reader(async () => page.source, 3);

        await read();
        for (const text of ['1', '2', '3', '4', '5']) page.send(text);
        page.send('x'.repeat(5000));

        const result = await read();

        assert.equal(result.dropped, 3);
        assert.deepEqual(
            result.entries.map(({ text }) => text.slice(0, 1)),
            ['4', '5', 'x'],
        );
        assert.ok((result.entries[2]?.text.length ?? 0) < 2100);
        assert.match(result.entries[2]?.text ?? '', /3000 more characters/);
        assert.equal((await read()).dropped, undefined);
    });
});

describe('webview-lens mcp as a process', () => {
    it('stdout is protocol messages only, and it exits when stdin closes', () => {
        const request = (id: number, method: string, params = {}) =>
            JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: CURRENT } });
        const { status, stdout } = spawnSync(
            process.execPath,
            [path.resolve(import.meta.dirname, '../src/cli.ts'), 'mcp', '--platform', 'android'],
            {
                encoding: 'utf8',
                timeout: 30_000,
                // No adb anywhere: the tool must still answer, with what is missing.
                env: { HOME: import.meta.dirname, USERPROFILE: import.meta.dirname, PATH: '' },
                input: [
                    request(1, 'tools/list'),
                    'not json',
                    '',
                    request(2, 'tools/call', { name: 'list_pages' }),
                    request(3, 'tools/call', { name: 'read_logs' }),
                    '',
                ].join('\n'),
            },
        );
        const replies = stdout
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));

        assert.equal(status, 0);
        assert.equal(replies.length, 4);
        assert.deepEqual(
            replies[0].result.tools.map((tool: { name: string }) => tool.name),
            ['doctor', 'list_pages', 'read_logs'],
        );
        assert.equal(replies[1].error.code, -32700);
        assert.match(replies[2].result.structuredContent.problem, /adb not found/);
        assert.match(replies[3].result.structuredContent.problem, /adb not found/);
        assert.deepEqual(replies[3].result.structuredContent.entries, []);
    });
});
