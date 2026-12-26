import assert from 'node:assert/strict';
import { it } from 'node:test';

import { devtools } from '../../src/cli/commands/devtools.ts';
import { buildCliContext, parseCliArgs } from '../../src/cli/context.ts';
import { terminal } from '../../src/cli/output.ts';
import { createIosDriver } from '../../src/node/drivers/ios/index.ts';

it('iOS DevTools matches the real address but announces only readiness on each attach', async (t) => {
    const lines: string[] = [];
    t.mock.method(terminal, 'line', (line = '') => lines.push(line));
    const { values } = parseCliArgs(['--match', 'private-path']);
    const ctx = buildCliContext('devtools', [], values, {});
    const done = new Error('end fixture loop');
    const address = new URL('https://fixture.invalid');
    address.pathname = '/private-path';
    address.search = '?view=private-query';
    address.hash = 'private-fragment';
    const target = {
        platform: 'ios' as const,
        id: '1',
        title: 'private-title',
        type: 'page',
        url: address.href,
        debuggerUrl: '',
    };
    ctx.selectDriver = async () => ({
        ...createIosDriver(),
        waitForTarget: async (predicate, options) => {
            assert.equal(predicate(target), true);
            assert.equal(predicate({ ...target, url: address.origin }), false);
            assert.equal(options?.log, ctx.targetOptions.log);
            return target;
        },
    });

    await assert.rejects(
        devtools(ctx, {
            ensureIosProxy: async () => undefined,
            startIosDevtoolsLink: ({ port }) => {
                assert.equal(port, ctx.linkPort);
                return { url: 'fixture-link', close: () => undefined };
            },
            runTelemetryLoop: async ({ pages, onTarget, streamLogs }) => {
                assert.equal(streamLogs, false);
                const { signal } = new AbortController();
                const device = await pages.findDevice({ signal });
                const { page: selected } = await pages.findPage(device, { signal });
                onTarget?.(selected);
                onTarget?.({ ...selected, url: 'data:text/html,private-body' });
                throw done;
            },
        }),
        (error) => error === done,
    );
    assert.ok(!lines.join('\n').includes('private-'));
    assert.deepEqual(lines, [
        'iOS DevTools (WIP↔CDP bridge): fixture-link, open it in Chrome. Ctrl+C exits.',
        'iOS WKWebView: target found',
        'iOS WKWebView: target found',
    ]);
});
