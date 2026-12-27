// A provider that webview-lens does not have, under the real `dev`: it gets its entry in the table of
// src/cli/app-overrides.ts, and neither the command nor the use case knows about it.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, type TestContext } from 'node:test';

import type { AppPages, PageEnd } from '../../src/application/develop.ts';
import { APP_OVERRIDES, type AppOverrides } from '../../src/cli/app-overrides.ts';
import { dev } from '../../src/cli/commands/dev.ts';
import { buildCliContext, parseCliArgs } from '../../src/cli/context.ts';
import { terminal } from '../../src/cli/output.ts';
import { createAndroidDriver } from '../../src/node/drivers/android.ts';

const STAND = 'https://stand.example.test';

/** `dev` as the entry point calls it; only the table of providers is another one. */
const runDev = async (t: TestContext, android: AppOverrides['android'], flags: string[] = []) => {
    const lines: string[] = [];
    const local = http.createServer((_request, response) => response.end('local page'));

    local.listen(0, '127.0.0.1');
    await once(local, 'listening');
    t.after(() => {
        local.closeAllConnections();
        local.close();
    });
    t.mock.method(terminal, 'line', (line = '') => void lines.push(line));
    t.mock.method(terminal, 'error', (line: string) => void lines.push(`! ${line}`));

    const url = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
    const { values, positionals } = parseCliArgs([
        ...['dev', `${url}/`, '--remote', `${STAND}/cart`, '--local-base', '/shop'],
        ...['--platform', 'android', '--quiet', '/static/'],
        ...flags,
    ]);
    const [command = '', ...args] = positionals;
    const ctx = buildCliContext(command, args, values, {});

    ctx.selectDriver = async () => createAndroidDriver();

    return { url, lines, finished: dev(ctx, { ...APP_OVERRIDES, android }) };
};

describe('Feature: a new provider of phones under `dev`', () => {
    it('Given a provider that attaches to pages, When `dev` runs with it in the table, Then its pages get the local server by the same steps, and what it opened is released', async (t) => {
        const closed: string[] = [];
        const served: string[] = [];
        let visits = 0;
        const { url, lines, finished } = await runDev(
            t,
            ({ ctx: { remoteOrigin } }) =>
                ({ local, remote = '', rules }, { own, report }) => {
                    own(() => closed.push('cloud session'));

                    const pages: AppPages<{ id: string }, number> = {
                        findDevice: async () => ({ id: 'cloud-7' }),
                        findPage: async () => {
                            visits += 1;
                            if (visits === 4) throw new Error('The cloud session is over');

                            return { page: visits };
                        },
                        attach: async (visit, round) => {
                            if (visit === 2) throw new Error('The cloud phone is busy');
                            assert.equal(remote, remoteOrigin);
                            report({ type: 'page', title: `Visit ${visit}`, remote });
                            served.push(await (await fetch(`${local}${rules.localBase}`)).text());
                            round.own(() => closed.push(`visit ${visit}`));
                            report({ type: 'serving', remote, local, canReload: false });

                            return {
                                ended: Promise.resolve<PageEnd>({ type: 'page-closed' }),
                            };
                        },
                    };

                    return { pages };
                },
        );

        await assert.rejects(finished, /The cloud session is over/);

        const visit = (number: number) => [
            `WebView: Visit ${number} (${STAND})`,
            `Override on: ${STAND} → ${url}. Ctrl+C exits.`,
            'The WebView page closed, waiting for a new one…',
        ];

        assert.deepEqual(lines, [...visit(1), '! The cloud phone is busy', ...visit(3)]);
        assert.deepEqual(served, ['local page', 'local page']);
        assert.deepEqual(closed, ['visit 1', 'visit 3', 'cloud session']);
    });

    it('Given a local server on another computer, When `dev` runs with --allow-credentials or without, Then the provider is told', async (t) => {
        const told: unknown[] = [];

        for (const flags of [[], ['--allow-credentials']]) {
            const { finished } = await runDev(
                t,
                () =>
                    ({ rules }) => {
                        told.push(rules.allowCredentials);
                        throw new Error('enough');
                    },
                flags,
            );

            await assert.rejects(finished, /enough/);
        }
        assert.deepEqual(told, [false, true]);
    });

    it('Given a provider that needs a flag, When the flag is missing, Then `dev` says so before it starts anything', async (t) => {
        const { lines, finished } = await runDev(t, () => {
            throw new Error('`dev` in the cloud needs --app');
        });

        await assert.rejects(finished, /needs --app/);
        assert.deepEqual(lines, []);
    });
});
