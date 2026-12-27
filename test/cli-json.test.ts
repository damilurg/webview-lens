import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildCliContext, parseCliArgs } from '../src/cli/context.ts';
import { doctorJson, vitalsJson, withoutSecrets } from '../src/cli/json.ts';
import { terminal } from '../src/cli/output.ts';
import { validateProjectConfig } from '../src/node/config.ts';
import { networkChecks } from '../src/node/drivers/ios/network.ts';
import type { LabResult } from '../src/node/vitals-lab.ts';

const contextOf = (argv: string[]) => {
    const { values, positionals } = parseCliArgs(argv);
    const [command = '', ...args] = positionals;

    return buildCliContext(command, args, values, {});
};

const LAB: LabResult = {
    origin: 'https://stand.example.test',
    device: 'Test phone',
    options: { runs: 1, cold: false, interact: 0 },
    rows: [
        {
            path: '/',
            LCP: 3000,
            FCP: 100,
            CLS: null,
            INP: null,
            TTFB: 40,
            lcpElement: null,
            shifts: [],
        },
    ],
};

describe('--json', () => {
    it('page addresses lose the query, the fragment and credentials', () => {
        assert.equal(
            withoutSecrets('https://user:pw@stand.example.test/a?token=s3cret#id_token=x'),
            'https://stand.example.test/a',
        );
        assert.equal(withoutSecrets('about:blank'), 'about:blank');
        assert.equal(withoutSecrets('/relative?token=s3cret'), '/relative');
    });

    it('doctor: ok only when there are checks and all of them pass', () => {
        const pass = { ok: true, message: 'adb' };
        const fail = { ok: false, message: 'screen locked' };
        const okOf = (checks: { ok: boolean; message: string }[]) =>
            doctorJson({ platform: 'android', checks, targets: [] }).ok;

        assert.equal(okOf([pass]), true);
        assert.equal(okOf([pass, fail]), false);
        assert.equal(okOf([]), false);
    });

    it('doctor: targets carry no title, inspector address or secrets', () => {
        const report = doctorJson({
            platform: 'android',
            checks: [],
            targets: [
                {
                    id: '1',
                    platform: 'android',
                    type: 'page',
                    url: 'https://stand.example.test/?token=s3cret',
                    title: 'Hello Ann',
                    debuggerUrl: 'ws://localhost:9223/devtools/page/1',
                },
            ],
        });

        assert.deepEqual(report.targets, [
            { id: '1', type: 'page', url: 'https://stand.example.test/' },
        ]);
    });

    it('doctor: a check that quotes a page address does not leak its query', () => {
        const url = 'http://192.168.0.5:3000/?token=s3cret';
        const report = doctorJson({
            platform: 'ios',
            checks: networkChecks(['192.168.0.9'], [{ url }]),
            targets: [{ id: '1', platform: 'ios', type: 'page', url, title: '', debuggerUrl: '' }],
        });

        assert.equal(report.ok, false);
        assert.match(JSON.stringify(report), /192\.168\.0\.5:3000/);
        assert.doesNotMatch(JSON.stringify(report), /s3cret/);
    });

    it('vitals: violations make it not ok, an unsupported metric stays null', () => {
        const violation = { path: '/', metric: 'LCP' as const, actual: 3000, limit: 2500 };
        const report = vitalsJson(LAB, [violation]);

        assert.equal(report.ok, false);
        assert.deepEqual(report.violations, [violation]);
        assert.equal(report.rows[0]?.CLS, null);
        assert.equal(vitalsJson(LAB, []).ok, true);
        assert.equal('markChecks' in vitalsJson(LAB, []), false);
        assert.equal('notMeasured' in vitalsJson(LAB, []), false);
    });

    it('vitals: a budget that was not measured makes it not ok, in a field of its own', () => {
        const missing = {
            path: '/',
            metric: 'CLS' as const,
            limit: 0.1,
            detail: 'not measured: …',
        };
        const report = vitalsJson(LAB, [], { notMeasured: [missing] });

        assert.equal(report.ok, false);
        assert.deepEqual(report.violations, []);
        assert.deepEqual(report.notMeasured, [missing]);
    });

    it('vitals: the budgets of marks have a field of their own, and one that is not kept makes it not ok', () => {
        const check = {
            path: '/',
            metric: 'mark:bridge-ready',
            status: 'pass' as const,
            value: 480,
            limit: 500,
            detail: '480 ms, within 500 ms',
        };
        const missing = { ...check, status: 'fail' as const, value: null, detail: 'not measured' };

        assert.equal(vitalsJson(LAB, [], { markChecks: [check] }).ok, true);

        const report = vitalsJson(LAB, [], { markChecks: [check, missing] });

        assert.equal(report.ok, false);
        assert.deepEqual(report.violations, []);
        assert.deepEqual(report.markChecks, [check, missing]);
    });

    it('progress goes to stderr with --json, to stdout without', () => {
        assert.equal(contextOf(['vitals', '--json']).progress, terminal.error);
        assert.equal(contextOf(['vitals', '--json']).targetOptions.log, terminal.error);
        assert.equal(contextOf(['vitals']).progress, terminal.line);
    });

    it('other commands refuse --json', () => {
        assert.throws(
            () => contextOf(['dev', '--json']),
            /--json works with: doctor, vitals, devices/,
        );
    });
});

describe('--allow-js', () => {
    it('is off unless given, and only mcp takes it', () => {
        assert.equal(contextOf(['mcp']).values['allow-js'], false);
        assert.equal(contextOf(['mcp', '--allow-js']).values['allow-js'], true);
        assert.throws(() => contextOf(['devtools', '--allow-js']), /--allow-js works with: mcp/);
    });

    it('webview-lens.config.json cannot turn it on', () => {
        assert.deepEqual(validateProjectConfig({ allowJs: true, 'allow-js': true }), {});
    });
});

describe('--allow-credentials', () => {
    it('is off unless given, and only dev takes it: emulate, reports and measurements never get them', () => {
        assert.equal(contextOf(['dev']).values['allow-credentials'], false);
        assert.equal(contextOf(['dev', '--allow-credentials']).values['allow-credentials'], true);
        for (const command of ['emulate', 'audit', 'vitals', 'reproduce', 'devtools', 'mcp']) {
            assert.throws(
                () => contextOf([command, '--allow-credentials']),
                /--allow-credentials works with: dev/,
                command,
            );
        }
    });

    it('webview-lens.config.json cannot turn it on', () => {
        assert.deepEqual(
            validateProjectConfig({ allowCredentials: true, 'allow-credentials': true }),
            {},
        );
    });
});

describe('--transport', () => {
    it('only dev takes it, and only wifi', () => {
        assert.equal(contextOf(['dev']).transport, undefined);
        assert.equal(contextOf(['dev', '--transport', 'wifi']).transport, 'wifi');
        assert.throws(
            () => contextOf(['devtools', '--transport', 'wifi']),
            /--transport works with: dev$/,
        );
        assert.throws(
            () => contextOf(['dev', '--transport', 'bluetooth']),
            /Unknown --transport "bluetooth"\. Expected "wifi"/,
        );
    });

    it('is for Android: an iPhone is refused, and auto does not pick one', async () => {
        assert.throws(
            () => contextOf(['dev', '--transport', 'wifi', '--platform', 'ios']),
            /is for Android/,
        );

        const driver = await contextOf(['dev', '--transport', 'wifi']).selectDriver();

        assert.equal(driver.platform, 'android');
    });

    it('webview-lens.config.json cannot set it', () => {
        assert.deepEqual(validateProjectConfig({ transport: 'wifi' }), {});
    });
});
