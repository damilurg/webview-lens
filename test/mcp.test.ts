import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
    type AgentPhone,
    createDomReader,
    createJsRunner,
    createLogReader,
    createPageHolder,
    createPhoneInspector,
    createReloader,
    createScreenshotter,
    type LogSource,
    type PageSource,
    pagesOf,
} from '../src/cli/commands/mcp.ts';
import { createAndroidDriver } from '../src/node/drivers/android.ts';
import type { Platform } from '../src/node/drivers/types.ts';
import { createMcpHandler, MCP_VERSION, type McpImage } from '../src/node/mcp.ts';
import { UNCOVER_SCRIPT } from '../src/node/screenshot.ts';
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
                required: ['word'],
                run: async (args) => ({ args }),
            },
            {
                name: 'draw',
                description: 'Draws',
                changesPage: true,
                run: async (_args, attach) => {
                    attach({ mimeType: 'image/png', data: 'iVBORw==' });

                    return { value: 1 };
                },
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
            ['good', 'echo', 'draw', 'bad'],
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
            required: ['word'],
            additionalProperties: false,
        });
        assert.deepEqual(await call({ arguments: { word: 'hi' } }), { args: { word: 'hi' } });
        assert.deepEqual(await call({}), { args: {} });
    });

    it('an image goes next to the text, not into the structured result', async () => {
        const result = await ask(server(), 'tools/call', { name: 'draw' });

        assert.deepEqual(result.structuredContent, { value: 1 });
        assert.deepEqual(result.content, [
            { type: 'text', text: '{\n  "value": 1\n}' },
            { type: 'image', mimeType: 'image/png', data: 'iVBORw==' },
        ]);
    });

    it('a tool that changes the page says so: clients ask the person before such a tool', async () => {
        const { tools } = await ask(server(), 'tools/list');

        assert.ok(Array.isArray(tools));
        assert.deepEqual(tools[0].annotations, { readOnlyHint: true });
        assert.deepEqual(tools[2].annotations, { readOnlyHint: false, destructiveHint: true });
    });

    it('a tool that throws is a result the agent can read, not a protocol error', async () => {
        const result = await ask(server(), 'tools/call', { name: 'bad' });

        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /phone is gone/);
    });

    it('an error that names the page loses its address query', async () => {
        const handle = createMcpHandler({
            name: 'test',
            version: '1',
            instructions: '',
            tools: [
                {
                    name: 'connect',
                    description: 'As the iOS driver fails',
                    run: async () => {
                        throw new Error(
                            'iOS page https://a.test/pay?session=SYNTH1#code=SYNTH1 did not answer in 5 s',
                        );
                    },
                },
            ],
        });
        const { content } = await ask(handle, 'tools/call', { name: 'connect' });

        assert.match(JSON.stringify(content), /iOS page https:.*did not answer/);
        assert.doesNotMatch(JSON.stringify(content), /SYNTH/);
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
            { level: 'log', text: '[console.log] {"tokens":{"access":"SYNTH8"},"n":1}' },
            { level: 'log', text: '[console.log] user: token=SYNTH9' },
            { level: 'error', text: '[network] 401 GET /login?ticket=SYNTH6' },
            {
                level: 'error',
                text: String.raw`[console.error] POST /pay 500 {"body":"{\"access_token\":\"SYNTH7\",\"n\":1}"}`,
            },
        ]);
        const result = await reader(async () => page.source)();

        assert.doesNotMatch(JSON.stringify(result), /SYNTH/);
        assert.equal(result.page, 'https://stand.example.test/cabinet');
        assert.deepEqual(
            result.entries.map(({ level }) => level),
            ['info', 'log', 'log', 'log', 'error', 'error', 'log', 'log', 'error', 'error'],
        );
        assert.equal(result.entries[4]?.text, '[network] 401 GET https://api.example.test/x');
        assert.equal(result.entries[6]?.text, '[console.log] {"tokens":[redacted],"n":1}');
        assert.equal(result.entries[7]?.text, '[console.log] user: token=[redacted]');
        assert.equal(result.entries[8]?.text, '[network] 401 GET /login?[redacted]');
        assert.equal(
            result.entries[9]?.text,
            String.raw`[console.error] POST /pay 500 {"body":"{\"access_token\":[redacted],\"n\":1}"}`,
        );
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
        reload: async () => undefined,
        capture: async () => ({ mimeType: 'image/png', data: '' }),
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

const cover = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
        url: 'https://stand.example.test/pay?session=SYNTH1#code=SYNTH1',
        visible: true,
        width: 390,
        height: 700,
        fields: 0,
        frames: 0,
        ...extra,
    });

/** A page that covers itself, gives a picture and says whether the cover held. */
const screenPage = ({
    covered = cover(),
    held = true,
    capture = async () => ({ mimeType: 'image/jpeg', data: 'AAAA' }),
}: {
    covered?: string | 'never';
    held?: boolean;
    capture?: PageSource['capture'];
} = {}) => {
    const { source } = fakePage('https://a.test/');
    const steps: string[] = [];
    let isClosed = false;
    const page: PageSource = {
        ...source,
        close: () => {
            isClosed = true;
            source.close();
        },
        reload: async () => undefined,
        capture: (area) => {
            steps.push(`capture ${area.width}x${area.height}`);

            return capture(area);
        },
        evaluate: async (script) => {
            if (script === UNCOVER_SCRIPT) {
                steps.push('uncover');

                return held;
            }
            steps.push('cover');

            return covered === 'never' ? new Promise(() => undefined) : covered;
        },
    };

    return { page, steps, isClosed: () => isClosed };
};

const shoot = async (...opened: (PageSource | string)[]) => {
    const images: McpImage[] = [];
    const pages = createPageHolder(async () => opened.shift() ?? 'no page');
    const take = createScreenshotter({ pages, timeoutMs: 20, maxImage: 100 });

    return { result: await take({}, (image) => images.push(image)), images, pages };
};

describe('screenshot', () => {
    it('covers what the user typed, takes the picture, uncovers; the address has no query', async () => {
        const { page, steps } = screenPage({ covered: cover({ fields: 2, frames: 1 }) });
        const { result, images } = await shoot(page);

        assert.deepEqual(steps, ['cover', 'capture 390x700', 'uncover']);
        assert.deepEqual(images, [{ mimeType: 'image/jpeg', data: 'AAAA' }]);
        assert.deepEqual(result, {
            page: 'https://stand.example.test/pay',
            viewport: { width: 390, height: 700 },
            coveredFields: 2,
            hiddenFrames: 1,
        });
    });

    it('no picture leaves when the page changed under the cover', async () => {
        const { result, images } = await shoot(screenPage({ held: false }).page);

        assert.deepEqual(images, []);
        assert.equal(result.page, null);
        assert.match(result.problem ?? '', /changed/);
    });

    it('a failed picture still takes the cover off, and the agent sees why', async () => {
        const { page, steps } = screenPage({
            capture: async () => {
                throw new Error('Unable to capture screenshot');
            },
        });

        await assert.rejects(shoot(page), /Unable to capture/);
        assert.equal(steps.at(-1), 'uncover');
    });

    it('a page that never draws: a problem in time, uncovered, and the connection let go', async () => {
        const { page, steps, isClosed } = screenPage({
            capture: () => new Promise(() => undefined),
        });
        const { result, images, pages } = await shoot(page);

        assert.match(result.problem ?? '', /did not draw/);
        assert.deepEqual(images, []);
        assert.equal(steps.at(-1), 'uncover');
        assert.equal(isClosed(), true);
        assert.equal(pages.isOpen(), false);
    });

    it('a page behind another screen is not pictured', async () => {
        const hidden = screenPage({ covered: cover({ visible: false }) });
        const { result, images } = await shoot(hidden.page);

        assert.match(result.problem ?? '', /not on the screen/);
        assert.deepEqual(images, []);
        assert.deepEqual(hidden.steps, ['cover']);
    });

    it('no page, a silent page: the problem', async () => {
        assert.equal((await shoot('screen locked')).result.problem, 'screen locked');
        assert.match(
            (await shoot(screenPage({ covered: 'never' }).page)).result.problem ?? '',
            /did not answer/,
        );
    });

    it('a picture too large for an agent is not sent', async () => {
        const { page } = screenPage({
            capture: async () => ({ mimeType: 'image/png', data: 'A'.repeat(101) }),
        });
        const { result, images } = await shoot(page);

        assert.match(result.problem ?? '', /too large/);
        assert.deepEqual(images, []);
    });

    it('one open connection may be to a page the app left: the one on screen is pictured', async () => {
        const left = screenPage({ covered: cover({ visible: false }) });
        const current = screenPage({ covered: cover({ url: 'https://a.test/two' }) });
        const opened = [left.page, current.page];
        const pages = createPageHolder(async () => opened.shift() ?? 'no page');

        await pages.open();

        const result = await createScreenshotter({ pages })({}, () => undefined);

        assert.equal(result.page, 'https://a.test/two');
        assert.equal(left.isClosed(), true);
    });
});

/** A page whose document is replaced `after` polls of its state once it is told to reload. */
const reloadable = ({
    url = 'https://a.test/?t=SYNTH',
    startedAt = 1,
    after = 2,
    visible = true,
    onReload,
}: {
    url?: string;
    startedAt?: number;
    after?: number;
    visible?: boolean;
    onReload?: () => Promise<void>;
} = {}) => {
    const { source, close } = fakePage(url);
    let reloads = 0;
    let polls = 0;
    const page: PageSource = {
        ...source,
        capture: async () => ({ mimeType: 'image/png', data: '' }),
        reload: async () => {
            reloads += 1;
            await onReload?.();
        },
        evaluate: async () => {
            if (reloads > 0) polls += 1;

            const isNew = polls >= after;

            return JSON.stringify({
                url,
                visible,
                startedAt: isNew ? startedAt + 100 : startedAt,
                // The new document first answers while it is still loading.
                ready: !isNew || polls > after,
            });
        },
    };

    return { page, close, reloads: () => reloads };
};

const reloader = (...opened: (PageSource | string)[]) => {
    const pages = createPageHolder(async () => opened.shift() ?? 'no page');
    const reload = createReloader({
        pages,
        timeoutMs: 200,
        answerMs: 20,
        pollMs: 1,
        now: () => 0,
    });

    return { pages, reload };
};

const RELOADED_AT = '1970-01-01T00:00:00.000Z';

describe('reload', () => {
    it('answers once the new document has loaded, on the same connection', async () => {
        const { page, reloads } = reloadable();
        const { pages, reload } = reloader(page);

        assert.deepEqual(await reload(), { page: 'https://a.test/', reloadedAt: RELOADED_AT });
        assert.equal(reloads(), 1);
        assert.equal(await pages.open(), page);
    });

    it('a connection the reload cut is made again, like read_logs after an app restart', async () => {
        const first = reloadable({
            onReload: async () => {
                first.close();
                throw new Error('DevTools connection closed');
            },
        });
        const second = reloadable({ url: 'https://a.test/two', startedAt: 500 });
        // Right after the reload the page list may still be empty.
        const { pages, reload } = reloader(first.page, 'no page yet', second.page);

        assert.equal((await reload()).page, 'https://a.test/two');
        assert.equal(second.reloads(), 0);
        assert.equal(await pages.open(), second.page);
    });

    it('a page that stays as it was: a problem, once, without a second reload', async () => {
        const { page, reloads } = reloadable({ after: Infinity });
        const result = await reloader(page).reload();

        assert.equal(result.page, null);
        assert.match(result.problem ?? '', /did not reload/);
        assert.equal(reloads(), 1);
    });

    it('a page that is still loading when the time is up is named, and marked', async () => {
        const { page } = reloadable();
        const loading: PageSource = {
            ...page,
            evaluate: async (script) =>
                String(await page.evaluate(script)).replace('"ready":true', '"ready":false'),
        };

        assert.deepEqual(await reloader(loading).reload(), {
            page: 'https://a.test/',
            reloadedAt: RELOADED_AT,
            loading: true,
        });
    });

    it('a page that went silent is let go, so that the next call connects again', async () => {
        const { page, reloads } = reloadable();
        const silent: PageSource = {
            ...page,
            evaluate: (script) =>
                reloads() > 0 ? new Promise(() => undefined) : page.evaluate(script),
        };
        const { pages, reload } = reloader(silent);

        assert.match((await reload()).problem ?? '', /did not reload/);
        assert.equal(pages.isOpen(), false);
    });

    it('a refused reload is an error at once, not a wait', async () => {
        const { page } = reloadable({
            onReload: async () => {
                throw new Error("'Page' domain was not found");
            },
        });

        await assert.rejects(reloader(page).reload(), /'Page' domain was not found/);
    });

    it('a page behind another screen is not reloaded', async () => {
        const { page, reloads } = reloadable({ visible: false });

        assert.match((await reloader(page).reload()).problem ?? '', /not on the screen/);
        assert.equal(reloads(), 0);
    });

    it('no page: the problem', async () => {
        assert.deepEqual(await reloader('screen locked').reload(), {
            page: null,
            problem: 'screen locked',
        });
    });

    it('read_logs goes on over the same connection', async () => {
        const { page } = reloadable();
        const { pages, reload } = reloader(page);
        const readLogs = createLogReader({ open: pages.open, settleMs: 0 });

        await readLogs();
        await reload();
        assert.deepEqual((await readLogs()).entries, []);
    });
});

/** A page on screen that answers `answer` to the code, after the look at its state. */
const jsPage = (
    answer: () => Promise<unknown>,
    { visible = true, url = 'https://stand.example.test/pay?session=SYNTH1' } = {},
) => {
    const { source, close } = fakePage(url);
    const scripts: string[] = [];
    const page: PageSource = {
        ...source,
        reload: async () => undefined,
        capture: async () => ({ mimeType: 'image/png', data: '' }),
        evaluate: async (script, options) => {
            if (!options?.awaitPromise) {
                return JSON.stringify({ url, visible, startedAt: 1, ready: true });
            }
            scripts.push(script);

            return answer();
        },
    };

    return { page, close, scripts };
};

const gives = (value: unknown) => async () => JSON.stringify({ value });

const jsRunner = (...opened: (PageSource | string)[]) => {
    const pages = createPageHolder(async () => opened.shift() ?? 'no page');

    return {
        pages,
        run: createJsRunner({ pages, timeoutMs: 20, answerMs: 20, maxLength: 100 }),
    };
};

describe('run_js', () => {
    it('runs the code once on the page on screen and gives its value', async () => {
        const { page, scripts } = jsPage(gives({ items: 3 }));

        assert.deepEqual(await jsRunner(page).run({ code: ' store.getState() ' }), {
            page: 'https://stand.example.test/pay',
            value: { items: 3 },
        });
        assert.equal(scripts.length, 1);
        assert.ok(scripts[0]?.includes('store.getState()'));
    });

    it('the result goes through the same cut as read_logs and read_dom', async () => {
        const result = await jsRunner(
            jsPage(
                gives({
                    token: 'SYNTH2',
                    href: 'https://a.test/?code=SYNTH3',
                    header: 'Bearer SYNTH4',
                    saved: '{"refresh_token":"SYNTH5"}',
                }),
            ).page,
        ).run({ code: 'state' });

        assert.doesNotMatch(JSON.stringify(result), /SYNTH/);
    });

    it('a text with JSON inside JSON loses its token too', async () => {
        const text = String.raw`saved {"user":"{\"refresh_token\":\"SYNTH2\",\"n\":1}"}`;
        const { value } = await jsRunner(jsPage(gives(text)).page).run({ code: 'state' });

        assert.equal(value, String.raw`saved {"user":"{\"refresh_token\":[redacted],\"n\":1}"}`);
    });

    it('one word from code that names a secret is that secret; a sentence is not', async () => {
        const ask = async (code: string, value: unknown) =>
            (await jsRunner(jsPage(gives(value)).page).run({ code })).value;

        assert.equal(await ask('localStorage.getItem("token")', 'SYNTH2'), '[redacted]');
        assert.equal(await ask('document.querySelector("#pan").value', '7797 7977'), '[redacted]');
        assert.equal(await ask('document.cookie', 'a=SYNTH3'), '[redacted]');
        assert.equal(await ask('document.cookie', ''), '');
        assert.equal(await ask('Boolean(localStorage.token)', true), true);
        assert.equal(await ask('tokenError.textContent', 'Wrong code, again'), 'Wrong code, again');
        assert.equal(await ask('document.title', 'Pay'), 'Pay');
    });

    it('no value for undefined; what the code threw is an error without secrets', async () => {
        const nothing = await jsRunner(jsPage(async () => '{}').page).run({ code: 'undefined' });
        const thrown = await jsRunner(
            jsPage(async () => JSON.stringify({ error: 'Error: GET /in?ticket=SYNTH2 failed' }))
                .page,
        ).run({ code: 'load()' });

        assert.deepEqual(nothing, { page: 'https://stand.example.test/pay' });
        assert.deepEqual(thrown, {
            page: 'https://stand.example.test/pay',
            error: 'Error: GET /in?[redacted] failed',
        });
    });

    it('a long result is cut after its secrets, a huge one is refused', async () => {
        const long = await jsRunner(
            jsPage(gives(['x '.repeat(40), { token: 'SYNTH2' }, 'y '.repeat(40)])).page,
        ).run({ code: 'list' });
        const huge = await jsRunner(jsPage(async () => '{"tooLarge":true}').page).run({
            code: 'window',
        });

        assert.equal(typeof long.value, 'string');
        assert.match(String(long.value), /^\["x x .*more characters\)$/);
        assert.doesNotMatch(String(long.value), /SYNTH/);
        assert.ok(String(long.value).length < 140);
        assert.match(huge.problem ?? '', /too large/);
    });

    it('code that is missing or does not parse never reaches the page', async () => {
        const { page, scripts } = jsPage(gives(1));
        const { run, pages } = jsRunner(page);

        await assert.rejects(run({}), /code/);
        await assert.rejects(run({ code: ' ; ' }), /code/);
        await assert.rejects(run({ code: 5 }), /code/);
        await assert.rejects(run({ code: 'a b' }), /does not parse/);
        assert.equal(scripts.length, 0);
        assert.equal(pages.isOpen(), false);
    });

    it('code that does not finish: a problem in time, and it is not run again', async () => {
        const { page, scripts } = jsPage(() => new Promise(() => undefined));
        const result = await jsRunner(page).run({ code: 'new Promise(() => {})' });

        assert.match(result.problem ?? '', /did not finish/);
        assert.equal(result.page, 'https://stand.example.test/pay');
        assert.equal(scripts.length, 1);
    });

    it('a page that left before the answer: the agent is told that the code may have run', async () => {
        for (const answer of [
            async () => undefined,
            async () => {
                throw new Error('Promise was collected');
            },
        ]) {
            const { page, scripts } = jsPage(answer);
            const result = await jsRunner(page).run({ code: 'form.submit()' });

            assert.match(result.problem ?? '', /may have run/);
            assert.equal(scripts.length, 1);
        }
    });

    it('a page behind another screen is left alone; the one on screen gets the code', async () => {
        const hidden = jsPage(gives(1), { visible: false });
        const left = jsPage(gives(1), { visible: false });
        const current = jsPage(gives(2), { url: 'https://a.test/two' });
        const { pages, run } = jsRunner(left.page, current.page);

        assert.match(
            (await jsRunner(hidden.page).run({ code: '1' })).problem ?? '',
            /not on the screen/,
        );
        await pages.open();
        assert.deepEqual(await run({ code: '1' }), { page: 'https://a.test/two', value: 2 });
        assert.equal(hidden.scripts.length + left.scripts.length, 0);
    });

    it('no page: the problem', async () => {
        assert.deepEqual(await jsRunner('screen locked').run({ code: '1' }), {
            page: null,
            problem: 'screen locked',
        });
    });
});

describe('mcp: which phone', () => {
    const phone = (platform: Platform, urls: string[]): AgentPhone => ({
        driver: { ...createAndroidDriver(), platform },
        report: async () => ({
            platform,
            checks: [],
            targets: urls.map((url) => ({
                id: url,
                platform,
                type: 'page',
                url,
                title: '',
                debuggerUrl: '',
            })),
        }),
    });

    it('is chosen anew until one has shown its pages; then it stays, an iPhone does not take its place', async () => {
        const android = ['https://app.test/'];
        const offers = [
            phone('ios', []),
            phone('android', android),
            phone('ios', ['https://b.test/']),
        ];
        const inspect = createPhoneInspector(
            async () => offers.shift() ?? assert.fail('chosen again'),
        );

        assert.equal((await inspect()).driver.platform, 'ios');
        assert.equal((await inspect()).driver.platform, 'android');
        // Unplugged: no pages, and no other phone.
        android.length = 0;
        for (const { driver, report } of [await inspect(), await inspect()]) {
            assert.equal(driver.platform, 'android');
            assert.equal(report.platform, 'android');
        }
        assert.equal(offers.length, 1);
    });
});

/** `webview-lens mcp` as a process without adb anywhere: tools must still answer, with what is missing. */
const mcpArgs = (flags: readonly string[]) => [
    path.resolve(import.meta.dirname, '../src/cli.ts'),
    'mcp',
    '--platform',
    'android',
    ...flags,
];
const MCP_PROCESS = {
    timeout: 30_000,
    env: { HOME: import.meta.dirname, USERPROFILE: import.meta.dirname, PATH: '' },
};
const startMcp = (flags: readonly string[]) => spawn(process.execPath, mcpArgs(flags), MCP_PROCESS);
const runMcp = (flags: readonly string[], lines: readonly string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, mcpArgs(flags), {
        ...MCP_PROCESS,
        encoding: 'utf8',
        input: [...lines, ''].join('\n'),
    });
    const replies = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));

    return { status, replies, stderr };
};
const request = (id: number, method: string, params = {}) =>
    JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: CURRENT } });

describe('webview-lens mcp as a process', () => {
    it('stdout is protocol messages only, and it exits when stdin closes', () => {
        const { status, replies } = runMcp(
            [],
            [
                request(1, 'tools/list'),
                'not json',
                '',
                request(2, 'tools/call', { name: 'list_pages' }),
                request(3, 'tools/call', { name: 'read_logs' }),
                request(4, 'tools/call', { name: 'read_dom', arguments: { selector: 'p' } }),
                request(5, 'tools/call', { name: 'screenshot' }),
                request(6, 'tools/call', { name: 'reload' }),
            ],
        );

        assert.equal(status, 0);
        assert.equal(replies.length, 7);
        assert.deepEqual(
            replies[0].result.tools.map((tool: { name: string }) => tool.name),
            ['doctor', 'list_pages', 'read_logs', 'read_dom', 'screenshot', 'reload'],
        );
        assert.equal(replies[1].error.code, -32700);
        assert.match(replies[2].result.structuredContent.problem, /adb not found/);
        assert.match(replies[3].result.structuredContent.problem, /adb not found/);
        assert.deepEqual(replies[3].result.structuredContent.entries, []);
        for (const reply of replies.slice(4)) {
            assert.match(reply.result.structuredContent.problem, /adb not found/);
            assert.equal(reply.result.content.length, 1);
        }
    });

    /** The agent goes away in the way `leave` does it, after the first answer. */
    const leftBy = async (
        leave: (server: ReturnType<typeof startMcp>) => void,
        flags: readonly string[] = [],
    ) => {
        const server = startMcp(flags);
        const errors: Buffer[] = [];

        // The server may be gone before it has read everything.
        server.stdin.on('error', () => undefined);
        server.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
        server.stdin.write(`${request(1, 'tools/list')}\n`);
        await once(server.stdout, 'data');
        leave(server);

        const [code, signal] = await once(server, 'exit');

        return { code, signal, stderr: Buffer.concat(errors).toString() };
    };

    it('the agent closes every pipe: it ends with 0 and prints nothing', async () => {
        const quiet = { code: 0, signal: null, stderr: '' };

        assert.deepEqual(
            await leftBy(({ stdin, stdout }) => {
                stdout.destroy();
                stdin.end();
            }),
            quiet,
            'nothing asked',
        );
        assert.deepEqual(
            await leftBy(({ stdin, stdout }) => {
                stdin.end(`${request(2, 'tools/call', { name: 'doctor' })}\n`);
                stdout.destroy();
            }),
            quiet,
            'an answer under way',
        );
        assert.deepEqual(
            await leftBy(({ stdin, stdout }) => {
                // More than a pipe holds, and nobody reads it.
                stdout.pause();
                stdin.write(`${request(2, 'tools/list')}\n`.repeat(500));
                setTimeout(() => {
                    stdout.destroy();
                    stdin.end();
                }, 300);
            }),
            quiet,
            'answers that were not read',
        );
    });

    it('the agent stops reading and leaves stdin open: it does not stay behind', async () => {
        assert.deepEqual(
            await leftBy(({ stdin, stdout }) => {
                stdout.destroy();
                stdin.write(`${request(2, 'tools/list')}\n`);
            }),
            { code: 0, signal: null, stderr: '' },
        );
    });

    it('nobody reads stderr: the tools go on answering', async () => {
        const server = startMcp(['--allow-js']);

        server.stderr.destroy();
        server.stdin.end(`${request(1, 'tools/list')}\n${request(2, 'tools/list')}\n`);

        const [chunks, [code]] = await Promise.all([server.stdout.toArray(), once(server, 'exit')]);

        assert.equal(Buffer.concat(chunks).toString().trim().split('\n').length, 2);
        assert.equal(code, 0);
    });

    it(
        'an answer that cannot be written for another reason is still an error',
        { skip: !fs.existsSync('/dev/full') },
        () => {
            const full = fs.openSync('/dev/full', 'w');
            const { status, stderr } = spawnSync(process.execPath, mcpArgs([]), {
                ...MCP_PROCESS,
                encoding: 'utf8',
                input: `${request(1, 'tools/list')}\n`,
                stdio: ['pipe', full, 'pipe'],
            });

            fs.closeSync(full);
            assert.equal(status, 1);
            assert.match(stderr, /ENOSPC/);
        },
    );

    it('without --allow-js there is no tool that runs code', () => {
        const { replies } = runMcp(
            [],
            [
                request(1, 'server/discover'),
                request(2, 'tools/call', { name: 'run_js', arguments: { code: '1' } }),
            ],
        );

        assert.doesNotMatch(replies[0].result.instructions, /run_js/);
        assert.equal(replies[1].error.code, -32602);
        assert.match(replies[1].error.message, /Unknown tool: run_js/);
    });

    it('--allow-js adds run_js, marked as a tool that changes the page, and says so on stderr', () => {
        const { replies, stderr } = runMcp(
            ['--allow-js'],
            [
                request(1, 'tools/list'),
                request(2, 'server/discover'),
                request(3, 'tools/call', { name: 'run_js', arguments: { code: '1' } }),
                request(4, 'tools/call', { name: 'run_js' }),
            ],
        );
        const tool = replies[0].result.tools.at(-1);

        assert.equal(replies[0].result.tools.length, 7);
        assert.equal(tool.name, 'run_js');
        assert.deepEqual(tool.inputSchema.required, ['code']);
        assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true });
        assert.match(replies[1].result.instructions, /run_js/);
        assert.match(replies[2].result.structuredContent.problem, /adb not found/);
        assert.equal(replies[3].result.isError, true);
        assert.match(stderr, /--allow-js/);
    });
});
