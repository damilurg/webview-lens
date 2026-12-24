// A project folder with a stand-in for the `playwright` package in its node_modules, found and loaded
// the way the real one is. No browser starts: what its page can do is said in
// test/fixtures/playwright-stand-in.cjs, and what was called is written to a file.
//
// The texts of the errors are Playwright's own: "Executable doesn't exist" as 1.50.0 and 1.66.1 gave
// it, the other two from its source. What WebKit says about a server that is down was not seen.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseJson } from '../../src/shared/decode.ts';

export interface FakePlaywrightOptions {
    version?: string;
    /** `missing`: not downloaded; `unsupported`: Playwright has no WebKit for this system. */
    browser?: 'installed' | 'missing' | 'unsupported';
    /** The error of `webkit.launch`. */
    launchError?: string;
    /** The window is closed by hand this long after its address was asked for. */
    closeWindowAfterMs?: number;
    /** The browser ends by itself this long after the page has opened. */
    crashAfterMs?: number;
    /** The error of every picture of a page. */
    screenshotError?: string;
    /** What `PerformanceObserver` of the page can observe. */
    entryTypes?: readonly string[];
    /** `setOffline` changes nothing: Playwright says nothing when WebKit refuses it. */
    keepsNetwork?: boolean;
    /** The code of the package, when it is not the stand-in's. */
    code?: string;
}

export interface FakeCall {
    call: string;
    [detail: string]: unknown;
}

const fixture = (name: string) =>
    fs.readFileSync(path.resolve(import.meta.dirname, '../fixtures', name), 'utf8');

const CODE = fixture('playwright-stand-in.cjs');
const DOM = fixture('small-dom.cjs');

export const createFakePlaywright = ({
    version = '1.66.1',
    code = CODE,
    ...options
}: FakePlaywrightOptions = {}) => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-playwright-'));
    const dir = path.join(project, 'node_modules', 'playwright');
    const calls = path.join(dir, 'calls.jsonl');

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'playwright', version, main: 'index.js' }),
    );
    fs.writeFileSync(path.join(dir, 'options.json'), JSON.stringify(options));
    fs.writeFileSync(path.join(dir, 'index.js'), code);
    fs.writeFileSync(path.join(dir, 'small-dom.cjs'), DOM);

    return {
        project,
        calls: (): FakeCall[] =>
            fs.existsSync(calls)
                ? fs
                      .readFileSync(calls, 'utf8')
                      .trim()
                      .split('\n')
                      .map((line) => parseJson(line) as FakeCall)
                : [],
        remove: () => fs.rmSync(project, { recursive: true, force: true }),
    };
};

/** An empty project: no Playwright in it. */
export const createEmptyProject = () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'wvl-no-playwright-'));

    return { project, remove: () => fs.rmSync(project, { recursive: true, force: true }) };
};
