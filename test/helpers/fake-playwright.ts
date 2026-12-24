// A project folder with a stand-in for the `playwright` package in its node_modules, found and loaded
// the way the real one is. No browser starts: a page asks its address with fetch and keeps cookies
// for its context, and what was called is written to a file. The scripts of the page run with a
// navigator that says what WebKit 27.2 of Playwright 1.66.1 said on a Mac with `hasTouch`: no touch
// points.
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
    /** The code of the package, when it is not the stand-in's. */
    code?: string;
}

export interface FakeCall {
    call: string;
    [detail: string]: unknown;
}

const CODE = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { version } = require('./package.json');
const options = require('./options.json');
const record = (call, details = {}) =>
    fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify({ call, ...details }) + '\n');

record('load');

class Page extends EventEmitter {
    constructor(context) { super(); this.context = context; this.closed = false; }
    async goto(url, details) {
        record('goto', { url, ...details });
        const headers = this.context.cookies.length ? { cookie: this.context.cookies.join('; ') } : {};
        if (options.closeWindowAfterMs !== undefined) setTimeout(() => this.close(), options.closeWindowAfterMs);
        let answer;
        try {
            answer = await fetch(url, { headers });
        } catch {
            throw new Error('page.goto: Could not connect to the server.\nCall log:\n  - navigating to "' + url + '"\n');
        }
        this.context.cookies.push(...answer.headers.getSetCookie().map((cookie) => cookie.split(';')[0]));
        if (options.crashAfterMs !== undefined) setTimeout(() => this.context.browser.end(), options.crashAfterMs);
        this.runScripts(await answer.text(), url);
        return answer;
    }
    runScripts(html, url) {
        class Navigator { get maxTouchPoints() { return 0; } }
        const world = vm.createContext({
            Navigator,
            navigator: new Navigator(),
            fetch: (address) => void fetch(new URL(address, url)).catch(() => {}),
        });
        const own = [...html.matchAll(/<script>(.*?)<\/script>/gs)].map(([, code]) => code);
        for (const code of [...this.context.initScripts, ...own]) vm.runInContext(code, world);
    }
    async close() {
        if (this.closed) return;
        this.closed = true;
        this.emit('close', this);
    }
}

class Context {
    constructor(browser) { this.browser = browser; this.cookies = []; this.pages = []; this.initScripts = []; }
    async addInitScript({ content }) { this.initScripts.push(content); }
    async newPage() {
        const page = new Page(this);
        this.pages.push(page);
        return page;
    }
    async close() {
        record('context.close');
        for (const page of this.pages) await page.close();
    }
}

class Browser extends EventEmitter {
    constructor() {
        super();
        this.contexts = [];
        this.connected = true;
        // As the pipe to a real browser does: the process stays while the browser is there.
        this.pipe = setInterval(() => {}, 1000);
    }
    version() { return '27.2'; }
    async newContext(details) {
        record('newContext', details);
        const context = new Context(this);
        this.contexts.push(context);
        return context;
    }
    async end() {
        if (!this.connected) return;
        this.connected = false;
        clearInterval(this.pipe);
        for (const { pages } of this.contexts) for (const page of pages) await page.close();
        this.emit('disconnected', this);
    }
    async close() { record('browser.close'); await this.end(); }
}

exports.webkit = {
    executablePath() {
        if (options.browser === 'unsupported') throw new Error('Browser is not supported on current platform');
        return path.join(__dirname, options.browser === 'missing' ? 'not-downloaded' : 'index.js');
    },
    async launch(details) {
        record('launch', details);
        if (options.launchError) throw new Error(options.launchError);
        return new Browser();
    },
};
`;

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
