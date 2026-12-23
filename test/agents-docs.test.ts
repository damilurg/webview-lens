import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parseCliArgs } from '../src/cli/context.ts';
import { list, rec, str } from '../src/shared/decode.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const GUIDES = ['docs/agents.md', 'docs/ru/agents.md'];

const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** The fenced blocks of a language, in order. */
const blocks = (markdown: string, language: string): string[] =>
    [...markdown.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)]
        .filter(([, fence]) => fence === language)
        .map(([, , body = '']) => body);

/** The words after `webview-lens` must be the command `mcp` with flags the CLI knows. */
const assertServerArgs = (args: readonly string[]): void => {
    const [bin, ...rest] = args;

    assert.equal(bin, 'webview-lens');
    // parseArgs is strict: an unknown flag throws.
    assert.deepEqual(parseCliArgs(rest).positionals, ['mcp']);
};

/** Every tool of the server, `run_js` included. */
const listTools = (): string[] => {
    const { stdout } = spawnSync(
        process.execPath,
        [path.join(ROOT, 'src/cli.ts'), 'mcp', '--allow-js'],
        {
            encoding: 'utf8',
            timeout: 30_000,
            input: [
                {
                    id: 1,
                    method: 'initialize',
                    params: {
                        protocolVersion: '2025-06-18',
                        capabilities: {},
                        clientInfo: { name: 'test' },
                    },
                },
                { id: 2, method: 'tools/list' },
            ]
                .map((message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
                .join(''),
        },
    );
    const [, list] = stdout.trim().split('\n');

    return JSON.parse(list ?? '').result.tools.map((tool: { name: string }) => tool.name);
};

for (const guide of GUIDES) {
    describe(`the settings shown in ${guide}`, () => {
        const markdown = read(guide);

        it('mcpServers: valid JSON that starts this server', () => {
            const parsed = blocks(markdown, 'json').map((block) =>
                // The guide shows one line of the settings on its own, too: "args": […].
                rec(JSON.parse(block.startsWith('{') ? block : `{${block}}`)),
            );
            const configs = parsed
                .map((settings) => rec(settings?.mcpServers))
                .filter((servers) => servers !== undefined);
            const lines = parsed
                .map((settings) => list(str)(settings?.args))
                .filter((args) => args !== undefined);

            // One for Claude Code, one for Cursor.
            assert.equal(configs.length, 2);
            for (const servers of configs) {
                const server = rec(servers['webview-lens']);

                assert.equal(str(server?.type), 'stdio');
                assert.equal(str(server?.command), 'npx');
                assertServerArgs(list(str)(server?.args) ?? []);
            }
            assert.deepEqual(lines, [['webview-lens', 'mcp', '--allow-js']]);
            for (const args of lines) assertServerArgs(args);
        });

        it('config.toml: the table, the command and its arguments', () => {
            const [toml = '', ...others] = blocks(markdown, 'toml');

            assert.equal(others.length, 0);
            assert.match(toml, /^\[mcp_servers\.webview-lens\]$/m);
            assert.match(toml, /^command = "npx"$/m);
            // A TOML array of plain strings reads as JSON.
            assertServerArgs(JSON.parse(/^args = (\[.*\])$/m.exec(toml)?.[1] ?? '[]'));
        });

        it('the add commands pass this server after --', () => {
            const added = [...markdown.matchAll(/^(\w+) mcp add webview-lens -- npx (.+)$/gm)];

            assert.deepEqual(
                added.map(([, agent]) => agent),
                ['claude', 'codex'],
            );
            for (const [, , command = ''] of added) assertServerArgs(command.split(' '));
        });

        it('names the tools the server has', () => {
            const tools = listTools();
            const permitted = [...markdown.matchAll(/mcp__webview-lens__(\w+)/g)].map(
                ([, tool]) => tool,
            );

            assert.deepEqual(permitted, ['reload', 'run_js']);
            for (const tool of [...permitted, ...tools]) {
                assert.ok(tool && tools.includes(tool), `${tool} is not a tool of the server`);
                assert.ok(markdown.includes(`\`${tool}\``), `${tool} is not described`);
            }
        });
    });
}

it('the English and the Russian guide show the same settings and commands', () => {
    const [english = '', russian = ''] = GUIDES.map(read);

    for (const language of ['json', 'toml', 'bash']) {
        assert.deepEqual(blocks(russian, language), blocks(english, language));
    }
});
