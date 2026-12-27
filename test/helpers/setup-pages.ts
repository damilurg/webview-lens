// Pages for what an audit does before it looks: a form to fill in, a slow network, a lost one, and
// pages whose Web Vitals are known roughly. They run on the stand-in and on a real WebKit, so what is
// expected of them are bounds, not numbers.
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

const page = (body: string, script = '') => `<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>* { box-sizing: border-box; margin: 0; } input, select, button { display: block; width: 100%; height: 40px; }</style>
<body>${body}</body>
<script>${script}</script>`;

const PAGES: Readonly<Record<string, string>> = {
    // Sends the form as JSON and shows the answer, or that there is no network.
    '/form': page(
        `<form>
            <input id="email" name="user[email]">
            <select id="city"><option value="fru">Bishkek</option><option value="oss">Osh</option></select>
            <input id="agree" type="checkbox">
            <input id="card" type="radio" value="card">
            <input id="secret" type="password">
            <input id="code" autocomplete="one-time-code">
            <input id="digits">
            <input id="closed" disabled>
            <button id="next" type="button">Next</button>
        </form>
        <p id="result"></p>`,
        `const at = (css) => document.querySelector(css);
        at('#digits').addEventListener('input', () => { at('#digits').value = ''; });
        at('#next').addEventListener('click', async () => {
            try {
                const answer = await fetch('/echo?ms=700', { method: 'POST', body: JSON.stringify({
                    email: at('#email').value, city: at('#city').value,
                    agree: at('#agree').checked, card: at('#card').checked,
                }) });
                at('#result').innerHTML = await answer.text();
            } catch {
                at('#result').innerHTML = 'No network, try again';
            }
        });`,
    ),
    '/leaves': page(
        '<button id="go" type="button">Go</button>',
        `document.querySelector('#go').addEventListener('click', () => location.assign('/text'));`,
    ),
    // Loads itself again some time after the button, when an audit is already looking.
    '/reloads': page(
        '<button id="go" type="button">Go</button>',
        `document.querySelector('#go').addEventListener('click', () => setTimeout(() => location.reload(), Number(new URL(location.href).searchParams.get('after'))));`,
    ),
    '/text': page('<h1>Your order</h1>'),
    '/blank': page('<div></div>'),
    // The largest text comes with the data.
    '/late': page(
        '<p>Loading</p><div id="root"></div>',
        `fetch('/data?ms=600').then((answer) => answer.text()).then((text) => {
            document.querySelector('#root').innerHTML = '<h1>' + text + '</h1>';
        });`,
    ),
    // One mark at once, one with the data, after the page has loaded.
    '/marks': page(
        '<h1>Your order</h1>',
        `performance.mark('hydrated');
        fetch('/data?ms=300').then(() => performance.mark('bridge-ready'));`,
    ),
    // 30 kB, so 0.3 s at the speed of 3g.
    '/heavy': page(
        '<p>Loading</p><div id="root"></div>',
        `fetch('/bytes').then((answer) => answer.text()).then((text) => {
            document.querySelector('#root').innerHTML = '<h1>All ' + text.length + ' bytes are here now</h1>';
        });`,
    ),
    '/cookies': page(
        '<p id="seen"></p>',
        `fetch('/cookie-header').then((answer) => answer.text()).then((text) => {
            document.querySelector('#seen').innerHTML = text;
        });`,
    ),
    '/cross': page(
        '<p id="seen"></p>',
        `const show = (text) => { document.querySelector('#seen').innerHTML = text; };
        fetch(location.origin.replace('127.0.0.1', 'localhost') + '/data').then(() => show('read'), () => show('refused'));`,
    ),
};

export const HEAVY_BYTES = 30_000;

export const startSetupPages = async () => {
    const asked: { method: string; path: string; body: string }[] = [];
    const server = http.createServer(async (request, response) => {
        const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost');
        const html = PAGES[pathname];
        let body = '';

        for await (const chunk of request) body += chunk;
        asked.push({ method: request.method ?? '', path: pathname, body });
        await new Promise((resolve) => setTimeout(resolve, Number(searchParams.get('ms') ?? '0')));

        if (html !== undefined) {
            response.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                ...(pathname === '/cookies' ? { 'set-cookie': ['a=1', 'b=2; HttpOnly'] } : {}),
            });
            return response.end(html);
        }
        if (pathname === '/old') return response.writeHead(302, { location: '/text' }).end();
        if (pathname === '/echo') return response.end(body);
        if (pathname === '/data') return response.end('This is the text of the whole answer');
        if (pathname === '/cookie-header') return response.end(request.headers.cookie ?? 'none');
        if (pathname === '/bytes') return response.end('x'.repeat(HEAVY_BYTES));
        if (pathname === '/zipped') {
            response.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
            return response.end(gzipSync('x'.repeat(HEAVY_BYTES)));
        }

        return response.writeHead(404, { 'content-type': 'text/html' }).end('<h1>Error</h1>');
    });

    // Every address: '/cross' asks for it by another name.
    server.listen(0);
    await once(server, 'listening');

    const { port } = server.address() as AddressInfo;

    return {
        origin: `http://127.0.0.1:${port}`,
        asked,
        close: () => {
            server.closeAllConnections();
            server.close();
        },
    };
};
