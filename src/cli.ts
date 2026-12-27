#!/usr/bin/env node
// webview-lens: the web page inside a native app's Android WebView or iOS WKWebView, from your
// computer. Entry point: parse the command line, then run one command (src/cli/commands).

import { audit } from './cli/commands/audit.ts';
import { bridge } from './cli/commands/bridge.ts';
import { cert, doctor, init } from './cli/commands/setup.ts';
import { dev } from './cli/commands/dev.ts';
import { devices } from './cli/commands/devices.ts';
import { devtools } from './cli/commands/devtools.ts';
import { emulate } from './cli/commands/emulate.ts';
import { keyboard } from './cli/commands/keyboard.ts';
import { mcp } from './cli/commands/mcp.ts';
import { pair } from './cli/commands/pair.ts';
import { reproduce } from './cli/commands/reproduce.ts';
import { rum } from './cli/commands/rum.ts';
import { vitals } from './cli/commands/vitals.ts';
import { buildCliContext, type CliContext, parseCliArgs } from './cli/context.ts';
import { HELP } from './cli/help.ts';
import { configureLogging, createLogger, loggingFromEnv } from './node/logger.ts';
import { errorMessage } from './shared/utils.ts';
import { installedVersion } from './cli/runtime.ts';
import { terminal } from './cli/output.ts';

/** Startup errors (bad flags, bad config) are user errors: one line, no stack trace. */
const orExit = <T>(fn: () => T): T => {
    try {
        return fn();
    } catch (error) {
        terminal.error(errorMessage(error));
        process.exit(1);
    }
};

const COMMANDS: Readonly<Record<string, (ctx: CliContext) => Promise<void>>> = {
    init,
    devices,
    pair,
    dev,
    devtools,
    vitals,
    keyboard,
    emulate,
    audit,
    bridge,
    rum,
    reproduce,
    cert,
    doctor,
    mcp,
};

const { values, positionals } = orExit(() => parseCliArgs());
const [command, ...args] = positionals;

if (values.version) {
    const version = installedVersion();

    terminal.line(version ?? 'unknown');
    process.exit(version ? 0 : 1);
}

if (values.help || !command) {
    terminal.line(HELP);
    process.exit(values.help ? 0 : 1);
}

if (typeof WebSocket === 'undefined') {
    terminal.error('webview-lens needs Node.js 22.4 or newer (global WebSocket)');
    process.exit(1);
}

const envLogging = loggingFromEnv();
const logFile = values['log-file'] ?? envLogging.file;

configureLogging({
    verbose: values.verbose || Boolean(envLogging.verbose),
    ...(logFile ? { file: logFile } : {}),
});
createLogger('cli').debug(`command: ${command}`, {
    // Someone may have typed the pairing code there: it is refused, and must not be logged first.
    ...(command === 'pair' ? {} : { args }),
    node: process.version,
});

const run = COMMANDS[command];

if (!run) {
    terminal.error(`Unknown command: ${command}\n`);
    terminal.line(HELP);
    process.exit(1);
}

const ctx = orExit(() => buildCliContext(command, args, values));

try {
    await run(ctx);
} catch (error) {
    terminal.error(errorMessage(error));
    process.exit(1);
}
