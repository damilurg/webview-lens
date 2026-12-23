import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
    createDomReader,
    createLogReader,
    createPageHolder,
    type LogSource,
    type PageSource,
    pagesOf,
} from '../src/cli/commands/mcp.ts';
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
                name: 'echo',
                description: 'Repeats',
                input: { word: { type: 'string', description: 'What to repeat' } },
                run: async (args) => ({ args }),
            },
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
            ['good', 'echo', 'bad'],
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
    it('a tool with input lists it in its schema and gets the arguments; none is an empty object', async () => {
        const { tools } = await ask(server(), 'tools/list');
        const call = async (params: Record<string, unknown>) =>
            (await ask(server(), 'tools/call', { name: 'echo', ...params })).structuredContent;

        assert.ok(Array.isArray(tools));
        assert.deepEqual(tools[0].inputSchema, { type: 'object', additionalProperties: false });
        assert.deepEqual(tools[1].inputSchema, {
            type: 'object',
            properties: { word: { type: 'string', description: 'What to repeat' } },
            additionalProperties: false,
        });
        assert.deepEqual(await call({ arguments: { word: 'hi' } }), { args: { word: 'hi' } });
        assert.deepEqual(await call({}), { args: {} });
    });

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
            { level: 'error', text: '[network] 401 GET /login?ticket=SYNTH6' },
        ]);
        const result = await reader(async () => page.source)();

        assert.doesNotMatch(JSON.stringify(result), /SYNTH/);
        assert.equal(result.page, 'https://stand.example.test/cabinet');
        assert.deepEqual(
            result.entries.map(({ level }) => level),
            ['info', 'log', 'log', 'log', 'error', 'error', 'error'],
        );
        assert.equal(result.entries[4]?.text, '[network] 401 GET https://api.example.test/x');
        assert.equal(result.entries[6]?.text, '[network] 401 GET /login?[redacted]');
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

/** A page whose script answers are `answers`, one per call (the last one repeats). */
const domPage = (answers: readonly unknown[], url = 'https://a.test/') => {
    const { source, close } = fakePage(url);
    const scripts: string[] = [];
    const page: PageSource = {
        ...source,
        evaluate: async (script) => {
            scripts.push(script);

            const answer = answers[Math.min(scripts.length, answers.length) - 1];

            // A hidden WebView on iOS never answers.
            return answer === 'never' ? new Promise(() => undefined) : answer;
        },
    };

    return { page, close, scripts };
};

const answer = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
        url: 'https://stand.example.test/pay?session=SYNTH1#code=SYNTH1',
        visible: true,
        matches: 1,
        total: 2,
        nodes: [
            { depth: 0, tag: 'form', attributes: [['data-token', 'SYNTH2']] },
            { depth: 1, tag: 'input', attributes: [['value', 'SYNTH3']] },
        ],
        ...extra,
    });

const domReader = (...opened: (PageSource | string)[]) => {
    const pages = createPageHolder(async () => opened.shift() ?? 'no page');

    return { pages, read: createDomReader({ pages, timeoutMs: 20 }) };
};

describe('read_dom', () => {
    it('sends the elements without a value, token or address query', async () => {
        const result = await domReader(domPage([answer()]).page).read({});

        assert.doesNotMatch(JSON.stringify(result), /SYNTH/);
        assert.deepEqual(result, {
            page: 'https://stand.example.test/pay',
            html: '<form data-token="[redacted]">\n  <input value="[redacted]">',
        });
    });

    it('says how much of the page is missing, and how many elements match', async () => {
        const result = await domReader(domPage([answer({ total: 9, matches: 3 })]).page).read({
            selector: 'form',
        });

        assert.equal(result.matches, 3);
        assert.equal(result.omitted, 7);
    });

    it('passes the selector to the page; a match by attribute value is refused before it', async () => {
        const { page, scripts } = domPage([answer()]);
        const { read } = domReader(page);

        await read({ selector: ' #pay ' });
        assert.ok(scripts[0]?.includes('"#pay"'));
        await assert.rejects(read({ selector: 'input[value^="a"]' }), /attribute value/);
        await assert.rejects(read({ selector: 5 }), /selector/);
        assert.equal(scripts.length, 1);
    });

    it('no page, no match, a wrong selector, a strange answer: a problem, not an empty page', async () => {
        assert.deepEqual(await domReader('screen locked').read({}), {
            page: null,
            html: '',
            problem: 'screen locked',
        });

        const none = domPage([answer({ matches: 0, total: 0, nodes: [] })]).page;
        const wrong = domPage([JSON.stringify({ error: 'not a valid selector' })]).page;

        assert.match((await domReader(none).read({ selector: '#x' })).problem ?? '', /No element/);
        assert.match(
            (await domReader(wrong).read({ selector: '#x' })).problem ?? '',
            /not a valid/,
        );
        assert.match((await domReader(domPage([5]).page).read({})).problem ?? '', /did not answer/);
    });

    it('a page left behind another screen, or silent, is swapped for the one on screen', async () => {
        for (const stale of [answer({ visible: false }), 'never']) {
            const first = domPage([answer(), stale]);
            const second = domPage([answer({ url: 'https://a.test/two' })]);
            const { read } = domReader(first.page, second.page);

            await read({});
            assert.equal((await read({})).page, 'https://a.test/two');
        }
    });

    it('a hidden page is still read when it is the only one, and marked', async () => {
        const result = await domReader(domPage([answer({ visible: false })]).page).read({});

        assert.equal(result.hidden, true);
        assert.match(result.html, /<form/);
    });

    it('shares one connection with read_logs: on iOS a page takes one inspector at a time', async () => {
        let opened = 0;
        const { page, close } = domPage([answer()]);
        const pages = createPageHolder(async () => {
            opened += 1;

            return page;
        });
        const readDom = createDomReader({ pages, timeoutMs: 20 });
        const readLogs = createLogReader({ open: pages.open, settleMs: 0 });

        await readLogs();
        await readDom({});
        await readDom({});
        assert.equal(opened, 1);

        close();
        await Promise.resolve();
        await readDom({});
        assert.equal(opened, 2);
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
                    request(4, 'tools/call', { name: 'read_dom', arguments: { selector: 'p' } }),
                    '',
                ].join('\n'),
            },
        );
        const replies = stdout
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));

        assert.equal(status, 0);
        assert.equal(replies.length, 5);
        assert.deepEqual(
            replies[0].result.tools.map((tool: { name: string }) => tool.name),
            ['doctor', 'list_pages', 'read_logs', 'read_dom'],
        );
        assert.equal(replies[1].error.code, -32700);
        assert.match(replies[2].result.structuredContent.problem, /adb not found/);
        assert.match(replies[3].result.structuredContent.problem, /adb not found/);
        assert.deepEqual(replies[3].result.structuredContent.entries, []);
        assert.match(replies[4].result.structuredContent.problem, /adb not found/);
    });
});
