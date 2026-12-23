// `webview-lens mcp`: the phone's WebView for a coding agent, as an MCP server on stdin and stdout.
// stdout carries only protocol messages, one per line; everything else goes to stderr.

import readline from 'node:readline';

import { createMcpHandler, mcpParseError } from '../../node/mcp.ts';
import { readJson } from '../../shared/decode.ts';
import type { CliContext } from '../context.ts';
import { doctorJson, type DoctorJson } from '../json.ts';
import { terminal } from '../output.ts';
import { ensureIosProxy, installedVersion, releaseForwardsOnExit } from '../runtime.ts';

const INSTRUCTIONS =
    'The web page inside a mobile app, on a real phone. Call list_pages first; when it names a problem, call doctor and tell the user what to do on the phone.';

/** What list_pages answers: the pages, and the first failed check when there are none. */
export const pagesOf = ({ platform, checks, targets }: DoctorJson) => {
    const problem = targets.length === 0 ? checks.find((check) => !check.ok)?.message : undefined;

    return { platform, pages: targets, ...(problem !== undefined ? { problem } : {}) };
};

export const mcp = async (ctx: CliContext): Promise<void> => {
    releaseForwardsOnExit();

    const inspect = async (): Promise<DoctorJson> => {
        const driver = await ctx.selectDriver();
        const port = ctx.portFor(driver.platform);

        if (driver.platform === 'ios') await ensureIosProxy(ctx.progress);

        return doctorJson(await driver.doctor({ ...(port ? { port } : {}), ...ctx.targetOptions }));
    };
    const handle = createMcpHandler({
        name: 'webview-lens',
        version: installedVersion() ?? 'unknown',
        instructions: INSTRUCTIONS,
        tools: [
            {
                name: 'doctor',
                description:
                    'Checks everything between this computer and the WebView (adb or usbmuxd, the phone, its screen lock, debuggable WebViews). `ok: false` with the failed check says what to fix.',
                run: inspect,
            },
            {
                name: 'list_pages',
                description:
                    'Lists the web pages open in the WebViews of the app on the phone: id, type and address without the query string.',
                run: async () => pagesOf(await inspect()),
            },
        ],
    });

    // One at a time: the tools share the phone and its port forward.
    for await (const line of readline.createInterface({ input: process.stdin })) {
        if (!line.trim()) continue;

        const parsed = readJson(line);
        const reply = parsed.ok ? await handle(parsed.value) : mcpParseError();

        if (reply) terminal.line(JSON.stringify(reply));
    }

    // The client closed stdin. Exit now: a proxy started for iOS would keep the process alive.
    await terminal.flush();
    process.exit(0);
};
