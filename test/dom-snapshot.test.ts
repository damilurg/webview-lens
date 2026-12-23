import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    decodeDomSnapshot,
    type DomNode,
    domSnapshotScript,
    renderDom,
} from '../src/node/dom-snapshot.ts';
import { REDACTED } from '../src/node/redact.ts';
import { parseJson } from '../src/shared/decode.ts';

/** The part of a DOM node the page script reads. */
interface FakeNode {
    nodeType: number;
    data?: string;
    localName?: string;
    childNodes: FakeNode[];
    textContent: string;
    getAttributeNames(): string[];
    getAttribute(name: string): string | null;
    [property: string]: unknown;
}

const leaf = (nodeType: number, data: string): FakeNode => ({
    nodeType,
    data,
    childNodes: [],
    textContent: nodeType === 3 ? data : '',
    getAttributeNames: () => [],
    getAttribute: () => null,
});
const comment = (data: string): FakeNode => leaf(8, data);

/** An element; `props` are live properties that differ from the attributes (a typed value). */
const el = (
    localName: string,
    attributes: Record<string, string> = {},
    children: readonly (FakeNode | string)[] = [],
    props: Record<string, unknown> = {},
): FakeNode => {
    const childNodes = children.map((child) =>
        typeof child === 'string' ? leaf(3, child) : child,
    );

    return {
        nodeType: 1,
        localName,
        childNodes,
        textContent: childNodes.map((child) => child.textContent).join(''),
        getAttributeNames: () => Object.keys(attributes),
        getAttribute: (name) => attributes[name] ?? null,
        ...props,
    };
};

const descendants = (node: FakeNode): FakeNode[] => [
    node,
    ...node.childNodes.flatMap((child) => descendants(child)),
];

/** Runs the page script as the WebView would, and decodes what it answers. */
const snapshot = (
    root: FakeNode,
    { selector, visibility = 'visible' }: { selector?: string; visibility?: string } = {},
) => {
    const document = {
        documentElement: root,
        visibilityState: visibility,
        querySelectorAll: (query: string) => {
            if (query === '!!') throw new Error("'!!' is not a valid selector");

            return descendants(root).filter(
                (node) => node.localName === query || `#${node.getAttribute('id')}` === query,
            );
        },
    };
    const run = new Function('document', 'location', `return ${domSnapshotScript(selector)};`);
    const answer: unknown = run(document, { href: 'https://stand.example.test/a?t=SYNTH#x' });

    assert.equal(typeof answer, 'string');

    return decodeDomSnapshot(parseJson(String(answer)));
};

const html = (...children: (FakeNode | string)[]): string =>
    renderDom(snapshot(el('html', {}, children))?.nodes ?? []).html;

// Synthetic secrets, SYNTH in each; the long ones look like real keys. None of them is real.
const OPAQUE = 'sk_live_SYNTH51Hx9aB2cD3eF4g';
const BASE64 = 'U1lOVEg/YWJj+GVmZ2hpamtsbW5vcHFyc3R1dnd4eXo9MTIzNA==';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU5USDExIn0.c2lnU1lOVEgxMQ';

/** Elements, each with a secret in another place of the DOM. */
const LEAKY: readonly FakeNode[] = [
    // Form values: typed, preset, hidden.
    el('input', { type: 'password', name: 'pw' }, [], { value: 'SYNTH1' }),
    el('input', { type: 'text', name: 'nick', value: 'SYNTH-old' }, [], { value: 'SYNTH2' }),
    el('input', { type: 'hidden', name: 'ref', value: 'SYNTH3' }, [], { value: 'SYNTH3' }),
    el('input', { type: 'checkbox', name: 'c', value: 'SYNTH4' }, [], { value: 'SYNTH4' }),
    el('textarea', { name: 'note' }, ['SYNTH5'], { value: 'SYNTH5 typed' }),
    el('ion-input', { value: 'SYNTH6' }),
    el('div', { contenteditable: '' }, [el('p', {}, ['SYNTH43'])]),
    el('button', { name: 'go', value: 'SYNTH7' }, ['Go']),
    // Attributes named after a secret, or mirroring a value.
    el('div', { 'data-token': 'SYNTH8' }),
    el('div', { 'data-otp': 'SYNTH9' }),
    el('div', { 'data-user-auth': 'SYNTH10' }),
    el('div', { 'data-initial-value': 'SYNTH11' }),
    el('script', { nonce: 'SYNTH12', src: '/app.js' }),
    // Attributes whose value holds a secret.
    el('div', { 'data-state': '{"accessToken":"SYNTH13","step":2}' }),
    el('div', { 'x-data': "{ apiKey: 'SYNTH14' }" }),
    el('div', { 'data-session': '{"tokens":{"access":"SYNTH47"},"list":[["pwd","SYNTH47"]]}' }),
    el('div', { 'data-state': '{"tokens":{"access":"SYNTH48"},"list":[["pwd","SYNTH48"]]}' }),
    el('div', { 'data-store': String.raw`{"user":"{\"accessToken\":\"SYNTH46 a\\\"SYNTH46\"}"}` }),
    el('div', { 'data-key': OPAQUE }),
    el('div', { 'data-blob': BASE64 }),
    el('div', { title: `got ${JWT}` }),
    el('div', { 'aria-label': 'Authorization: Bearer SYNTH15' }),
    // Inline scripts, handlers, embedded documents, raw text the browser keeps unparsed.
    el('script', {}, ['window.cfg = { ticket: "SYNTH16" }']),
    el('script', { id: '__NEXT_DATA__', type: 'application/json' }, ['{"code":"SYNTH17"}']),
    el('style', {}, ['.a { background: url(/i?sig=SYNTH18) }']),
    el('noscript', {}, ['<img alt="SYNTH19" src="https://px.example.test/">']),
    el('div', { onclick: "go('SYNTH20')" }),
    el('a', { href: "javascript:go('SYNTH21')" }, ['x']),
    el('iframe', { srcdoc: '<p>SYNTH22</p>' }),
    comment(' debug: SYNTH23 '),
    // Meta tags.
    el('meta', { name: 'csrf-token', content: 'SYNTH24' }),
    el('meta', { property: 'app:api_key', content: 'SYNTH25' }),
    el('meta', { name: 'app-auth', content: 'SYNTH26' }),
    el('meta', { 'http-equiv': 'refresh', content: '0; url=/in?ticket=SYNTH27' }),
    // Addresses: absolute, relative, a bare query, a fragment, several in one attribute, a path.
    el('a', { href: 'https://user:SYNTH28@a.example.test/x?ticket=SYNTH28#code=SYNTH28' }),
    el('a', { href: '/confirm?SYNTH29' }),
    el('a', { href: '#/cabinet?code=SYNTH30' }),
    el('img', { srcset: '/a.png?s=SYNTH31 1x, https://cdn.example.test/a.png?s=SYNTH31 2x' }),
    el('form', { action: 'pay?order=SYNTH32' }),
    el('a', { href: `/reset/${OPAQUE}` }),
    el('div', { 'data-url': '/api/file?ticket=SYNTH33' }),
    el('div', { 'data-next': '/confirm?SYNTH44', title: 'to /magic#SYNTH44' }),
    el('a', { href: '//anna:SYNTH45@a.example.test/in', 'data-to': '%2Fin%3Ft%3DSYNTH45' }),
    el('div', { style: 'background: url("/i.png?sig=SYNTH34")' }),
    el('img', { src: 'data:image/png;base64,SYNTH35' }),
    // Text: a pair, a pair split over text nodes (React) or elements, a named element, a link.
    el('p', {}, ['token: SYNTH36']),
    el('p', {}, ['password: ', comment(' '), 'SYNTH37']),
    el('p', {}, [el('b', {}, ['Session ID:']), 'SYNTH38']),
    el('code', { id: 'api-key' }, ['SYNTH39']),
    el('p', {}, ['Open /in?ticket=SYNTH40 or https://a.example.test/in?t=SYNTH40']),
    el('p', {}, [`Your key ${OPAQUE} is ready`]),
    el('pre', {}, ['sid=SYNTH41; theme=dark']),
    el('pre', {}, [String.raw`{"body":"{\"b\":\"{\\\"pwd\\\":\\\"SYNTH47\\\"}\"}"}`]),
    el('div', {}, [], { shadowRoot: el('x', {}, [el('input', {}, [], { value: 'SYNTH42' })]) }),
];

describe('read_dom: secrets', () => {
    it('no synthetic secret survives, in any of the places a page keeps one', () => {
        for (const node of LEAKY) {
            const text = html(node);

            assert.doesNotMatch(text, /SYNTH|U1lOVEg|eyJ|YWJj|MTIz/, text);
        }
    });

    it('PINs, one-time codes and card data: in elements, attributes and labels named so', () => {
        for (const node of [
            el('div', { 'data-pin': '77977', 'data-card-number': '77977' }),
            el('span', { id: 'card-number' }, ['7797 7977 9779 7797']),
            el('span', { id: 'otp-code' }, ['779 779']),
            el('p', {}, [el('b', {}, ['Card number:']), '7797 7977 9779 7797']),
            el('p', {}, ['OTP: ', comment(' '), '77977']),
            el('p', {}, ['Your PIN: 77977']),
            el('script', { id: 's', 'data-form': '{"cvv":"77977","passcode":"77977"}' }),
        ]) {
            const text = html(node);

            assert.doesNotMatch(text, /77/, text);
        }
    });

    it('a button that pins, a pan area and a message about a PIN are read as they are', () => {
        for (const [node, shown] of [
            [el('button', { id: 'pin-button', 'data-id': '5' }, ['Pin']), /data-id="5">\n +Pin$/],
            [el('div', { id: 'pan-zoom', 'data-x': '5' }, ['Map']), /data-x="5">\n +Map$/],
            [el('p', { id: 'pin' }, ['Enter 4 digits']), /Enter 4 digits$/],
        ] as const) {
            assert.match(html(node), shown);
        }
    });

    it('a long value is redacted before it is cut, so the cut leaves no half of a token', () => {
        const text = html(el('p', {}, [`${'word '.repeat(56)}${JWT} ${'tail '.repeat(100)}`]));

        assert.doesNotMatch(text, /eyJ/);
        assert.match(text, /more characters\)/);
    });

    it('a value too long to check is not read at all', () => {
        const text = html(el('p', { title: `SYNTH${'x '.repeat(20_000)}` }));

        assert.doesNotMatch(text, /SYNTH/);
        assert.match(text, /not read/);
    });
});

describe('read_dom: what the agent needs stays', () => {
    it('structure, classes, state, visible text and addresses without the query', () => {
        const text = html(
            el('body', { class: 'page_root__a1B2c3D4e5F6g7H8 dark' }, [
                el('h1', { id: 'title' }, ['  Pay\n   for order  ']),
                el('form', { action: '/pay?order=1' }, [
                    el('input', { type: 'email', name: 'email', required: '' }, [], { value: '' }),
                    el('input', { type: 'checkbox', name: 'agree' }, [], {
                        value: 'on',
                        checked: true,
                    }),
                    el('input', { type: 'submit', value: 'Pay' }, [], { value: 'Pay' }),
                    el('select', { name: 'bank' }, [
                        el('option', { value: '1' }, ['First']),
                        el('option', { value: '2' }, ['Second'], { selected: true }),
                    ]),
                    el('p', { id: 'password-error', role: 'alert' }, ['Wrong password, try again']),
                    el('button', { disabled: '' }, ['Save & <close>']),
                ]),
                el('a', { href: 'https://a.example.test/help?from=1' }, ['Help']),
                el('script', { src: '/app.js' }, []),
                el('script', {}, ['boot()']),
            ]),
        );

        assert.equal(
            text,
            [
                '<html>',
                '  <body class="page_root__a1B2c3D4e5F6g7H8 dark">',
                '    <h1 id="title">',
                '      Pay for order',
                '    <form action="/pay">',
                '      <input type="email" name="email" required value="">',
                `      <input type="checkbox" name="agree" value="${REDACTED}" checked>`,
                '      <input type="submit" value="Pay">',
                '      <select name="bank">',
                '        <option value="1">',
                '          First',
                '        <option value="2" selected>',
                '          Second',
                '      <p id="password-error" role="alert">',
                '        Wrong password, try again',
                '      <button disabled>',
                '        Save &amp; &lt;close&gt;',
                '    <a href="https://a.example.test/help">',
                '      Help',
                '    <script src="/app.js">',
                '    <script> (6 characters, not shown)',
            ].join('\n'),
        );
    });

    it('the live value counts, not the attribute: a cleared field reads as empty', () => {
        assert.match(html(el('input', { value: 'old' }, [], { value: '' })), /<input value="">/);
        assert.match(
            html(el('input', { checked: '' }, [], { value: '', checked: false })),
            /<input value="">/,
        );
    });

    it('an open shadow root is read, before the children of its host', () => {
        const host = el('ion-button', {}, ['Pay'], {
            shadowRoot: el('x', {}, [el('slot')]),
        });

        assert.equal(
            html(host),
            ['<html>', '  <ion-button>', '    #shadow-root', '      <slot>', '    Pay'].join('\n'),
        );
    });
});

describe('read_dom: the page script', () => {
    const page = el('html', {}, [
        el('main', { id: 'app' }, [el('p', {}, ['one'])]),
        el('p', {}, ['two']),
    ]);

    it('a selector gives the first match and how many there are', () => {
        const result = snapshot(page, { selector: 'p' });

        assert.equal(result?.matches, 2);
        assert.equal(renderDom(result?.nodes ?? []).html, '<p>\n  one');
        assert.deepEqual(snapshot(page, { selector: '#none' })?.nodes, []);
    });

    it('a selector is data in the script, never code', () => {
        const source = domSnapshotScript('"); alert(1); ("');

        assert.doesNotThrow(() => new Function(source));
        assert.ok(source.includes(JSON.stringify('"); alert(1); ("')));
    });

    it('a wrong selector is an answer the agent can read', () => {
        assert.match(snapshot(page, { selector: '!!' })?.error ?? '', /not a valid selector/);
    });

    it('says when the page is hidden behind another screen', () => {
        assert.equal(snapshot(page)?.visible, true);
        assert.equal(snapshot(page, { visibility: 'hidden' })?.visible, false);
    });

    it('a huge page is counted in full and sent in part', () => {
        const result = snapshot(
            el(
                'html',
                {},
                Array.from({ length: 6000 }, () => el('i')),
            ),
        );

        assert.equal(result?.total, 6001);
        assert.equal(result?.nodes.length, 5000);
    });

    it('long texts stop the sending before the node limit does', () => {
        const long = 'word '.repeat(3000);
        const result = snapshot(
            el(
                'html',
                {},
                Array.from({ length: 100 }, () => el('p', {}, [long])),
            ),
        );

        assert.equal(result?.total, 201);
        assert.ok(JSON.stringify(result).length < 1_100_000);
    });

    it('an answer of another shape is no snapshot', () => {
        for (const input of [undefined, null, 'x', {}, { nodes: [{}] }, { nodes: [], url: 1 }]) {
            assert.equal(decodeDomSnapshot(input), undefined, JSON.stringify(input));
        }
    });
});

describe('renderDom', () => {
    it('stops at whole lines within the limit and says how many nodes it shows', () => {
        const nodes: DomNode[] = Array.from({ length: 100 }, () => ({ depth: 0, text: 'line' }));
        const result = renderDom(nodes, { maxLength: 52 });

        assert.equal(result.shown, 10);
        assert.equal(result.html.length, 49);
        assert.deepEqual(renderDom([]), { html: '', shown: 0 });
    });
});
