// The code of the stand-in for the `playwright` package (test/helpers/fake-playwright.ts copies it
// into a project's node_modules). No browser starts. A page loads its address, runs the inline
// scripts of the answer in a sandbox with `location`, `document.cookie`, `fetch` and `WebSocket`, and
// that is all it can do, but for the boxes of small-dom.cjs. Its navigator says what WebKit
// 27.2 of Playwright 1.66.1 said on a Mac with `hasTouch`: no touch points.
//
// What routing does and refuses is copied from the source of Playwright 1.50.0 and 1.66.1 for WebKit:
// a redirect cannot be fulfilled (WKRouteImpl.fulfill), of several headers with one name the last one
// is kept (headersArrayToObject), a request after a redirect is not routed ("We do not support
// intercepting redirects"), a routed request has no Cookie among its headers, and a routed WebSocket
// opens when its handler returns (webSocketMock.ts), telling the page the first protocol it asked for.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const zlib = require('node:zlib');
const { createDom } = require('./small-dom.cjs');
const { version } = require('./package.json');
const options = require('./options.json');

const record = (call, details = {}) =>
    fs.appendFileSync(
        path.join(__dirname, 'calls.jsonl'),
        JSON.stringify({ call, ...details }) + '\n',
    );

record('load');

const withoutFragment = (url) => url.split('#')[0];

/** network.js filterCookies */
const isFor = (cookie, url) => {
    const { hostname, pathname, protocol } = new URL(url);
    const domain = cookie.domain.startsWith('.') ? cookie.domain : '.' + cookie.domain;

    return (
        ('.' + hostname).endsWith(domain) &&
        pathname.startsWith(cookie.path) &&
        (protocol === 'https:' || hostname === 'localhost' || !cookie.secure)
    );
};

/** What the browser itself keeps of an answer that was not routed. */
const nativeCookie = (header, url) => {
    const [pair, ...attributes] = header.split(';').map((part) => part.trim());
    const given = Object.fromEntries(
        attributes.map((attribute) => {
            const [name, value = ''] = attribute.split('=');

            return [name.toLowerCase(), value];
        }),
    );
    const at = pair.indexOf('=');

    return {
        name: pair.slice(0, at),
        value: pair.slice(at + 1),
        domain: given.domain ? '.' + given.domain.replace(/^\./, '') : new URL(url).hostname,
        path: given.path || '/',
        expires: given['max-age'] === undefined ? -1 : Date.now() / 1000 + Number(given['max-age']),
        httpOnly: 'httponly' in given,
        secure: 'secure' in given,
        sameSite: given.samesite || 'None',
    };
};

/** As a browser does, with the filters of PNG in turn, so that a reader needs all of them. */
const pngOf = (width, height, colorAt) => {
    const line = (y) => {
        const bytes = Buffer.alloc(width * 4);

        for (let x = 0; x < width; x += 1) bytes.writeUInt32BE(colorAt(x, y), x * 4);

        return bytes;
    };
    const filtered = [];
    let above = Buffer.alloc(width * 4);

    for (let y = 0; y < height; y += 1) {
        const row = line(y);
        const filter = y % 5;
        const out = Buffer.alloc(row.length + 1);

        out[0] = filter;
        for (let i = 0; i < row.length; i += 1) {
            const [a, b, c] = [row[i - 4] ?? 0, above[i], above[i - 4] ?? 0];
            const p = a + b - c;
            const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
            const nearest = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;

            out[i + 1] = row[i] - [0, a, b, Math.floor((a + b) / 2), nearest][filter];
        }
        filtered.push(out);
        above = row;
    }

    const chunk = (type, body) => {
        const named = Buffer.concat([Buffer.from(type), body]);
        const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];

        length.writeUInt32BE(body.length);
        sum.writeUInt32BE(zlib.crc32(named));

        return Buffer.concat([length, named, sum]);
    };
    const header = Buffer.alloc(13);

    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.set([8, 6, 0, 0, 0], 8);

    return Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        chunk('IHDR', header),
        chunk('IDAT', zlib.deflateSync(Buffer.concat(filtered))),
        chunk('IEND', Buffer.alloc(0)),
    ]);
};

class Page extends EventEmitter {
    constructor(context) {
        super();
        this.context = context;
        this.closed = false;
        this.href = 'about:blank';
        this.sockets = new Set();
        this.frame = { url: () => this.href, parentFrame: () => null };
        this.size = context.details.viewport;
        this.screen = context.details.screen;
        this.sandbox = undefined;
        this.dom = undefined;
    }

    async evaluate(expression) {
        if (this.closed)
            throw new Error('page.evaluate: Target page, context or browser has been closed');

        return structuredClone(await vm.runInContext(expression, this.sandbox));
    }

    async waitForLoadState(state, { timeout }) {
        record('waitForLoadState', { state, timeout });
    }

    /** With `scale: 'css'` a pixel for each CSS px. */
    async screenshot({ scale, ...details }) {
        record('screenshot', { scale, ...details });
        if (this.closed)
            throw new Error('page.screenshot: Target page, context or browser has been closed');
        if (options.screenshotError) throw new Error('page.screenshot: ' + options.screenshotError);
        if (scale !== 'css') throw new Error('stand-in: only css');

        return this.draw(0, this.size.height);
    }

    locator(selector) {
        const [, css] = /^css=(.*)$/s.exec(selector) ?? [];

        if (css === undefined) throw new Error('stand-in: only css=');

        return {
            first: () => ({
                screenshot: async ({ timeout, ...details }) => {
                    record('locator.screenshot', { selector, timeout, ...details });

                    const el = this.sandbox.document.querySelector(css);

                    el?.scrollIntoView();

                    const { top, height } = el?.getBoundingClientRect() ?? { top: 0, height: 0 };

                    if (height === 0)
                        throw new Error('locator.screenshot: Timeout ' + timeout + 'ms exceeded.');

                    return this.draw(top, height);
                },
            }),
        };
    }

    /** The rows from `from` on. */
    draw(from, height) {
        const rows = new Array(height).fill(0xffffffff);

        for (const { top, height: high, color } of this.dom.bands()) {
            const rgba = (Number.parseInt(color.slice(1), 16) * 256 + 255) >>> 0;

            for (let y = Math.max(0, top - from); y < Math.min(height, top + high - from); y += 1)
                rows[y] = rgba;
        }

        return pngOf(this.size.width, height, (_, y) => rows[y]);
    }

    /** page.js setViewportSize: the screen becomes as large, and wider than high means turned. */
    async setViewportSize(size) {
        const wasTurned = this.size.width > this.size.height;

        this.size = size;
        this.screen = size;
        this.dom?.resized(wasTurned !== size.width > size.height);
    }

    url() {
        return this.href;
    }

    async goto(url, details) {
        record('goto', { url, ...details });
        if (options.closeWindowAfterMs !== undefined)
            setTimeout(() => this.close(), options.closeWindowAfterMs);
        try {
            await this.navigate(url);
        } catch (error) {
            throw new Error(
                'page.goto: ' + error.message + '\nCall log:\n  - navigating to "' + url + '"\n',
            );
        }
        if (options.crashAfterMs !== undefined)
            setTimeout(() => this.context.browser.end(), options.crashAfterMs);

        const { status } = this;

        return { status: () => status };
    }

    async reload(details) {
        record('reload', { url: this.href, ...details });
        await this.navigate(this.href);
    }

    /** One request with the redirects that the browser follows, or the answer of its route. */
    async load(url, { method = 'GET', headers = {}, body, navigation = false }) {
        const { context } = this;
        let from = null;
        let fragment = '';
        let current = withoutFragment(url);

        for (let hop = 0; hop <= 20; hop += 1) {
            const target = current;
            const redirectedFrom = from;
            const sent = {
                'user-agent': 'stand-in',
                ...(this.href.startsWith('http') ? { referer: withoutFragment(this.href) } : {}),
                ...headers,
            };
            const request = {
                url: () => target,
                method: () => method,
                headers: () => sent,
                postDataBuffer: () => (body === undefined ? null : Buffer.from(body)),
                isNavigationRequest: () => navigation,
                redirectedFrom: () => redirectedFrom,
            };

            context.emit('request', request);

            const route =
                redirectedFrom === null &&
                context.routes.find(({ matches }) => matches(new URL(target)));

            if (route) return { ...(await this.routed(route.handler, request)), url: target };

            const cookie = context.jar
                .filter((one) => isFor(one, target))
                .map(({ name, value }) => name + '=' + value)
                .join('; ');
            let answer;

            try {
                answer = await fetch(target, {
                    method,
                    headers: { ...sent, ...(cookie ? { cookie } : {}) },
                    body,
                    redirect: 'manual',
                });
            } catch {
                throw new Error('Could not connect to the server.');
            }
            for (const header of answer.headers.getSetCookie())
                context.keep(nativeCookie(header, target));

            const location = answer.headers.get('location');

            if (answer.status < 300 || answer.status > 399 || !location) {
                return { status: answer.status, body: await answer.text(), url: target + fragment };
            }
            if (answer.status < 307 && method === 'POST') {
                method = 'GET';
                body = undefined;
            }
            from = request;
            ({ hash: fragment, href: current } = new URL(location, target));
            current = withoutFragment(current);
        }
        throw new Error('too many HTTP redirects');
    }

    routed(handler, request) {
        return new Promise((resolve, reject) => {
            let handled = false;
            const once = () => {
                if (handled) throw new Error('Route is already handled!');
                handled = true;
            };

            Promise.resolve(
                handler({
                    request: () => request,
                    fulfill: async ({ status = 200, headers = {}, body = '' }) => {
                        once();
                        if (status >= 300 && status < 400)
                            throw new Error('Cannot fulfill with redirect status: ' + status);
                        if (
                            Object.keys(headers).some((name) => name.toLowerCase() === 'set-cookie')
                        )
                            throw new Error(
                                'stand-in: of several cookies only the last would stay',
                            );
                        resolve({ status, headers, body: body.toString() });
                    },
                    abort: async (reason) => {
                        once();
                        reject(new Error('Blocked by Web Inspector: ' + reason));
                    },
                }),
            ).catch(reject);
        });
    }

    async navigate(url, init = {}) {
        const answer = await this.load(url, { ...init, navigation: true });

        if (this.closed) return;
        for (const socket of this.sockets) socket.leave();
        this.sockets.clear();

        const fragment = url.includes('#') ? url.slice(url.indexOf('#')) : '';

        this.href = answer.url + (answer.url.includes('#') ? '' : fragment);
        this.status = answer.status;
        this.emit('framenavigated', this.frame);
        record('document', { url: this.href, status: answer.status });
        this.run(answer.body);
    }

    run(html) {
        const page = this;
        const { context } = this;
        const document = this.href;
        const resolve = (url) => new URL(url, document).href;
        const go = (url, init) =>
            setImmediate(() =>
                page
                    .navigate(resolve(url), init)
                    .catch((error) => record('navigation failed', { reason: error.message })),
            );
        class Navigator {
            get maxTouchPoints() {
                return 0;
            }
        }
        const sandbox = {
            Navigator,
            navigator: new Navigator(),
            URL,
            setTimeout,
            console: { log: (text) => record('console', { text }) },
            location: {
                href: document,
                hash: new URL(document).hash,
                origin: new URL(document).origin,
                assign: go,
                replace: go,
                reload: () => go(document),
            },
            document: {
                get cookie() {
                    return context.jar
                        .filter((one) => !one.httpOnly && isFor(one, document))
                        .map(({ name, value }) => name + '=' + value)
                        .join('; ');
                },
                set cookie(header) {
                    context.keep(nativeCookie(header, document));
                },
            },
            /** Submits a form as the browser does: a navigation with a body. */
            submit: (url, body) =>
                go(url, {
                    method: 'POST',
                    body,
                    headers: {
                        origin: new URL(document).origin,
                        'content-type': 'application/x-www-form-urlencoded',
                    },
                }),
            fetch: async (url, { method = 'GET', body, headers = {} } = {}) => {
                const answer = await page
                    .load(resolve(url), {
                        method,
                        body,
                        headers: {
                            ...(method === 'GET' ? {} : { origin: new URL(document).origin }),
                            ...headers,
                        },
                    })
                    .catch((error) => {
                        // Nobody is there to hear it.
                        if (page.closed) return new Promise(() => {});
                        throw new TypeError(error.message);
                    });

                return { status: answer.status, text: async () => answer.body };
            },
            WebSocket: function (url, protocols) {
                return openSocket(page, resolve(url).replace(/^http/, 'ws'), protocols);
            },
        };

        const dom = createDom(sandbox, {
            size: () => page.size,
            screen: () => page.screen,
        });

        vm.createContext(sandbox);
        this.sandbox = sandbox;
        this.dom = dom;

        const own = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => code);
        const parse = '__parse';

        sandbox[parse] = () => dom.parse(html);
        for (const code of [...context.initScripts, parse + '()', ...own]) {
            try {
                vm.runInContext(code, sandbox);
            } catch (error) {
                // As in a browser: the page stays.
                record('script failed', { reason: String(error) });
            }
        }
    }

    async close() {
        if (this.closed) return;
        this.closed = true;
        for (const socket of this.sockets) socket.leave();
        this.sockets.clear();
        this.emit('close', this);
    }
}

const openSocket = (page, url, protocols) => {
    const asked = protocols === undefined ? [] : [].concat(protocols);
    const route = page.context.socketRoutes.find(({ matches }) => matches(new URL(url)));

    if (!route) {
        if (page.href.startsWith('https:') && url.startsWith('ws:'))
            throw new Error('The operation is insecure.');

        const native = new WebSocket(url, {
            protocols: asked,
            headers: { origin: new URL(page.href).origin },
        });

        page.sockets.add({ leave: () => native.close() });

        return native;
    }

    const socket = { url, protocol: '', readyState: 0, binaryType: 'blob' };
    const emit = (type, event = {}) => socket['on' + type]?.({ type, ...event });
    const ensureOpened = () => {
        if (socket.readyState !== 0) return;
        socket.readyState = 1;
        socket.protocol = asked[0] || '';
        emit('open');
    };
    let onMessage = () => {};
    let onClose = () => {};
    const server = {
        url: () => url,
        onMessage: (handler) => void (onMessage = handler),
        onClose: (handler) => void (onClose = handler),
        send: (data) =>
            setImmediate(() => {
                ensureOpened();
                if (socket.readyState === 1) emit('message', { data });
            }),
        close: async ({ code, reason } = {}) => {
            if (socket.readyState === 3) return;
            socket.readyState = 3;
            emit('close', { code, reason, wasClean: true });
            onClose(code, reason);
        },
        connectToServer: () => record('connectToServer', { url }),
    };

    if (Number(version.split('.')[1]) >= 60) server.protocols = () => asked;

    socket.send = (data) => {
        if (socket.readyState !== 1) throw new Error('Still in CONNECTING state.');
        onMessage(data);
    };
    socket.close = (code, reason) => {
        socket.readyState = 2;
        onClose(code, reason);
    };
    page.sockets.add({ leave: () => onClose(undefined, undefined) });
    setImmediate(() => Promise.resolve(route.handler(server)).then(ensureOpened));

    return socket;
};

class Context extends EventEmitter {
    constructor(browser, details) {
        super();
        this.browser = browser;
        this.details = details;
        this.jar = [];
        this.open = [];
        this.initScripts = [];
        this.routes = [];
        this.socketRoutes = [];
    }

    keep(cookie) {
        this.jar = this.jar.filter(
            ({ name, domain, path: at }) =>
                name !== cookie.name || domain !== cookie.domain || at !== cookie.path,
        );
        if (cookie.expires === -1 || cookie.expires * 1000 > Date.now()) this.jar.push(cookie);
    }

    async addInitScript({ content }) {
        this.initScripts.push(content);
    }

    async newPage() {
        const page = new Page(this);

        this.open.push(page);

        return page;
    }

    pages() {
        return this.open.filter(({ closed }) => !closed);
    }

    async route(matches, handler) {
        this.routes.push({ matches, handler });
    }

    async routeWebSocket(matches, handler) {
        this.socketRoutes.push({ matches, handler });
    }

    async cookies(url) {
        return this.jar.filter((one) => isFor(one, url)).map((one) => ({ ...one }));
    }

    async addCookies(cookies) {
        for (const cookie of cookies) {
            // network.js rewriteCookies
            if (!cookie.domain || !cookie.path)
                throw new Error('Cookie should have a url or a domain/path pair');
            if (cookie.expires !== undefined && cookie.expires !== -1 && !(cookie.expires > 0))
                throw new Error('Cookie should have a valid expires');
            // What WebKit does with one that has expired already was not seen.
            if (cookie.expires > 0 && cookie.expires * 1000 <= Date.now())
                throw new Error('stand-in: a cookie that has expired');
            this.keep({ expires: -1, httpOnly: false, secure: false, sameSite: 'None', ...cookie });
        }
    }

    async clearCookies({ name, domain, path: at }) {
        this.jar = this.jar.filter(
            (one) => one.name !== name || one.domain !== domain || one.path !== at,
        );
    }

    async close() {
        record('context.close');
        for (const page of this.open) await page.close();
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

    version() {
        return '27.2';
    }

    async newContext(details) {
        record('newContext', details);

        const context = new Context(this, details);

        this.contexts.push(context);
        exports.contexts.push(context);

        return context;
    }

    async end() {
        if (!this.connected) return;
        this.connected = false;
        clearInterval(this.pipe);
        for (const { open } of this.contexts) for (const page of open) await page.close();
        this.emit('disconnected', this);
    }

    async close() {
        record('browser.close');
        await this.end();
    }
}

/** For the tests: the contexts that were made. */
exports.contexts = [];

exports.webkit = {
    executablePath() {
        if (options.browser === 'unsupported')
            throw new Error('Browser is not supported on current platform');

        return path.join(__dirname, options.browser === 'missing' ? 'not-downloaded' : 'index.js');
    },
    async launch(details) {
        record('launch', details);
        if (options.launchError) throw new Error(options.launchError);

        return new Browser();
    },
};
