import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { parsePrometheusText, sumOf } from './helpers/prometheus-text.ts';

describe('webview-lens/rum/server without Node', () => {
    it('loads and takes an event to two sinks with nothing but the globals of the web', async () => {
        const { stdout } = await promisify(execFile)(process.execPath, [
            '--no-warnings',
            '--experimental-vm-modules',
            path.join(import.meta.dirname, 'helpers', 'edge-check.ts'),
        ]);
        const { status, stored, metrics } = JSON.parse(stdout);

        assert.equal(status, 204);
        assert.equal(stored, 1);
        assert.equal(sumOf(parsePrometheusText(metrics), 'webview_lens_vital_count'), 1);
    });
});
