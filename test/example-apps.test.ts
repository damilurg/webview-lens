import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { buildCliContext, parseCliArgs } from '../src/cli/context.ts';
import { validateProjectConfig } from '../src/node/config.ts';
import { rec, str } from '../src/shared/decode.ts';

// The apps in examples/ have packages of their own, not installed here. These tests hold what a new
// user would trip over: a command, an address, a port or an app id that differs between two files.

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const json = (file: string) => rec(JSON.parse(read(file))) ?? {};
const at = (value: unknown, ...keys: readonly string[]): string | undefined =>
    str(keys.reduce<unknown>((inner, key) => rec(inner)?.[key], value));

const APPS = [
    {
        dir: 'examples/capacitor',
        viteConfig: 'vite.config.js',
        appId: () => at(json('examples/capacitor/capacitor.config.json'), 'appId'),
        /** The address the app opens. */
        address: () => at(json('examples/capacitor/package.json'), 'scripts', 'android:dev'),
    },
    {
        dir: 'examples/react-native',
        viteConfig: 'web/vite.config.mjs',
        appId: () => at(json('examples/react-native/app.json'), 'expo', 'android', 'package'),
        address: () => /PAGE_URL = '.*'/.exec(read('examples/react-native/App.tsx'))?.[0],
    },
];

const bashLines = (markdown: string): string[] =>
    [...markdown.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].flatMap(([, body = '']) =>
        body.trim().split('\n'),
    );

/** Every `webview-lens …` command in the text, in blocks and in the prose. */
const lensCommands = (markdown: string): string[][] =>
    [...markdown.matchAll(/npx webview-lens ([^`\n]+)/g)].map(([, args = '']) => args.split(' '));

/** GitHub's anchor of a heading. */
const slug = (heading: string): string =>
    heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .trim()
        .replace(/\s/g, '-');

for (const { dir, viteConfig, appId, address } of APPS) {
    describe(`${dir}: a new user runs it by its README`, () => {
        const config = validateProjectConfig(json(`${dir}/webview-lens.config.json`));
        const pkg = json(`${dir}/package.json`);
        const readmes = [`${dir}/README.md`, `${dir}/README.ru.md`];

        it('webview-lens looks for the app that gets installed and the address it opens', () => {
            assert.equal(config.app, appId());
            assert.ok(config.remote);
            assert.ok(address()?.includes(config.remote), `${address()} has no ${config.remote}`);
            assert.match(config.remote, /^https:/);
        });

        it('Vite listens where webview-lens expects it, or says that the port is taken', () => {
            const vite = read(`${dir}/${viteConfig}`);

            assert.equal(config.local, `http://localhost:${/port: (\d+)/.exec(vite)?.[1]}`);
            assert.match(vite, /strictPort: true/);
            assert.equal(config.cmd, 'npm run dev');
            assert.ok(at(pkg, 'scripts', 'dev'));
        });

        it('asks npm for this version of webview-lens', () => {
            assert.equal(
                at(pkg, 'devDependencies', 'webview-lens'),
                `^${at(json('package.json'), 'version')}`,
            );
            assert.equal(at(pkg, 'scripts', 'phone'), 'webview-lens dev');
        });

        it('has the same commands in English and Russian', () => {
            const [en = '', ru = ''] = readmes.map(read);

            assert.ok(bashLines(en).length > 0);
            assert.deepEqual(bashLines(ru), bashLines(en));
            assert.deepEqual(lensCommands(ru), lensCommands(en));
        });

        for (const readme of readmes) {
            it(`${path.basename(readme)}: every command exists`, () => {
                const text = read(readme);
                // The last section also builds webview-lens itself, in the root of the repository.
                const own = text.replace(/^\(cd \.\.\/\.\. && .*$/gm, '');

                assert.notEqual(own, text);
                for (const [, script = '', flags = ''] of own.matchAll(
                    /npm run ([\w:]+)(?: -- ([^`\n]+))?/g,
                )) {
                    assert.ok(at(pkg, 'scripts', script), `no script "${script}"`);
                    if (script !== 'phone') continue;

                    // Unknown flags throw.
                    const { positionals, values } = parseCliArgs([
                        'dev',
                        ...flags.split(' ').filter(Boolean),
                    ]);

                    assert.deepEqual(positionals, ['dev']);
                    assert.equal(buildCliContext('dev', [], values, {}).command, 'dev');
                }
                for (const args of lensCommands(text)) {
                    assert.doesNotThrow(() => parseCliArgs(args), args.join(' '));
                }
            });

            it(`${path.basename(readme)}: links lead to existing files and headings`, () => {
                for (const [, target = ''] of read(readme).matchAll(/\]\(([^)]+)\)/g)) {
                    if (/^https:/.test(target)) continue;

                    const [file = '', anchor] = target.split('#');
                    const full = path.posix.join(dir, file);

                    assert.ok(fs.existsSync(path.join(ROOT, full)), `${target} does not exist`);
                    if (!anchor) continue;

                    const headings = [...read(full).matchAll(/^#+ (.+)$/gm)].map(([, h = '']) =>
                        slug(h),
                    );

                    assert.ok(headings.includes(anchor), `${target}: no such heading`);
                }
            });
        }
    });
}

describe('examples/react-native', () => {
    it('makes the WebView debuggable in development builds only', () => {
        assert.match(read('examples/react-native/App.tsx'), /webviewDebuggingEnabled=\{__DEV__\}/);
    });
});

describe('examples/capacitor', () => {
    it('leaves the address to the network only for development: a release keeps its own files', () => {
        const config = json('examples/capacitor/capacitor.config.json');

        assert.equal(config.server, undefined);
        assert.doesNotMatch(
            at(json('examples/capacitor/package.json'), 'scripts', 'android') ?? '--url',
            /--url/,
        );
    });
});
