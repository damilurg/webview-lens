// Characterization of `spawnServer`, the local dev server `webview-lens dev --cmd` starts.
// The children are `node -e` processes of this test, nothing else is touched: no network, no ports.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import { spawnServer } from '../src/node/server-process.ts';

const node = (script: string) => `"${process.execPath}" -e "${script}"`;

describe('spawnServer', () => {
    it('prefixes each stdout and stderr line, and reports the exit code', async () => {
        const lines: string[] = [];
        const server = spawnServer(
            node("console.log('compiled'); console.error('warning: slow'); process.exit(3)"),
            { prefix: '[dev]', log: (line) => lines.push(line) },
        );

        // `close` comes after `exit`, once the output streams are drained.
        await once(server.process, 'close');
        await new Promise((resolve) => setImmediate(resolve));

        assert.deepEqual([...lines].sort(), [
            '[dev] compiled',
            '[dev] stopped (code 3)',
            '[dev] warning: slow',
        ]);
    });

    it('stop() ends a running server, and stopping it again is harmless', async () => {
        const lines: string[] = [];
        const server = spawnServer(node('setInterval(() => {}, 1000)'), {
            log: (line) => lines.push(line),
        });

        assert.equal(server.process.exitCode, null);
        server.stop();
        await once(server.process, 'close');

        assert.notEqual(server.process.signalCode ?? server.process.exitCode, null);
        assert.doesNotThrow(() => server.stop());
        assert.equal(lines.filter((line) => line.startsWith('[server] stopped')).length, 1);
    });
});
