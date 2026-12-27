// What an audit says about one field, from the numbers alone: no browser, no phone.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    type Box,
    type CheckName,
    formatKeyboardAudit,
    judgeField,
    type KeyboardAudit,
    type KeyboardReading,
    keyboardSignals,
    summaryOfAudit,
} from '../src/core/keyboard-audit.ts';

const box = (over: Partial<Box> = {}): Box => ({
    name: 'button#pay',
    top: 100,
    bottom: 140,
    room: 0,
    ...over,
});

/** 278 px are left of a page of 681. */
const reading = (over: Partial<KeyboardReading> = {}): KeyboardReading => ({
    visibleTop: 0,
    visibleBottom: 278,
    focus: { ...box({ name: 'input#email' }), clearTop: 0, clearBottom: 278 },
    bars: [],
    buttons: [],
    end: null,
    ...over,
});

const field = (over: Partial<NonNullable<KeyboardReading['focus']>>): KeyboardReading =>
    reading({
        focus: { ...box({ name: 'input#email' }), clearTop: 0, clearBottom: 278, ...over },
    });

const checkOf = (name: CheckName, open: KeyboardReading, turned?: KeyboardReading) => {
    const found = judgeField({ open, ...(turned ? { turned } : {}) }).find(
        (check) => check.name === name,
    );

    assert.ok(found, name);

    return found;
};

describe('judgeField', () => {
    it('focus: visible, only after a scroll, covered for good', () => {
        assert.equal(checkOf('focus', field({ top: 238, bottom: 278 })).status, 'pass');

        const reachable = checkOf('focus', field({ top: 500, bottom: 540, room: 262 }));

        assert.equal(reachable.status, 'warn');
        assert.match(reachable.detail, /262 px under the keyboard.*can be scrolled up/);

        const covered = checkOf('focus', field({ top: 500, bottom: 540, room: 200 }));

        assert.equal(covered.status, 'fail');
        assert.match(covered.detail, /62 px stay under it.*--wl-scroll-room/);
    });

    it('focus: a rounded pixel is no problem, and neither is a field taller than what is left', () => {
        assert.equal(checkOf('focus', field({ top: 238.6, bottom: 278.6 })).status, 'pass');
        assert.equal(checkOf('focus', field({ top: 0, bottom: 500 })).status, 'pass');
        assert.equal(checkOf('focus', field({ top: 60, bottom: 500 })).status, 'fail');
    });

    it('focus: lost when the keyboard opened, or scrolled out at the top', () => {
        assert.match(checkOf('focus', reading({ focus: null })).detail, /lost the focus/);
        assert.equal(checkOf('focus', reading({ focus: null })).status, 'fail');

        const above = checkOf('focus', field({ top: -80, bottom: -40 }));

        assert.equal(above.status, 'warn');
        assert.match(above.detail, /above the visible part/);
    });

    it('sticky: a bar over the field, a bar under the keyboard, no bar at all', () => {
        assert.equal(checkOf('sticky', field({})).status, 'n/a');
        assert.equal(checkOf('sticky', field({ clearTop: 56 })).status, 'pass');

        const behind = checkOf('sticky', field({ clearBottom: 120 }));

        assert.equal(behind.status, 'fail');
        assert.match(behind.detail, /behind a fixed or sticky bar.*20 px/);
        assert.equal(checkOf('sticky', field({ clearBottom: 120, room: 20 })).status, 'warn');
        assert.equal(checkOf('sticky', field({ clearTop: 110 })).status, 'warn');

        const under = checkOf(
            'sticky',
            reading({ bars: [box({ name: 'nav.tabs', top: 621, bottom: 681 })] }),
        );

        assert.equal(under.status, 'warn');
        assert.match(under.detail, /nav\.tabs is under the keyboard/);
        assert.equal(checkOf('sticky', reading({ bars: [box()] })).status, 'pass');
    });

    it('sticky: a field under the keyboard says nothing about the bars', () => {
        const check = checkOf('sticky', field({ top: 500, bottom: 540, clearBottom: 200 }));

        assert.equal(check.status, 'n/a');
        assert.match(check.detail, /field itself is under the keyboard/);
    });

    it('button: each one counts and the worst decides; gone is not covered', () => {
        assert.equal(checkOf('button', reading()).status, 'n/a');
        assert.equal(checkOf('button', reading({ buttons: [box()] })).status, 'pass');

        const reached = checkOf(
            'button',
            reading({ buttons: [box({ top: 600, bottom: 640, room: 400 })] }),
        );

        assert.equal(reached.status, 'pass');
        assert.match(reached.detail, /after scrolling/);

        const both = checkOf(
            'button',
            reading({ buttons: [box(), box({ name: 'button#next', top: 621, bottom: 681 })] }),
        );

        assert.equal(both.status, 'fail');
        assert.match(both.detail, /button#next.*403 px/);

        const gone = checkOf('button', reading({ buttons: [{ ...box(), gone: true }] }));

        assert.equal(gone.status, 'warn');
        assert.match(gone.detail, /not shown while the keyboard is open/);
    });

    it('scroll: a control at the end that cannot be reached is a problem, a text is worth a look', () => {
        const end = { ...box({ top: 641, bottom: 681 }), control: true };

        assert.equal(checkOf('scroll', reading()).status, 'n/a');
        assert.equal(checkOf('scroll', reading({ end: { ...end, room: 403 } })).status, 'pass');
        assert.equal(checkOf('scroll', reading({ end })).status, 'fail');
        assert.equal(
            checkOf('scroll', reading({ end: { ...end, control: false } })).status,
            'warn',
        );
    });

    it('orientation: judged by the reading after the turn, n/a without one', () => {
        const low = field({ top: 200, bottom: 240 });

        assert.equal(checkOf('orientation', low).status, 'n/a');
        assert.equal(checkOf('orientation', low, low).status, 'pass');
        assert.equal(
            checkOf('orientation', low, {
                ...low,
                visibleBottom: 129,
                focus: { ...box(), top: 200, bottom: 240, clearTop: 0, clearBottom: 129 },
            }).status,
            'fail',
        );
        assert.match(
            checkOf('orientation', low, reading({ focus: null })).detail,
            /lost the focus/,
        );
    });
});

describe('the report', () => {
    const audit = (over: Partial<KeyboardAudit> = {}): KeyboardAudit => ({
        mode: 'overlay',
        signals: keyboardSignals('overlay'),
        keyboard: { portrait: 403, landscape: 223 },
        fields: [{ field: 'input#email', checks: judgeField({ open: reading() }) }],
        skipped: 0,
        ...over,
    });

    it('a synthetic keyboard is never called native, and what iOS does by itself is not claimed', () => {
        for (const mode of ['overlay', 'resize'] as const) {
            const signals = keyboardSignals(mode);

            assert.equal(Object.values(signals).includes('native'), false, mode);
            assert.equal(signals.keyboard, 'simulated');
            assert.equal(signals.panning, 'unsupported');
            assert.equal(signals.safeArea, 'unsupported');

            const text = formatKeyboardAudit(audit({ mode, signals })).join('\n');

            assert.match(text, /synthetic/i);
            assert.match(text, /Not imitated.*panning/);
            assert.match(text, /not a pass on an iPhone/);
        }
    });

    it('a native one says so, and does not claim to have turned the phone', () => {
        const signals = keyboardSignals('native');
        const text = formatKeyboardAudit(
            audit({ mode: 'native', signals, keyboard: { portrait: 369 } }),
        ).join('\n');

        assert.equal(signals.keyboard, 'native');
        assert.equal(signals.orientation, 'unsupported');
        assert.match(text, /Real keyboard/);
        assert.doesNotMatch(text, /synthetic/i);
    });

    it('counts the problems and what to look at; without a field nothing has passed', () => {
        const fields = [
            {
                field: 'input#a',
                checks: judgeField({ open: field({ top: 500, bottom: 540, room: 0 }) }),
            },
            {
                field: 'input#b',
                checks: judgeField({ open: field({ top: 500, bottom: 540, room: 300 }) }),
            },
        ];

        assert.deepEqual(summaryOfAudit(audit({ fields })), { ok: false, failed: 1, warned: 1 });
        assert.equal(summaryOfAudit(audit()).ok, true);
        assert.equal(summaryOfAudit(audit({ fields: [] })).ok, false);
    });

    it('says how many fields were left out', () => {
        assert.match(formatKeyboardAudit(audit({ skipped: 3 })).join('\n'), /3 more fields/);
    });
});
