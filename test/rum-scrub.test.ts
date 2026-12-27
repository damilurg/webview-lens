import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
    cleanContext,
    cleanErrorFields,
    parseEnvelope,
    RUM_SCHEMA,
    toRouteTemplate,
} from '../src/rum/envelope.ts';
import { scrubText } from '../src/rum/scrub.ts';

/** A text of a page and what is left of it. Synthetic values. */
const TEXTS: readonly (readonly [text: string, clean: string])[] = [
    // Addresses.
    ['GET /pay?card=1#x failed', 'GET /pay failed'],
    ['at https://u:p@ss@h.example.test/in?f=fn(1)&t=S', 'at https://h.example.test/in'],
    ['open ?code=S1 or #access_token=S2 now', 'open  or  now'],
    ['next=%2Fin%3Fticket%3DS3 ok', 'next=%2Fin ok'],
    ['at f (/a.js?v=S:12:5)', 'at f (/a.js:12:5)'],
    ['at /src/App.tsx?t=17666:10:5\nnext', 'at /src/App.tsx:10:5\nnext'],
    ['GET /orders/900123/items/7 and /u/5.', 'GET /orders/:id/items/:id and /u/:id.'],
    ['at f (https://a.example.test/u/5:1:2)', 'at f (https://a.example.test/u/:id:1:2)'],
    // Data.
    ['got {"a":{"b":"}"}} at step 2', 'got [redacted] at step 2'],
    ['got {"a":"cut sho', 'got [redacted]'],
    [String.raw`got {"a":"1\"}","b":"SYNTH"} at step 2`, 'got [redacted] at step 2'],
    [String.raw`got {"a":"1\\"} at step 2`, 'got [redacted] at step 2'],
    ['got [1, 2]\nthen {"a":1} x', 'got [redacted]\nthen [redacted] x'],
    ["got {name: 'Ann } K'} here\nnext", 'got [redacted]\nnext'],
    ['got [1, "Ann"]', 'got [redacted]'],
    [String.raw`got {\"a\":\"Ann } K\"} x`, 'got [redacted]'],
    [
        `Unexpected token 'A', ..."{"a":"Ann"... is not valid JSON`,
        `Unexpected token 'A', ...[redacted]... is not valid JSON`,
    ],
    // Secrets under a name.
    ['Authorization: Basic S\nnext', 'Authorization: [redacted]\nnext'],
    ['accessToken=S&n=1, password: "a b"', 'accessToken=[redacted]&n=1, password: [redacted]'],
    ['pin: 1234, otp code: 5678', 'pin: [redacted], otp code: [redacted]'],
    ['sent bearer abc.def', 'sent [redacted]'],
    // People and numbers.
    ['to ann.k+1@mail.example.test, анна@почта.рф', 'to [redacted], [redacted]'],
    ['call +996 (700) 12-34-56 or 0700123456', 'call [redacted] or [redacted]'],
    ['id a1b2c3d4-0000-4000-8000-00000000abcd gone', 'id [redacted] gone'],
];

/** What an error is found by. */
const KEPT = [
    '',
    "Cannot read properties of undefined (reading 'name')",
    "items[0] is not a function. (In 'items[0]()', 'items[0]' is undefined)",
    '    at Object.foo [as bar] (https://a.example.test/_next/static/chunks/app/page-1a2b3c4d5e6f7a8b.js:1:23456)',
    'render@https://a.example.test/app.js:2:3\nglobal code@https://a.example.test/app.js:1:2',
    '    at node_modules/.pnpm/react-dom@19.2.0/node_modules/react-dom/index.js:12:5',
    '    at session.ts:10:5',
    'Minified React error #418; visit https://react.dev/errors/:id',
    'timeout of 30000 ms at 2026-12-25T02:50:51Z',
    'spinner: 5, mapping: 7, company: x',
    'Is this ok? Yes, 1/2 of HTTP/2 in /static/chunks/123.js and Chrome/126',
];

describe('scrubText', () => {
    it('cuts queries, data, secrets, e-mails and long numbers, and nothing around them', () => {
        for (const [text, clean] of TEXTS) assert.equal(scrubText(text), clean);
    });

    it('keeps messages, scripts, lines and columns', () => {
        for (const text of KEPT) assert.equal(scrubText(text), text);
    });

    it('changes nothing the second time: the server runs it again', () => {
        for (const [text] of TEXTS) assert.equal(scrubText(scrubText(text)), scrubText(text));
    });

    it('drops the end of a very long text at a word, so that no half of a secret stays', () => {
        const words = 'word '.repeat(1599);
        const clean = scrubText(`${words}ann@example.test`);

        assert.equal(clean, `${words.trimEnd()}…`);
        assert.equal(scrubText('x'.repeat(9000)), '…');
    });

    it('takes a time that grows with the text, whatever is in it', () => {
        const parts = [
            'a',
            '1',
            '{',
            '["',
            '{"a":',
            'eyJ-',
            'token=',
            'a@',
            'a@a.',
            '//',
            '?a=',
            '%3f',
            '"',
            '[1,',
            '.js?',
            'cookie:',
            '\\"',
            '{a:',
        ];

        for (const part of parts) {
            const text = part.repeat(8000 / part.length);
            const started = performance.now();

            for (let run = 0; run < 5; run += 1) scrubText(text);
            // A few milliseconds each on a laptop; a square of the length would take seconds.
            assert.ok(performance.now() - started < 1000, JSON.stringify(part));
        }
    });
});

describe('toRouteTemplate', () => {
    it('keeps templates and names of pages', () => {
        for (const route of [
            '/',
            '/event/:id',
            '/event/[id]/[...slug]',
            '/[[...all]]',
            '/shop/how-to-buy',
            '/step-2/v2',
        ]) {
            assert.equal(toRouteTemplate(route), route);
        }
    });

    it('replaces parts that are values: numbers, keys, e-mails, names in other scripts', () => {
        for (const [route, template] of [
            ['/orders/7?tab=1', '/orders/:id'],
            ['/p/3f2504e0-4f89-11d3-9a0c-0305e82c3301', '/p/:id'],
            ['/a/V1StGXR8_Z', '/a/:id'],
            ['/u/ann@example.test/edit', '/u/:id/edit'],
            ['/u/%D0%90%D0%BD%D0%BD%D0%B0', '/u/:id'],
            ['/order-1234567', '/:id'],
            ['/:996700123456', '/:id'],
            [`/${'k'.repeat(40)}`, '/:id'],
        ] as const) {
            assert.equal(toRouteTemplate(route), template);
        }
    });
});

describe('the envelope as the server reads it', () => {
    const envelope = {
        schema: RUM_SCHEMA,
        eventId: '0123456789abcdef0123456789abcdef',
        environment: 'production',
        runtime: 'browser',
    };

    it('takes every environment, runtime and fidelity it knows, and only the fields it knows', () => {
        for (const known of [
            ...['production', 'preview', 'development', 'lab', 'synthetic'].map((environment) => ({
                environment,
            })),
            ...['android-webview', 'ios-wkwebview', 'browser'].map((runtime) => ({ runtime })),
            { fidelity: 'native' },
            { fidelity: 'simulated' },
            { release: '1.5.0-rc.1+build_7' },
            { release: 'x'.repeat(64) },
        ]) {
            const event = { ...envelope, ...known };

            assert.deepEqual(parseEnvelope({ ...event, name: 'LCP', user: 'ann' }), event);
        }
    });

    it('a field that is not one of them makes the whole event broken, never a part of it', () => {
        for (const broken of [
            { schema: 'webview-lens/rum-0' },
            { eventId: 'ann@example.test' },
            { eventId: '0123456789ABCDEF0123456789ABCDEF' },
            { eventId: undefined },
            { environment: 'prod' },
            { environment: undefined },
            { runtime: 'webview' },
            { runtime: undefined },
            { fidelity: 'real' },
            { fidelity: null },
            { release: '' },
            { release: '1.0 beta' },
            { release: 'x'.repeat(65) },
            { release: 5 },
        ]) {
            assert.equal(parseEnvelope({ ...envelope, ...broken }), null, JSON.stringify(broken));
        }
        for (const schema of [undefined, 5, 'another/rum-1']) {
            assert.equal(parseEnvelope({ ...envelope, schema }), undefined);
        }
    });

    it('a key in the path is one by its length: with digits from 20 characters, in mixed case from 8', () => {
        assert.equal(toRouteTemplate('/a1b2c3d4e5f6g7h8i9jk/x'), '/:id/x');
        assert.equal(toRouteTemplate('/a1b2c3d4e5f6g7h8i9j/x'), '/a1b2c3d4e5f6g7h8i9j/x');
        assert.equal(toRouteTemplate('/a1B2c3D4'), '/:id');
        assert.equal(
            toRouteTemplate('/a1B2c3D/A1B2C3D4/a1b2c3d4/AbCdEfGh'),
            '/a1B2c3D/A1B2C3D4/a1b2c3d4/AbCdEfGh',
        );
    });

    it('an error keeps its known fields, each cut to its length after it is scrubbed', () => {
        const long = 'ab '.repeat(3000);
        const clean = cleanErrorFields({
            source: long,
            message: `password=SYNTH ${long}`,
            stack: long,
            file: long,
            line: 10,
            column: Number.NaN,
            answer: { iban: 'SYNTH' },
        });

        assert.deepEqual(
            Object.entries(clean).map(([name, value]) => [name, String(value).length]),
            [
                ['source', 100],
                ['message', 1000],
                ['stack', 4000],
                ['file', 300],
                ['line', 2],
            ],
        );
        assert.match(String(clean.message), /^password=\[redacted\] ab /);
        assert.deepEqual(cleanErrorFields({ message: 5, line: '10', column: Infinity }), {});
    });
});

describe('cleanContext', () => {
    it('drops tags that name the user or a secret, whatever their case and separators', () => {
        const dropped = [
            'userId',
            'user_id',
            'USER-ID',
            'id',
            'email',
            'userEmail',
            'phoneNumber',
            'firstName',
            'login',
            'iin',
            'access_token',
            'sessionId',
            'device.id',
            'card_number',
        ];
        const kept = [
            'env',
            'appVersion',
            'release',
            'locale',
            'theme',
            'author',
            'user_type',
            'authMethod',
            'deviceModel',
            'accountType',
            'grid',
            'pinned',
        ];
        const tags = Object.fromEntries([...dropped, ...kept].map((name) => [name, 'v']));

        assert.deepEqual(Object.keys(cleanContext(tags) ?? {}), kept.slice(0, 10));
        assert.deepEqual(
            Object.keys(
                cleanContext(Object.fromEntries(kept.slice(10).map((name) => [name, 1]))) ?? {},
            ),
            kept.slice(10),
        );
        assert.equal(cleanContext({ userId: 1, empty: null }), undefined);
        assert.equal(cleanContext(undefined), undefined);
    });

    it('scrubs a value before it is cut to length', () => {
        const value = `${'x'.repeat(110)} ann@example.test`;

        assert.equal(cleanContext({ note: value })?.note, `${'x'.repeat(110)} [redacted`);
    });
});

describe('the browser part of RUM in old engines', () => {
    const SRC = path.resolve(import.meta.dirname, '../src');

    /** The files `webview-lens/rum` is made of. */
    const listImported = (file: string, seen = new Set<string>()): Set<string> => {
        if (seen.has(file)) return seen;
        seen.add(file);
        for (const [, source = ''] of fs
            .readFileSync(file, 'utf8')
            .matchAll(/^(?:import|export)\b(?! type\b)[^;]*?from '(\.[^']+)';/gm)) {
            listImported(path.resolve(path.dirname(file), source), seen);
        }

        return seen;
    };

    it('has no lookbehind (iOS before 16.4 refuses the whole file) and no newer methods', () => {
        const files = [...listImported(path.join(SRC, 'rum/index.ts'))];

        assert.ok(files.includes(path.join(SRC, 'rum/scrub.ts')));
        // The rules for coding agents need newer engines: they stay on the server.
        assert.ok(!files.some((file) => file.includes(`${path.sep}node${path.sep}`)));
        for (const file of files) {
            assert.doesNotMatch(
                fs.readFileSync(file, 'utf8').replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, ''),
                /\(\?<[=!]|\.replaceAll\(|\.at\(|canParse|\.findLast|structuredClone|randomUUID|Object\.hasOwn|\?\?=|\|\|=|&&=/,
                path.relative(SRC, file),
            );
        }
    });

    it('the server part, with those rules, imports nothing of Node.js', () => {
        for (const file of listImported(path.join(SRC, 'rum/server.ts'))) {
            assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /from\s+['"]node:/, file);
        }
    });
});
