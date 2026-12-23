// `webview-lens mcp`: the phone's WebView for a coding agent, as an MCP server on stdin and stdout.
// stdout carries only protocol messages, one per line; everything else goes to stderr.

import readline from 'node:readline';

import type { InspectableTarget } from '../../node/drivers/types.ts';
import { pickVisibleTarget } from '../../node/drivers/visible-target.ts';
import { createMcpHandler, mcpParseError } from '../../node/mcp.ts';
import { redactSecrets, withoutSecrets } from '../../node/redact.ts';
import { readJson } from '../../shared/decode.ts';
import { isHttpUrl, sleep } from '../../shared/utils.ts';
import type { CliContext } from '../context.ts';
import { doctorJson, type DoctorJson } from '../json.ts';
import { terminal } from '../output.ts';
import { ensureIosProxy, installedVersion, releaseForwardsOnExit } from '../runtime.ts';

const INSTRUCTIONS =
    'The web page inside a mobile app, on a real phone. Call list_pages first; when it names a problem, call doctor and tell the user what to do on the phone. read_logs shows the page console, uncaught exceptions and failed requests; call it again after a change to see what is new.';

const NO_PAGE =
    'No web page is open in the WebView of the app. Open the screen with it on the phone.';

/** What list_pages answers: the pages, and the first failed check when there are none. */
export const pagesOf = ({ platform, checks, targets }: DoctorJson) => {
    const problem = targets.length === 0 ? checks.find((check) => !check.ok)?.message : undefined;

    return { platform, pages: targets, ...(problem !== undefined ? { problem } : {}) };
};

/** A page whose console, exceptions and failed requests can be read. */
export interface LogSource {
    url: string;
    /** Starts sending the page's lines (as `attachTelemetry` formats them) to `sink`. */
    attach(sink: { log(line: string): void; error(line: string): void }): Promise<void>;
    close(): void;
    readonly closed: Promise<void>;
}

export interface LogEntry {
    /** When it arrived, by this computer's clock. */
    at: string;
    /** `info` is webview-lens itself: which page it reads, that the page closed. */
    level: 'info' | 'log' | 'error';
    text: string;
}

export interface ReadLogsResult {
    /** The page read, without its query and fragment; `null` when there is none. */
    page: string | null;
    entries: LogEntry[];
    /** Lines lost to a burst since the previous call (only the newest `limit` are kept). */
    dropped?: number;
    problem?: string;
}

export interface LogReaderOptions {
    /** The page to read, or what keeps it from being read. */
    open: () => Promise<LogSource | string>;
    /** Lines kept between two calls. */
    limit?: number;
    /** Characters kept of one line (a logged object can be huge). */
    maxLength?: number;
    /** Wait after attaching: the page resends its console history then. */
    settleMs?: number;
    now?: () => number;
}

/**
 * read_logs: attaches to the page on the first call and keeps reading it in the background; every
 * call returns, with secrets cut, what arrived since the previous one. When the page closes (an app
 * restart), the next call attaches to the page open then.
 */
export const createLogReader = ({
    open,
    limit = 500,
    maxLength = 2000,
    settleMs = 300,
    now = Date.now,
}: LogReaderOptions): (() => Promise<ReadLogsResult>) => {
    let entries: LogEntry[] = [];
    let dropped = 0;
    let page: LogSource | undefined;
    let attached = false;

    const push = (level: LogEntry['level'], line: string): void => {
        const text = redactSecrets(line);
        const cut =
            text.length > maxLength
                ? `${text.slice(0, maxLength)}… (${text.length - maxLength} more characters)`
                : text;

        if (entries.length >= limit) {
            entries.shift();
            dropped += 1;
        }
        entries.push({ at: new Date(now()).toISOString(), level, text: cut });
    };

    const attach = async (): Promise<string | undefined> => {
        const opened = await open();

        if (typeof opened === 'string') return opened;

        page = opened;
        push('info', `[webview-lens] reading the logs of ${opened.url}`);
        try {
            await opened.attach({
                log: (line) => push('log', line),
                error: (line) => push('error', line),
            });
        } catch (error) {
            opened.close();
            throw error;
        }
        attached = true;
        void opened.closed.then(() => {
            attached = false;
            push('info', '[webview-lens] the page closed');
        });
        await sleep(settleMs);

        return undefined;
    };

    return async () => {
        const problem = attached ? undefined : await attach();
        const result: ReadLogsResult = {
            page: problem === undefined && page ? withoutSecrets(page.url) : null,
            entries,
            ...(dropped > 0 ? { dropped } : {}),
            ...(problem !== undefined ? { problem } : {}),
        };

        entries = [];
        dropped = 0;

        return result;
    };
};

export const mcp = async (ctx: CliContext): Promise<void> => {
    releaseForwardsOnExit();

    const inspect = async () => {
        const driver = await ctx.selectDriver();
        const port = ctx.portFor(driver.platform);
        const options = { ...(port ? { port } : {}), ...ctx.targetOptions };

        if (driver.platform === 'ios') await ensureIosProxy(ctx.progress);

        return { driver, report: await driver.doctor(options) };
    };
    const matches = (page: InspectableTarget) =>
        page.type === 'page' &&
        isHttpUrl(page.url) &&
        (!ctx.cfg.match || page.url.includes(ctx.cfg.match));
    // The page on screen, connected: doctor also sets up the port forward on Android.
    const openPage = async (): Promise<LogSource | string> => {
        const { driver, report } = await inspect();
        const candidates = report.targets.filter(matches);
        const target =
            (candidates.length > 1 ? await pickVisibleTarget(driver, candidates) : undefined) ??
            candidates[0];

        if (!target) return pagesOf(doctorJson(report)).problem ?? NO_PAGE;

        const session = await driver.connectInspector(target);

        return {
            url: target.url,
            closed: session.closed,
            close: () => session.close(),
            attach: async (sink) => {
                if (!session.attachTelemetry) {
                    throw new Error('This WebView does not report its console. Try doctor.');
                }
                await session.attachTelemetry(sink);
            },
        };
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
                run: async () => doctorJson((await inspect()).report),
            },
            {
                name: 'list_pages',
                description:
                    'Lists the web pages open in the WebViews of the app on the phone: id, type and address without the query string.',
                run: async () => pagesOf(doctorJson((await inspect()).report)),
            },
            {
                name: 'read_logs',
                description:
                    'The page console, uncaught exceptions and failed requests (no response, or HTTP 400 and above) of the page on screen. The first call attaches and returns what the console still holds, marked "(earlier)"; each later call returns what came since the previous one. Tokens, cookies, Authorization values and address queries are replaced by [redacted]. On iOS the page takes one inspector at a time, so Safari Web Inspector cannot attach while this reads it.',
                run: createLogReader({ open: openPage }),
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
