import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fileName, pageName } from '../src/cli/audit-report.ts';
import { type CheckRun, junitXml } from '../src/core/check-report.ts';

const RUN: CheckRun = {
    name: 'keyboard-overlay-pay-iphone-16-pro',
    properties: { device: 'iphone-16-pro@1', os: 'linux' },
    cases: [
        { of: 'input#a', name: 'focus', status: 'pass', detail: 'the field is visible' },
        { of: 'input#a', name: 'sticky', status: 'warn', detail: 'div#bar is under the keyboard' },
        {
            of: 'input#a',
            name: 'button',
            status: 'fail',
            detail: 'button#pay is 403 px under',
            files: ['1-input-a-portrait.png'],
        },
        { of: 'input#a', name: 'scroll', status: 'n/a', detail: 'nothing scrolls' },
    ],
    startedAt: new Date('2026-12-24T10:11:12.345Z'),
    seconds: 1.23456,
};

describe('JUnit XML', () => {
    it('a failure, a warning and what was not checked are three different things', () => {
        assert.equal(
            junitXml(RUN),
            `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="webview-lens audit" tests="4" failures="1" errors="0" skipped="1" time="1.235">
  <testsuite name="keyboard-overlay-pay-iphone-16-pro" tests="4" failures="1" errors="0" skipped="1" time="1.235" timestamp="2026-12-24T10:11:12">
    <properties>
      <property name="device" value="iphone-16-pro@1"/>
      <property name="os" value="linux"/>
    </properties>
    <testcase classname="input#a" name="focus"/>
    <testcase classname="input#a" name="sticky"><system-out>Look at it: div#bar is under the keyboard</system-out></testcase>
    <testcase classname="input#a" name="button"><failure message="button#pay is 403 px under">button#pay is 403 px under
1-input-a-portrait.png</failure></testcase>
    <testcase classname="input#a" name="scroll"><skipped message="nothing scrolls"/></testcase>
  </testsuite>
</testsuites>
`,
        );
    });

    it('an audit that did not run is an error of one test, not an empty suite that passes', () => {
        const xml = junitXml({ ...RUN, cases: [], error: 'WebKit did not start' });

        assert.match(xml, /tests="1" failures="0" errors="1" skipped="0"/);
        assert.match(
            xml,
            /<testcase classname="keyboard-\S+" name="the audit itself"><error message="WebKit did not start">/,
        );
    });

    it('a page names its elements itself: nothing of it becomes markup or breaks the document', () => {
        const xml = junitXml({
            ...RUN,
            cases: [
                {
                    of: 'input#a"><x',
                    name: 'focus',
                    status: 'fail',
                    detail: `]]> & <b>\u0000\u001b[31m\ufffe\ud800 é 🙂`,
                },
            ],
        });

        assert.match(xml, /classname="input#a&quot;&gt;&lt;x"/);
        assert.match(xml, /<failure message="\]\]&gt; &amp; &lt;b&gt;\[31m é 🙂">/);
    });
});

describe('the name of a report', () => {
    it('comes from the path, without the query and what looks like a key', () => {
        for (const [url, expected] of [
            ['http://localhost:3000', 'index'],
            ['http://localhost:3000/?token=SYNTH', 'index'],
            ['http://localhost:3000/orders/12/', 'orders-12'],
            ['http://localhost:3000/Shop/Cart.html#pay', 'shop-cart-html'],
            ['http://localhost:3000/заказы/мои', 'заказы-мои'],
            ['http://localhost:3000/100%', '100'],
            ['http://localhost:3000/reset/9f8e7d6c5b4a39281706f5e4d3c2b1a0', 'reset-redacted'],
        ] as const) {
            assert.equal(pageName(url, undefined), expected, url);
        }
    });

    it('--name wins, and cannot lead out of the folder', () => {
        assert.equal(pageName('http://localhost/a', 'Checkout, step 2'), 'checkout-step-2');
        assert.equal(pageName('http://localhost/a', '../../etc'), 'etc');
        assert.throws(() => pageName('http://localhost/a', '..'), /--name "\.\."/);
        assert.equal(fileName('a'.repeat(200)).length, 80);
        assert.equal(fileName('Cafe\u0301'), fileName('Caf\u00e9'));
    });
});
