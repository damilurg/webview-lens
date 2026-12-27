// Pages for the keyboard audit. Every box has a height of its own and nothing depends on a font, so a
// real WebKit and the small layout of the stand-in (test/fixtures/small-dom.cjs) put them at the same
// places. Pages that "follow the recipe" run the real code of webview-lens/viewport.
import fs from 'node:fs';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import ts from 'typescript';

const VIEWPORT = path.resolve(import.meta.dirname, '../../src/viewport');

/** webview-lens/viewport as a script without modules: its two files, types and imports taken out. */
const viewportScript = (): string => {
    const [compute = '', index = ''] = ['compute.ts', 'index.ts'].map((file) =>
        ts
            .transpileModule(fs.readFileSync(path.join(VIEWPORT, file), 'utf8'), {
                compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
            })
            .outputText.replaceAll(/^(?:import|export) \{[^}]*\} from [^;]*;/gm, '')
            .replaceAll(/^export const /gm, 'const '),
    );

    return `(() => { ${compute}\n${index}
        watchViewport();
        keepFocusedInputVisible();
    })();`;
};

const page = (body: string, script = '') => `<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>* { box-sizing: border-box; margin: 0; border: 0; padding: 0; } input, textarea, button { display: block; width: 100%; font-size: 16px; }</style>
<body>${body}</body>
<script>${script}</script>`;

const input = (id: string, extra = '') => `<input id="${id}" style="height:40px" ${extra}>`;
const gap = (height: number) => `<div style="height:${height}px"></div>`;
const bar = (style: string, content = '<button id="pay" style="height:60px">Pay</button>') =>
    `<div id="bar" style="position:fixed;height:60px;left:0;right:0;${style}">${content}</div>`;

/** A form of 1000 px with a field at each end, and a bar with the main button. */
const form = (barStyle: string, { end = '', below = 60 } = {}) =>
    `<form>${input('email')}${gap(860)}${input('comment')}${gap(below)}</form>${end}${bar(barStyle)}`;
const scrollRoom = '<div style="height:var(--wl-scroll-room, 0px)"></div>';

export const PAGES: Readonly<Record<string, string>> = {
    // Nothing on the page knows of a keyboard.
    '/plain': page(form('bottom:0')),
    // docs/recipes.md: the bar on the keyboard, room at the end, the field kept in sight.
    '/recipe': page(
        form('bottom:var(--wl-keyboard-inset, 0px)', { end: scrollRoom }),
        viewportScript(),
    ),
    // The same bar above a home indicator of 34 px: env() is 0 on a computer, so the page says it.
    '/safe-area': page(
        form('bottom:var(--wl-keyboard-inset, 0px)', { end: scrollRoom, below: 94 }).replace(
            'position:fixed;height:60px',
            'position:fixed;height:94px;padding-bottom:34px',
        ),
        viewportScript(),
    ),
    // An app of one screen: the page itself does not scroll.
    '/one-screen': page(
        `<div style="position:fixed;top:0;left:0;right:0;bottom:0;overflow-y:hidden">
            ${input('name')}${gap(500)}${input('city')}${gap(41)}<button id="next" style="height:60px">Next</button>
        </div>`,
    ),
    // The page scrolls the field right under its own header.
    '/header': page(
        `<div id="header" style="position:fixed;top:0;left:0;right:0;height:56px">Shop</div>
        ${gap(400)}${input('search')}${gap(1000)}`,
        `document.addEventListener('focusin', (event) => setTimeout(() => {
            window.scrollBy(0, event.target.getBoundingClientRect().top - 10);
        }, 50));`,
    ),
    // Shows its bar and its focus only while there is room, as many apps do.
    '/hides': page(
        form('bottom:0'),
        `visualViewport.addEventListener('resize', () => {
            document.querySelector('#bar').style.display = visualViewport.height < 500 ? 'none' : 'block';
        });`,
    ),
    '/blurs': page(
        form('bottom:0'),
        "visualViewport.addEventListener('resize', () => document.activeElement.blur());",
    ),
    // Draws its form anew when the size changes: the field that had the focus is another one now.
    '/redraws': page(
        `<div id="root">${input('one')}${input('two')}</div>`,
        `const root = document.querySelector('#root');
        const form = '<input id="one" style="height:40px"><input id="two" style="height:40px">';
        visualViewport.addEventListener('resize', () => { root.innerHTML = form; });`,
    ),
    // What Vite does when it has found a new dependency: the first load does not stay.
    '/reloads': page(input('one'), 'if (FIRST_LOAD) setTimeout(() => location.reload(), 450);'),
    '/numbers': page(
        `${input('name')}${input('amount', 'inputmode="decimal"')}${input('phone', 'type="tel"')}
        ${input('day', 'type="date"')}${input('locked', 'readonly')}${input('own', 'inputmode="none"')}
        ${input('slot', 'type="Time"')}<input id="gone" style="height:40px;display:none">`,
        // What WebKit on Windows says of a date and a time: it has no pickers.
        `Object.defineProperty(document.querySelector('#slot'), 'type', { get: () => 'text' });`,
    ),
    '/no-fields': page('<button id="only" style="height:40px">Only</button>'),
    // Drawn after the answer, as an application in the browser does it.
    '/late': page(
        '<div id="root"></div>',
        `setTimeout(() => { document.querySelector('#root').innerHTML = '<input id="late" style="height:40px">'; }, 300);`,
    ),
    // Tells the page's own view of what happens to it.
    '/watches': page(
        `${input('one')}<div id="seen"></div>`,
        `const seen = [];
        const note = (type) => seen.push([type, innerWidth, innerHeight, Math.round(visualViewport.height),
            screen.width, screen.height, window.orientation ?? null].join(' '));
        window.addEventListener('resize', () => note('resize'));
        visualViewport.addEventListener('resize', () => note('visual'));
        window.addEventListener('orientationchange', () => note('turned'));
        window.seen = seen;`,
    ),
};

/** Serves the pages; `loads` counts how often each was asked for. */
export const startKeyboardPages = async () => {
    const loads = new Map<string, number>();
    const server = http.createServer((request, response) => {
        const at = new URL(request.url ?? '/', 'http://localhost').pathname;
        const body = PAGES[at];

        loads.set(at, (loads.get(at) ?? 0) + 1);
        if (body === undefined) return void response.writeHead(404).end();
        response
            .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            .end(body.replace('FIRST_LOAD', String(loads.get(at) === 1)));
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const { port } = server.address() as AddressInfo;

    return {
        origin: `http://127.0.0.1:${port}`,
        loads,
        close: () => {
            server.closeAllConnections();
            server.close();
        },
    };
};
