import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';

import { pagesOf } from '../src/cli/commands/mcp.ts';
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
                    '',
                ].join('\n'),
            },
        );
        const replies = stdout
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));

        assert.equal(status, 0);
        assert.equal(replies.length, 3);
        assert.deepEqual(
            replies[0].result.tools.map((tool: { name: string }) => tool.name),
            ['doctor', 'list_pages'],
        );
        assert.equal(replies[1].error.code, -32700);
        assert.match(replies[2].result.structuredContent.problem, /adb not found/);
    });
});
