import assert from 'node:assert/strict';
import { it } from 'node:test';

import { doctor } from '../../src/cli/commands/setup.ts';
import { buildCliContext, parseCliArgs } from '../../src/cli/context.ts';
import { terminal } from '../../src/cli/output.ts';
import { createIosDriver } from '../../src/node/drivers/ios/index.ts';

it('doctor protects target addresses in both checks and the page list', async (t) => {
    const lines: string[] = [];
    t.mock.method(terminal, 'line', (line = '') => lines.push(line));
    const ctx = buildCliContext('doctor', [], parseCliArgs([]).values, {});
    const page = new URL('https://fixture.test');
    page.username = 'private-name';
    page.password = 'private-value';
    page.pathname = '/form';
    page.search = '?view=private-query';
    page.hash = 'private-fragment';
    const addresses = [page.href, 'data:text/html,private-body', 'private-invalid', ''];
    const targets = addresses.map((url, index) => ({
        id: String(index),
        platform: 'ios' as const,
        type: 'page',
        title: 'private-title',
        debuggerUrl: '',
        url,
    }));
    const checks = [
        { ok: true, message: 'USB connected' },
        { ok: false, message: `Old address: ${page.href}` },
    ];
    ctx.selectDriver = async () => ({
        ...createIosDriver(),
        doctor: async () => ({ platform: 'ios', checks, targets }),
    });

    const before = process.exitCode;
    t.after(() => {
        process.exitCode = before;
    });
    await doctor(ctx, () => ({ adb: '/fixture/adb', checked: [] }));
    assert.equal(process.exitCode, before, 'the page was found');
    assert.ok(!lines.join('\n').includes('private-'));
    assert.deepEqual(lines, [
        '✓ USB connected',
        `✗ Old address: ${page.origin}/form`,
        `    page ${page.origin}/form`,
        '    page (URL hidden)',
        '    page (URL hidden)',
        '    page (URL hidden)',
    ]);
    assert.equal(targets[0]?.url, page.href);
});
