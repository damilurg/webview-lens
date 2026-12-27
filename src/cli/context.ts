// Command-line flags and webview-lens.config.json, parsed and validated once into a CliContext
// that every command receives. Throws on invalid input; the entry point prints the message.

import { parseArgs } from 'node:util';

import type { DevtoolsPage } from '../node/cdp.ts';
import {
    type LoadedProjectConfig,
    loadProjectConfig,
    mergeCliConfig,
    type ProjectConfig,
    validateProjectConfig,
} from '../node/config.ts';
import { resolveDriver } from '../node/drivers/registry.ts';
import {
    type DeviceDriver,
    isPlatformSelection,
    PLATFORM_SELECTIONS,
} from '../node/drivers/types.ts';
import type { SsePolicy } from '../node/override.ts';
import { isPresetSelection, PRESET_SELECTIONS } from '../node/presets.ts';
import { isNetworkThrottlePreset, NETWORK_THROTTLE_PRESETS } from '../node/vitals-lab.ts';
import { JSON_COMMANDS } from './json.ts';
import { terminal } from './output.ts';

export const parseCliArgs = (argv: string[] = process.argv.slice(2)) =>
    parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            help: { type: 'boolean', short: 'h' },
            version: { type: 'boolean', short: 'v' },
            config: { type: 'string' },
            force: { type: 'boolean', default: false },
            platform: { type: 'string' },
            port: { type: 'string' },
            serial: { type: 'string' },
            // Not a config key: whether the phone is on a cable is not a property of the project.
            transport: { type: 'string' },
            app: { type: 'string' },
            match: { type: 'string' },
            logs: { type: 'boolean' },
            remote: { type: 'string' },
            'remote-base': { type: 'string' },
            'local-base': { type: 'string' },
            preset: { type: 'string' },
            cmd: { type: 'string' },
            ws: { type: 'string', multiple: true },
            'hmr-port': { type: 'string', multiple: true },
            quiet: { type: 'string', multiple: true },
            bypass: { type: 'string', multiple: true },
            sse: { type: 'string' },
            forwarded: { type: 'boolean' },
            'proxy-port': { type: 'string' },
            'link-port': { type: 'string' },
            runs: { type: 'string', default: '3' },
            cold: { type: 'boolean', default: false },
            interact: { type: 'string', default: '0' },
            throttle: { type: 'string' },
            cpu: { type: 'string' },
            budget: { type: 'string' },
            out: { type: 'string', default: 'webview-vitals.md' },
            json: { type: 'boolean', default: false },
            // Not a config key: the profiles are not part of the public contract yet.
            device: { type: 'string' },
            // Not config keys: `audit` is new, and its names may still change.
            mode: { type: 'string' },
            scenario: { type: 'string' },
            button: { type: 'string' },
            'keyboard-height': { type: 'string' },
            element: { type: 'string' },
            baseline: { type: 'string' },
            'update-baseline': { type: 'boolean' },
            'max-diff': { type: 'string' },
            name: { type: 'string' },
            artifacts: { type: 'string' },
            // Not config keys: another two releases each time.
            candidate: { type: 'string' },
            'min-events': { type: 'string' },
            page: { type: 'string' },
            fill: { type: 'string', multiple: true },
            press: { type: 'string' },
            offline: { type: 'boolean' },
            all: { type: 'boolean', default: false },
            // Not config keys: `bridge` is new, and its names may still change.
            against: { type: 'string' },
            // Not a config key: the person decides this where they start the server.
            'allow-js': { type: 'boolean', default: false },
            // The same: a config that came with a project must not send a sign-in to another computer.
            'allow-credentials': { type: 'boolean', default: false },
            overlay: { type: 'boolean', default: false },
            frames: { type: 'boolean', default: false },
            verbose: { type: 'boolean', default: false },
            'log-file': { type: 'string' },
        },
    });

export type CliValues = ReturnType<typeof parseCliArgs>['values'];

export interface CliContext {
    command: string;
    /** Positionals after the command (dev: local URL, vitals: paths). */
    args: string[];
    values: CliValues;
    loadedConfig: LoadedProjectConfig;
    /** Config file merged with flags (flags win), validated. */
    cfg: ProjectConfig;
    /** Android forward port: --port, DEVTOOLS_PORT or 9223. */
    port: string;
    linkPort: string;
    proxyPort: number;
    serial: string | undefined;
    /** `wifi`: keep the phone over Wi-Fi and connect it again after a drop (dev on Android). */
    transport: 'wifi' | undefined;
    logsEnabled: boolean;
    /** Progress lines: stdout, or stderr with --json and mcp, where stdout holds only JSON. */
    progress: (line: string) => void;
    /** Device filters, and where waiting hints go (the terminal). */
    targetOptions: { serial?: string; app?: string; log: (line: string) => void };
    remoteOrigin: string | undefined;
    /** Android page filter: --match, else any page with --remote, else any https page. */
    isTarget: (page: Pick<DevtoolsPage, 'type' | 'url'>) => boolean;
    /** The Android forward port, or an explicit --port; iOS takes its ports from the proxy. */
    portFor(platform: string): string | undefined;
    selectDriver(): Promise<DeviceDriver>;
}

const parseHmrPorts = (raw: string[] | undefined): number[] | undefined =>
    raw?.map((p) => {
        const num = Number(p);

        if (!Number.isInteger(num) || num <= 0 || num > 65535) {
            throw new Error(`Invalid --hmr-port "${p}"`);
        }

        return num;
    });

/** A flag value from a fixed set: narrowed to the set, or a clear error naming the choices. */
export const choice = <T extends string>(
    flag: string,
    value: string | undefined,
    isValid: (candidate: string) => candidate is T,
    expected: string,
): T | undefined => {
    if (value === undefined) return undefined;
    if (!isValid(value)) throw new Error(`Unknown --${flag} "${value}". Expected ${expected}`);

    return value;
};

const isWifi = (value: string): value is 'wifi' => value === 'wifi';

const isSsePolicy = (value: string): value is SsePolicy => value === 'fail' || value === 'continue';

/** The flags that take one of a fixed set of values, checked and narrowed. */
const choiceFlags = (values: CliValues) => ({
    platform: choice(
        'platform',
        values.platform,
        isPlatformSelection,
        `one of: ${PLATFORM_SELECTIONS.join(', ')}`,
    ),
    preset: choice(
        'preset',
        values.preset,
        isPresetSelection,
        `one of: ${PRESET_SELECTIONS.join(', ')}`,
    ),
    sse: choice('sse', values.sse, isSsePolicy, '"fail" or "continue"'),
    throttle: choice(
        'throttle',
        values.throttle,
        isNetworkThrottlePreset,
        `one of: ${NETWORK_THROTTLE_PRESETS.join(', ')}`,
    ),
});

/** For `audit` alone; src/cli/commands/audit.ts says which of its checks takes which. */
const AUDIT_FLAGS = [
    'mode',
    'scenario',
    'button',
    'keyboard-height',
    'element',
    'update-baseline',
    'max-diff',
    'name',
    'artifacts',
    'fill',
    'press',
    'offline',
] as const;

/** A folder of pictures for `audit`, a release for the others. */
const BASELINE_COMMANDS: readonly string[] = ['audit', 'rum', 'reproduce'];

const checkFlags = (values: CliValues, command: string): void => {
    const runs = Number(values.runs);
    const interact = Number(values.interact);

    if (values.json && !JSON_COMMANDS.includes(command)) {
        throw new Error(`--json works with: ${JSON_COMMANDS.join(', ')}`);
    }
    if (values['allow-js'] && command !== 'mcp') throw new Error('--allow-js works with: mcp');
    if (values['allow-credentials'] && command !== 'dev') {
        throw new Error('--allow-credentials works with: dev');
    }
    if (values.all && command !== 'cert') throw new Error('--all works with: cert remove');
    if (values.device !== undefined && command !== 'emulate' && command !== 'audit') {
        throw new Error('--device works with: emulate, audit');
    }
    for (const flag of AUDIT_FLAGS) {
        if (values[flag] !== undefined && command !== 'audit') {
            throw new Error(`--${flag} works with: audit`);
        }
    }
    for (const flag of ['candidate', 'min-events'] as const) {
        if (values[flag] !== undefined && command !== 'rum' && command !== 'reproduce') {
            throw new Error(`--${flag} works with: rum, reproduce`);
        }
    }
    if (values.page !== undefined && command !== 'reproduce') {
        throw new Error('--page works with: reproduce');
    }
    if (values.against !== undefined && command !== 'bridge') {
        throw new Error('--against works with: bridge check');
    }
    if (values.baseline !== undefined && !BASELINE_COMMANDS.includes(command)) {
        throw new Error(`--baseline works with: ${BASELINE_COMMANDS.join(', ')}`);
    }
    if (values.transport !== undefined && command !== 'dev') {
        throw new Error('--transport works with: dev');
    }
    if (!Number.isInteger(runs) || runs < 1) {
        throw new Error(`Invalid --runs "${values.runs}". Expected an integer >= 1`);
    }
    if (!Number.isFinite(interact) || interact < 0) {
        throw new Error(`Invalid --interact "${values.interact}". Expected seconds >= 0`);
    }
};

/** Flags as config keys, only those given: they override webview-lens.config.json. */
const flagsAsConfig = (
    values: CliValues,
    command: string,
    args: string[],
): Partial<ProjectConfig> => {
    const hmrPorts = parseHmrPorts(values['hmr-port']);
    const { platform, preset, sse, throttle } = choiceFlags(values);

    return {
        ...(platform !== undefined ? { platform } : {}),
        ...(preset !== undefined ? { preset } : {}),
        ...(args[0] !== undefined && command === 'dev' ? { local: args[0] } : {}),
        ...(values.remote !== undefined ? { remote: values.remote } : {}),
        ...(values['remote-base'] !== undefined ? { remoteBase: values['remote-base'] } : {}),
        ...(values['local-base'] !== undefined ? { localBase: values['local-base'] } : {}),
        ...(values.cmd !== undefined ? { cmd: values.cmd } : {}),
        ...(values.ws !== undefined ? { ws: values.ws } : {}),
        ...(hmrPorts !== undefined ? { hmrPorts } : {}),
        ...(values.quiet !== undefined ? { quiet: values.quiet } : {}),
        ...(values.bypass !== undefined ? { bypass: values.bypass } : {}),
        ...(sse !== undefined ? { sse } : {}),
        ...(values.forwarded !== undefined ? { forwarded: values.forwarded } : {}),
        ...(values.port !== undefined ? { port: values.port } : {}),
        ...(values['link-port'] !== undefined ? { linkPort: values['link-port'] } : {}),
        ...(values['proxy-port'] !== undefined ? { proxyPort: values['proxy-port'] } : {}),
        ...(values.serial !== undefined ? { serial: values.serial } : {}),
        ...(values.app !== undefined ? { app: values.app } : {}),
        ...(values.match !== undefined ? { match: values.match } : {}),
        ...(values.logs !== undefined ? { logs: values.logs } : {}),
        ...(throttle !== undefined ? { throttle } : {}),
        ...(values.cpu !== undefined ? { cpu: Number(values.cpu) } : {}),
        ...(values.budget !== undefined ? { budget: values.budget } : {}),
    };
};

const originOf = (remote: string | undefined): string | undefined => {
    if (!remote) return undefined;
    try {
        return new URL(remote).origin;
    } catch {
        throw new Error(`Invalid --remote "${remote}". Expected an absolute URL`);
    }
};

export const buildCliContext = (
    command: string,
    args: string[],
    values: CliValues,
    env: Record<string, string | undefined> = process.env,
): CliContext => {
    const loadedConfig = loadProjectConfig(values.config ? { configPath: values.config } : {});

    checkFlags(values, command);

    const transport = choice('transport', values.transport, isWifi, '"wifi"');

    // The merged result goes through the same validation as the config file (ports, cpu, …).
    const cfg = validateProjectConfig(
        mergeCliConfig(loadedConfig.config, flagsAsConfig(values, command, args)),
    );
    const explicitPort = cfg.port ?? env.DEVTOOLS_PORT;
    const port = String(explicitPort ?? '9223');
    const serial = cfg.serial ?? env.ANDROID_SERIAL;

    if (transport && cfg.platform === 'ios') {
        throw new Error(
            '--transport wifi is for Android. On an iPhone `dev` already serves the page over Wi-Fi, through its proxy',
        );
    }

    const remoteOrigin = originOf(cfg.remote);
    const progress = values.json || command === 'mcp' ? terminal.error : terminal.line;

    return {
        command,
        args,
        values,
        loadedConfig,
        cfg,
        port,
        linkPort: String(cfg.linkPort ?? env.DEVTOOLS_LINK_PORT ?? '3300'),
        proxyPort: Number(cfg.proxyPort ?? 8888),
        serial,
        transport,
        logsEnabled: Boolean(cfg.logs),
        progress,
        targetOptions: {
            ...(serial ? { serial } : {}),
            ...(cfg.app ? { app: cfg.app } : {}),
            log: progress,
        },
        remoteOrigin,
        isTarget: (page) => {
            if (page.type !== 'page') return false;
            if (cfg.match) return page.url.includes(cfg.match);
            if (remoteOrigin) return true;

            return page.url.startsWith('https://');
        },
        portFor: (platform) => {
            if (platform === 'android') return port;

            return explicitPort === undefined ? undefined : String(explicitPort);
        },
        selectDriver: () => resolveDriver(transport ? 'android' : (cfg.platform ?? 'auto')),
    };
};
