// Pages for `audit screen`: boxes of one grey each, so that a real WebKit and the stand-in draw the same.
// What a page shows can be changed between two runs, as a deploy does.
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const box = (id: string, height: number, color: string, more = '') =>
    `<div id="${id}" style="height:${height}px;background:${color}${more}"></div>`;

const page = (body: string, script = '') => `<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>* { box-sizing: border-box; margin: 0; border: 0; padding: 0; } input { display: block; width: 100%; font: 16px monospace; }</style>
<body>${body}</body>
<script>${script}</script>`;

const header = box('header', 100, '#333333');
const field = (value: string) => `<input id="card" style="height:40px" value="${value}">`;

export const SCREENS: Readonly<Record<string, string>> = {
    '/cart': page(header + box('total', 50, '#888888') + box('rest', 900, '#eeeeee')),
    '/cart-broken': page(header + box('total', 50, '#cccccc') + box('rest', 900, '#eeeeee')),
    '/typed-one': page(header + field('1111')),
    '/typed-two': page(header + field('9999')),
    // As an application in the browser does it: the box is there after the answer.
    '/late': page(
        `${header}<div id="root" style="height:50px"></div>${box('rest', 900, '#eeeeee')}`,
        `setTimeout(() => { document.querySelector('#root').style.setProperty('background', '#888888'); }, 700);`,
    ),
    '/restless': page(
        header + box('clock', 50, '#000000'),
        `let count = 0;
        setInterval(() => {
            count = (count + 1) % 200;
            const part = (count + 16).toString(16).padStart(2, '0');
            document.querySelector('#clock').style.setProperty('background', '#' + part + part + part);
        }, 20);`,
    ),
    '/hidden': page(header + box('secret', 50, '#888888', ';display:none')),
};

/** `show('/cart', '/cart-broken')`: the address stays, the page behind it is another one. */
export const startLabPages = async () => {
    const shown = new Map<string, string>();
    const server = http.createServer((request, response) => {
        const at = new URL(request.url ?? '/', 'http://localhost').pathname;
        const body = SCREENS[shown.get(at) ?? at];

        response
            .writeHead(body === undefined ? 500 : 200, {
                'content-type': 'text/html; charset=utf-8',
            })
            .end(body ?? '<h1>Error</h1>');
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const { port } = server.address() as AddressInfo;

    return {
        origin: `http://127.0.0.1:${port}`,
        show: (at: string, other: string) => void shown.set(at, other),
        close: () => {
            server.closeAllConnections();
            server.close();
        },
    };
};
