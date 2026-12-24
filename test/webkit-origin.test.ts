// A local project in the WebKit of Playwright, at its own address and at the origin of a stand. The
// contract runs on a stand-in; with WEBVIEW_LENS_REAL_WEBKIT=1 also on the real one (see
// webkit-lab.test.ts). The stand is `stand.example.test`, which exists nowhere: a request that got
// past the routing would fail.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';

import { findProfile } from '../src/core/device-profile.ts';
import { type LabPageOptions, startWebKitLab } from '../src/node/drivers/playwright/lab.ts';
import { parseSetCookie } from '../src/node/drivers/playwright/cookies.ts';
import { redirectPage } from '../src/node/drivers/playwright/redirect-page.ts';
import { loadPlaywright, type Playwright } from '../src/node/drivers/playwright/load.ts';
import { sleep } from '../src/shared/utils.ts';
import { createFakePlaywright } from './helpers/fake-playwright.ts';
import { type LocalProject, startLocalProject } from './helpers/local-project.ts';

const PROFILE = findProfile('iphone-16-pro@1');
const STAND = 'https://stand.example.test';

type Origin = NonNullable<LabPageOptions['origin']>;

interface Visit {
    project: LocalProject;
    /** Requests and errors as the terminal would show them. */
    lines: string[];
    errors: string[];
    /** Origins the window went to, other than the one it was opened at. */
    left: string[];
    open(path: string): Promise<void>;
}

const visit = async (
    playwright: Playwright,
    test: (visit: Visit) => Promise<void>,
    {
        stand,
        project: given,
    }: { stand?: Partial<Origin>; project?: Parameters<typeof startLocalProject>[0] } = {},
): Promise<void> => {
    const project = await startLocalProject(given);
    const lab = await startWebKitLab({ playwright, headless: true });
    const lines: string[] = [];
    const errors: string[] = [];
    const left: string[] = [];

    try {
        await test({
            project,
            lines,
            errors,
            left,
            open: async (at) => {
                await lab.openPage({
                    url: (stand ? STAND : project.origin) + at,
                    profile: PROFILE,
                    onOrigin: (origin) => left.push(origin),
                    ...(stand
                        ? {
                              origin: {
                                  remote: STAND,
                                  local: project.origin,
                                  logger: {
                                      request: (line) => lines.push(line),
                                      error: (line) => errors.push(line),
                                  },
                                  ...stand,
                              },
                          }
                        : {}),
                });
            },
        });
    } finally {
        await lab.close();
        await project.close();
    }
};

/** The same project, seen the same at both addresses. */
const itShowsTheProject = (
    name: string,
    load: () => Playwright,
    skip: false | string,
    stand?: Partial<Origin>,
): void => {
    const run = (test: (visit: Visit) => Promise<void>) =>
        visit(load(), test, stand ? { stand } : {});
    const originOf = ({ origin }: LocalProject) => (stand ? STAND : origin);

    describe(name, { skip }, () => {
        it('shows the page at its address, made by the local server, with no cookies to begin with', () =>
            run(async ({ project, open }) => {
                await open('/?q=1#top');

                const { at, cookies } = await project.report({ page: 'home' });

                assert.equal(at, `${originOf(project)}/?q=1#top`);
                assert.equal(cookies, '');
                assert.equal(project.asked[0]?.headers.cookie, undefined);
                assert.equal(project.asked[0]?.headers.host, new URL(project.origin).host);
            }));

        it('hot reload: the socket opens with the protocol of Vite and carries messages both ways', () =>
            run(async ({ project, open }) => {
                await open('/hot');

                const { protocol } = await project.report({ page: 'hot', type: 'connected' });

                assert.equal(protocol, 'vite-hmr');
                assert.equal(project.upgrades[0]?.url, '/?token=t');
                await project.report({ page: 'server', heard: 'ready' });
                project.push({ type: 'update' });
                await project.report({ page: 'hot', type: 'update' });
                project.pushBytes(Buffer.from([0, 255, 128]));
                await project.report({ page: 'hot', bytes: 3 });
            }));

        it('a redirect of a page changes the address and stays at the origin', () =>
            run(async ({ project, open, left }) => {
                await open('/old');
                assert.equal(
                    (await project.report({ page: 'new' })).at,
                    `${originOf(project)}/new?from=old`,
                );
                await open('/moved');
                assert.equal(
                    (await project.report({ page: 'new' })).at,
                    `${originOf(project)}/new#part`,
                );
                assert.deepEqual(left, []);
            }));

        it('a redirect of a fetch gives its last answer', () =>
            run(async ({ project, open }) => {
                await open('/reads-data');
                assert.equal((await project.report({ page: 'reads' })).data, '{"data":1}');
            }));

        it('without a sign-in, a page that needs one redirects', () =>
            run(async ({ project, open }) => {
                await open('/account');
                await project.report({ page: 'denied' });
            }));

        it('the cookies of a sign-in go with the next page; HttpOnly is not shown to scripts', () =>
            run(async ({ project, open }) => {
                await open('/sign-in');
                await project.report({ page: 'sign-in', status: 200 });

                const { cookies } = await project.report({ page: 'account' });
                const sent = project.asked.find((one) => one.path === '/account')?.headers.cookie;

                assert.equal(cookies, 'theme=dark');
                assert.deepEqual(sent?.split('; ').sort(), ['session=synthetic', 'theme=dark']);

                // Another window knows nothing of it.
                await open('/account');
                await project.report({ page: 'denied' });
            }));
    });
};

const shared = createFakePlaywright();

process.on('exit', shared.remove);

const standIn = () => loadPlaywright({ from: [shared.project] });
const real = process.env.WEBVIEW_LENS_REAL_WEBKIT === '1';
const skipReal = real ? false : 'WEBVIEW_LENS_REAL_WEBKIT=1 is not set';

itShowsTheProject('A local project at its own address: a stand-in', standIn, false);
itShowsTheProject('A local project at the origin of a stand: a stand-in', standIn, false, {});
itShowsTheProject('A local project at its own address: the real WebKit', loadPlaywright, skipReal);
itShowsTheProject(
    'A local project at the origin of a stand: the real WebKit',
    loadPlaywright,
    skipReal,
    {},
);

interface StandInContext {
    jar: { name: string; value: string; domain: string; path: string }[];
    keep(cookie: object): void;
    addCookies(cookies: object[]): Promise<void>;
}

/** The newest context of the stand-in, to do in it what another site would. */
const lastContext = (): StandInContext => {
    const { contexts } = createRequire(path.join(shared.project, 'index.js'))('playwright') as {
        contexts: StandInContext[];
    };
    const context = contexts.at(-1);

    assert.ok(context);

    return context;
};

const until = async (what: string, isTrue: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5000;

    while (!isTrue()) {
        assert.ok(Date.now() < deadline, `not in time: ${what}`);
        await sleep(10);
    }
};

describe('A local project at the origin of a stand: redirects', () => {
    const go = (location: string, status = 302) =>
        ({ '/go': [status, { location }] }) as ReturnType<
            NonNullable<Parameters<typeof startLocalProject>[0]>
        >;

    it('an absolute address of the local server or of the stand is the stand in the window', async () => {
        // The third one is what Next.js 16 answers with X-Forwarded-Proto: https.
        for (const base of [
            (local: string) => local,
            () => STAND,
            (local: string) => local.replace('http:', 'https:'),
        ]) {
            await visit(
                standIn(),
                async ({ project, open, left }) => {
                    await open('/go');
                    assert.equal((await project.report({ page: 'new' })).at, `${STAND}/new`);
                    assert.deepEqual(left, []);
                },
                {
                    stand: {},
                    project: (local) => go(`${base(local)}/new`),
                },
            );
        }
    });

    it('under a base path the address keeps it', () =>
        visit(
            standIn(),
            async ({ project, open }) => {
                await open('/shop/old');
                assert.equal(
                    (await project.report({ page: 'new' })).at,
                    `${STAND}/shop/new?from=old`,
                );
            },
            {
                stand: { remoteBase: '/shop' },
                // The page reports to the path it knows: /report is outside /shop.
                project: () => ({
                    '/new': [
                        200,
                        {},
                        `<script>fetch('/shop/report', { method: 'POST',
                            body: JSON.stringify({ page: 'new', at: location.href }) })</script>`,
                    ],
                }),
            },
        ));

    it('to another site: the window goes there and it is said, without the path', async () => {
        const other = await startLocalProject();

        try {
            await visit(
                standIn(),
                async ({ open, left }) => {
                    await open('/go');
                    await other.report({ page: 'home' });
                    assert.deepEqual(left, [other.origin]);
                },
                { stand: {}, project: () => go(`${other.origin}/?code=secret`) },
            );
            await visit(
                standIn(),
                async ({ open, left }) => {
                    await open('/go');
                    await other.report({ page: 'home' });
                    assert.deepEqual(left, [other.origin]);
                },
                { project: () => go(`${other.origin}/?code=secret`) },
            );
        } finally {
            await other.close();
        }
    });

    it('back from another site: it is said that the stand itself got the request', async () => {
        // As a sign-in elsewhere does. Playwright does not route what the network redirects.
        const other = await startLocalProject(() => go(`${STAND}/callback?code=secret`));

        try {
            await visit(
                standIn(),
                async ({ open, errors }) => {
                    await open('/go');
                    await until('the line about the stand', () => errors.length > 0);
                    assert.match(errors[0] ?? '', /redirect from http:\/\/127\.0\.0\.1:\d+/);
                    assert.match(errors[0] ?? '', /https:\/\/stand\.example\.test itself/);
                    assert.doesNotMatch(errors.join('\n'), /secret/);
                },
                { stand: {}, project: () => go(`${other.origin}/go`) },
            );
        } finally {
            await other.close();
        }
    });

    it('a loop ends with an error, as in a browser', () =>
        visit(
            standIn(),
            async ({ open, errors, project }) => {
                await open('/loop');
                await until('the end of the loop', () => errors.length > 0);
                assert.match(errors[0] ?? '', /GET \/loop.*more than 20 redirects/);

                const asked = project.asked.length;

                await sleep(50);
                assert.equal(project.asked.length, asked);
            },
            { stand: {} },
        ));

    it('what cannot be repeated is refused with the reason, not shown as done', () =>
        visit(
            standIn(),
            async ({ project, open, errors }) => {
                await open('/tries');
                await project.report({ page: 'tries', done: true });
                await until('all the reasons', () => errors.length >= 3);

                const said = errors.join('\n');

                assert.match(said, /GET \/elsewhere.*another origin/);
                assert.match(said, /GET \/nowhere.*304.*Location/);
                assert.match(said, /POST \/again.*307/);
                assert.doesNotMatch(said, /secret/);
            },
            {
                stand: {},
                project: () => ({
                    '/elsewhere': [302, { location: 'https://cdn.example.test/a.png?sig=secret' }],
                    '/nowhere': [304, {}],
                    '/again': [307, { location: '/new' }],
                    '/tries': [
                        200,
                        {},
                        `<script>
                            const failed = (path) => fetch(path).then(() => false, () => true);
                            Promise.all([failed('/elsewhere'), failed('/nowhere')]).then((all) => {
                                fetch('/report', { method: 'POST',
                                    body: JSON.stringify({ page: 'tries', done: all.every(Boolean) }) });
                                submit('/again', 'a=1');
                            });
                        </script>`,
                    ],
                }),
            },
        ));

    it('an address of an app, as a sign-in in an app ends with, is refused with the reason', () =>
        visit(
            standIn(),
            async ({ open, errors }) => {
                await assert.rejects(open('/go'), /did not open/);
                assert.match(errors[0] ?? '', /GET \/go.*shop:.*app/);
                assert.doesNotMatch(errors[0] ?? '', /secret/);
            },
            { stand: {}, project: () => go('shop://done?code=secret') },
        ));
});

describe('A local project at the origin of a stand: cookies', () => {
    it('a form signs in and the page after it is made for the one who signed in', () =>
        visit(
            standIn(),
            async ({ project, open }) => {
                await open('/form');
                await project.report({ page: 'account' });

                const post = project.asked.find(({ method }) => method === 'POST');

                assert.equal(post?.body, 'user=test');
                assert.equal(post?.headers.origin, project.origin);
                assert.ok(post?.headers.referer?.startsWith(project.origin));
            },
            {
                stand: {},
                project: () => ({
                    '/form': [200, {}, "<script>submit('/enter', 'user=test')</script>"],
                    '/enter': [
                        303,
                        { location: '/account', 'set-cookie': 'session=synthetic; Path=/' },
                    ],
                }),
            },
        ));

    it('a sign-out takes the cookie away', () =>
        visit(
            standIn(),
            async ({ project, open }) => {
                await open('/enter');
                await project.report({ page: 'denied' });
                assert.deepEqual(
                    project.asked
                        .filter(({ path: at }) => at === '/leave' || at === '/account')
                        .map(({ headers }) => headers.cookie),
                    ['session=synthetic', undefined],
                );
            },
            {
                stand: {},
                project: () => ({
                    '/enter': [
                        303,
                        { location: '/leave', 'set-cookie': 'session=synthetic; Path=/' },
                    ],
                }),
            },
        ));

    it('a cookie of the whole domain goes to the local server only if that server set it', async () => {
        let seen: (string | undefined)[] = [];

        await visit(
            standIn(),
            async ({ project, open }) => {
                await open('/wide');
                await project.report({ page: 'waits' });

                const context = lastContext();

                assert.equal(context.jar[0]?.domain, '.example.test');
                // As a real site of the same domain would, visited in this window.
                context.keep({
                    name: 'sso',
                    value: 'real',
                    domain: '.example.test',
                    path: '/',
                    expires: -1,
                });
                await project.report({ page: 'home' });
                seen = project.asked
                    .filter(({ path: at }) => at === '/')
                    .map(({ headers }) => headers.cookie);
            },
            {
                stand: {},
                project: () => ({
                    '/wide': [
                        302,
                        { location: '/waits', 'set-cookie': 'wide=1; Domain=example.test; Path=/' },
                    ],
                    '/waits': [
                        200,
                        {},
                        `<script>fetch('/report', { method: 'POST', body: '{"page":"waits"}' })
                            .then(() => setTimeout(() => location.assign('/'), 50));</script>`,
                    ],
                }),
            },
        );
        assert.deepEqual(seen, ['wide=1']);
    });

    it('a cookie that the stand could not set is refused, and its value is not in the log', () =>
        visit(
            standIn(),
            async ({ project, open, errors }) => {
                await open('/wrong');
                await project.report({ page: 'home' });
                assert.deepEqual(lastContext().jar, []);
                assert.match(errors.join('\n'), /GET \/wrong.*cookie.*Domain/);
                assert.doesNotMatch(errors.join('\n'), /secret/);
            },
            {
                stand: {},
                project: () => ({
                    '/wrong': [
                        302,
                        { location: '/', 'set-cookie': 'session=secret; Domain=localhost' },
                    ],
                }),
            },
        ));

    it('the context blocks service workers, whose requests are not routed', async () => {
        const fake = createFakePlaywright();

        try {
            const playwright = loadPlaywright({ from: [fake.project] });

            await visit(playwright, ({ open }) => open('/data.json'), { stand: {} });
            await visit(playwright, ({ open }) => open('/data.json'));
            assert.deepEqual(
                fake
                    .calls()
                    .filter(({ call }) => call === 'newContext')
                    .map(({ serviceWorkers }) => serviceWorkers),
                ['block', undefined],
            );
        } finally {
            fake.remove();
        }
    });
});

describe('A local project at the origin of a stand: the dev loop', () => {
    it('Vite started again: the page is loaded again once the server answers', async () => {
        const lab = await startWebKitLab({ playwright: standIn(), headless: true });
        const first = await startLocalProject();
        let second: LocalProject | undefined;

        try {
            await lab.openPage({
                url: `${STAND}/hot`,
                profile: PROFILE,
                origin: {
                    remote: STAND,
                    local: first.origin,
                    logger: { request: () => undefined, error: () => undefined },
                },
            });
            await first.report({ page: 'hot', type: 'connected' });
            await first.close();
            await sleep(700);
            second = await startLocalProject(undefined, first.port);
            await second.report({ page: 'hot', type: 'connected' });
            await sleep(700);
            assert.equal(second.reports.filter(({ type }) => type === 'loaded').length, 1);
        } finally {
            await lab.close();
            await second?.close();
        }
    });

    it('a page that is left closes its socket, and nothing is loaded again', () =>
        visit(
            standIn(),
            async ({ project, open }) => {
                await open('/hot-then-home');
                await project.report({ page: 'home' });
                await until('the socket to close', () => project.openSockets() === 0);
                await sleep(700);
                assert.equal(project.asked.filter(({ path: at }) => at === '/').length, 1);
            },
            {
                stand: {},
                project: () => ({
                    '/hot-then-home': [
                        200,
                        {},
                        `<script>const s = new WebSocket('wss://stand.example.test/', 'vite-hmr');
                        s.onmessage = () => location.assign('/');</script>`,
                    ],
                }),
            },
        ));

    it('a socket on the port of the local server or of --hmr-port is routed too, another one is not', () =>
        visit(
            standIn(),
            async ({ project, open }) => {
                await open('/ports');
                await project.report({ page: 'ports', opened: true });
                assert.equal(project.upgrades.length, 1);
            },
            {
                stand: {},
                project: (local) => ({
                    '/ports': [
                        200,
                        {},
                        `<script>const s = new WebSocket('${local.replace('http', 'ws')}/', 'vite-hmr');
                        s.onopen = () => fetch('/report', { method: 'POST',
                            body: JSON.stringify({ page: 'ports', opened: true }) });</script>`,
                    ],
                }),
            },
        ));

    it('a socket that the server refuses is closed for the page', () =>
        visit(
            standIn(),
            async ({ project, open }) => {
                await open('/refused');

                const { order } = await project.report({ page: 'refused' });

                assert.deepEqual(order, ['close']);
            },
            {
                stand: {},
                project: () => ({
                    '/refused': [
                        200,
                        {},
                        `<script>const order = []; const s = new WebSocket('wss://stand.example.test/chat');
                        s.onopen = () => order.push('open');
                        s.onclose = () => { order.push('close'); fetch('/report', { method: 'POST',
                            body: JSON.stringify({ page: 'refused', order }) }); };</script>`,
                    ],
                }),
            },
        ));

    it('an endless event stream is refused with what to do, not left hanging', () =>
        visit(
            standIn(),
            async ({ project, open, errors }) => {
                await open('/listens');
                await project.report({ page: 'listens', failed: true });
                assert.match(errors[0] ?? '', /GET \/events.*event-stream.*without --remote/);
            },
            {
                stand: {},
                project: () => ({
                    '/events': [200, { 'content-type': 'text/event-stream' }, 'data: 1\n\n'],
                    '/listens': [
                        200,
                        {},
                        `<script>fetch('/events').catch(() => fetch('/report', { method: 'POST',
                            body: JSON.stringify({ page: 'listens', failed: true }) }));</script>`,
                    ],
                }),
            },
        ));

    it('the terminal shows the requests, without queries and without the quiet ones', () =>
        visit(
            standIn(),
            async ({ project, open, lines }) => {
                await open('/old?token=secret');
                await project.report({ page: 'new' });
                assert.deepEqual(lines.slice(0, 2), ['302 GET /old', '200 GET /new']);
                assert.equal(
                    lines.some((line) => line.includes('/report')),
                    false,
                );
                assert.doesNotMatch(lines.join('\n'), /secret/);
            },
            { stand: { quietPrefixes: ['/report'] } },
        ));

    it('--forwarded: the server is told about the stand', () =>
        visit(
            standIn(),
            async ({ project, open }) => {
                await open('/');

                const headers = project.asked[0]?.headers;

                assert.equal(headers?.['x-forwarded-host'], 'stand.example.test');
                assert.equal(headers?.['x-forwarded-proto'], 'https');
            },
            { stand: { forwardedHeaders: true } },
        ));
});

describe('parseSetCookie', () => {
    const AT = `${STAND}/shop/cart`;
    const NOW = Date.UTC(2026, 11, 24);
    const parse = (header: string, url = AT) => parseSetCookie(header, url, NOW);

    it('takes the attributes as a browser does, and what is not given from the page', () => {
        assert.deepEqual(parse('a=b=c; HttpOnly; Secure; SameSite=lax; Path=/x; Unknown'), {
            kind: 'kept',
            cookie: {
                name: 'a',
                value: 'b=c',
                domain: 'stand.example.test',
                path: '/x',
                httpOnly: true,
                secure: true,
                sameSite: 'Lax',
            },
        });
        assert.deepEqual(parse('a='), {
            kind: 'kept',
            cookie: {
                name: 'a',
                value: '',
                domain: 'stand.example.test',
                path: '/shop',
                httpOnly: false,
                secure: false,
            },
        });
        const [top, wide] = [parse('a=1', `${STAND}/cart`), parse('a=1; Domain=.Example.test')];

        assert.equal(top.kind === 'kept' && top.cookie.path, '/');
        assert.equal(wide.kind === 'kept' && wide.cookie.domain, '.example.test');
    });

    it('its end: Max-Age before Expires, a date of the past takes it away, nonsense is ignored', () => {
        const seconds = NOW / 1000;

        for (const [header, kind, expires] of [
            ['a=1; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'kept', seconds + 60],
            ['a=1; Max-Age=0', 'gone', 0],
            ['a=1; Max-Age=-1', 'gone', 0],
            ['a=1; Expires=Thu, 01 Jan 1970 00:00:01 GMT', 'gone', 1],
            ['a=1; Expires=Fri, 25 Dec 2026 00:00:00 GMT', 'kept', seconds + 86_400],
            ['a=1; Max-Age=soon; Expires=never', 'kept', undefined],
        ] as const) {
            const parsed = parse(header);

            assert.ok(parsed.kind !== 'refused', header);
            assert.deepEqual([parsed.kind, parsed.cookie.expires], [kind, expires], header);
        }
    });

    it('refuses what a browser would', () => {
        for (const header of [
            'nothing',
            '=value',
            'a=1; Domain=localhost',
            'a=1; Domain=test',
            'a=1; Domain=other.example.test',
            'a=1; Domain=ample.test',
            '__Secure-a=1',
            '__Host-a=1; Secure',
            '__Host-a=1; Secure; Path=/; Domain=stand.example.test',
        ]) {
            assert.equal(parse(header).kind, 'refused', header);
        }
        assert.equal(parse('a=1; Secure', 'http://stand.example.test/').kind, 'refused');
        assert.equal(parse('__Host-a=1; Secure; Path=/').kind, 'kept');
        assert.equal(parse('a=1; Domain=localhost', 'http://localhost:3000/').kind, 'kept');
    });
});

describe('redirectPage', () => {
    it('cannot be left by what is in the address, and keeps the part after #', () => {
        assert.doesNotMatch(
            redirectPage('https://a.test/"</script><b>').slice(23, -9),
            /<|[^\\]"</,
        );
        assert.match(redirectPage('https://a.test/x'), /location\.hash/);
        assert.doesNotMatch(redirectPage('https://a.test/x#y'), /location\.hash/);
    });
});

describe('loadPlaywright for the origin of a stand', () => {
    it('needs 1.60, the first one that tells the protocols of a socket', () => {
        const old = createFakePlaywright({ version: '1.59.0' });

        try {
            assert.equal(loadPlaywright({ from: [old.project] }).version, '1.59.0');
            assert.throws(
                () => loadPlaywright({ from: [old.project], routing: true }),
                /1\.59\.0.*--remote.*1\.60.*npm install --save-dev playwright@\^1\.60/,
            );
            assert.equal(
                loadPlaywright({ from: [shared.project], routing: true }).version,
                '1.66.1',
            );
        } finally {
            old.remove();
        }
    });
});
