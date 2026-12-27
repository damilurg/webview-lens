// Characterization of `keepFocusedInputVisible` (webview-lens/viewport): when it scrolls and when it
// leaves the page alone. The numbers are those of the iPhone 17 Pro case in viewport.test.ts, but
// the DOM here is a double: this is covered by tests only, not checked on a phone.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { keepFocusedInputVisible, type ViewportWindow } from '../../src/viewport/index.ts';

type Listener = () => void;

const GLOBALS = ['document', 'HTMLElement', 'getComputedStyle', 'window'] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();

const define = (name: string, value: unknown) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

/** An element whose position the test sets; `editable: false` is a button or a paragraph. */
class FakeField {
    parentElement = null;
    rect: { top: number; bottom: number };
    private readonly editable: boolean;

    constructor(rect: { top: number; bottom: number }, editable = true) {
        this.rect = rect;
        this.editable = editable;
    }
    matches() {
        return this.editable;
    }
    contains() {
        return false;
    }
    getBoundingClientRect() {
        return this.rect;
    }
}

const setup = (visualHeight = 508) => {
    const documentListeners = new Map<string, Set<Listener>>();
    const viewportListeners = new Map<string, Set<Listener>>();
    const scrolls: unknown[] = [];
    const add = (map: Map<string, Set<Listener>>) => (type: string, listener: Listener) => {
        map.set(type, (map.get(type) ?? new Set()).add(listener));
    };
    const remove = (map: Map<string, Set<Listener>>) => (type: string, listener: Listener) => {
        map.get(type)?.delete(listener);
    };
    const doc = {
        activeElement: null as FakeField | null,
        compatMode: 'CSS1Compat',
        documentElement: { clientHeight: 874, getBoundingClientRect: () => ({ top: 0 }) },
        addEventListener: add(documentListeners),
        removeEventListener: remove(documentListeners),
        elementFromPoint: () => null,
    };
    const win: ViewportWindow = {
        innerHeight: 874,
        innerWidth: 402,
        visualViewport: {
            height: visualHeight,
            offsetTop: 0,
            pageTop: 0,
            addEventListener: add(viewportListeners),
            removeEventListener: remove(viewportListeners),
        },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
    };

    define('document', doc);
    define('HTMLElement', FakeField);
    define('getComputedStyle', () => ({ position: 'static' }));
    define('window', { scrollY: 0, scrollBy: (options: unknown) => scrolls.push(options) });

    const fire = (map: Map<string, Set<Listener>>, type: string) => {
        for (const listener of map.get(type) ?? []) listener();
    };
    const count = (map: Map<string, Set<Listener>>) =>
        [...map.values()].reduce((sum, set) => sum + set.size, 0);

    return {
        doc,
        win,
        scrolls,
        focusIn: () => fire(documentListeners, 'focusin'),
        panViewport: () => fire(viewportListeners, 'scroll'),
        listeners: () => count(documentListeners) + count(viewportListeners),
    };
};

beforeEach(() => {
    for (const name of GLOBALS) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    mock.timers.enable({ apis: ['setTimeout'] });
});

afterEach(() => {
    mock.timers.reset();
    for (const name of GLOBALS) {
        const descriptor = saved.get(name);

        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        if (!descriptor) Reflect.deleteProperty(globalThis, name);
    }
});

describe('keepFocusedInputVisible', () => {
    it('scrolls a field under the keyboard to the middle of what is visible, 350 ms after focus', () => {
        const { doc, win, scrolls, focusIn } = setup(508);

        doc.activeElement = new FakeField({ top: 600, bottom: 640 });
        keepFocusedInputVisible({ win });
        focusIn();
        mock.timers.tick(349);
        assert.deepEqual(scrolls, []);
        mock.timers.tick(1);
        // Centre of the field 620, centre of the band 0–508 is 254.
        assert.deepEqual(scrolls, [{ top: 366, behavior: 'smooth' }]);
    });

    it('leaves a field that is visible alone, and so a button or any element that is no text field', () => {
        const { doc, win, scrolls, focusIn } = setup(508);

        keepFocusedInputVisible({ win });
        doc.activeElement = new FakeField({ top: 100, bottom: 140 });
        focusIn();
        mock.timers.tick(350);
        doc.activeElement = new FakeField({ top: 600, bottom: 640 }, false);
        focusIn();
        mock.timers.tick(350);
        doc.activeElement = null;
        focusIn();
        mock.timers.tick(350);

        assert.deepEqual(scrolls, []);
    });

    it('while iOS keeps panning the visual viewport it waits until the page is still for 200 ms', () => {
        const { doc, win, scrolls, panViewport } = setup(508);

        doc.activeElement = new FakeField({ top: 600, bottom: 640 });
        keepFocusedInputVisible({ win });
        panViewport();
        mock.timers.tick(150);
        panViewport();
        mock.timers.tick(150);
        assert.deepEqual(scrolls, [], 'each pan restarts the wait');
        mock.timers.tick(50);
        assert.equal(scrolls.length, 1);
    });

    it('stop() removes every listener and cancels the check that is waiting for the page to settle', () => {
        const { doc, win, scrolls, listeners, panViewport } = setup(508);

        doc.activeElement = new FakeField({ top: 600, bottom: 640 });

        const stop = keepFocusedInputVisible({ win });

        assert.equal(listeners(), 3);
        panViewport();
        stop();
        mock.timers.tick(1000);

        assert.equal(listeners(), 0);
        assert.deepEqual(scrolls, []);
    });

    it('checks after every focus, also when the next one comes before the first check', () => {
        const { doc, win, scrolls, focusIn } = setup(508);

        doc.activeElement = new FakeField({ top: 600, bottom: 640 });
        keepFocusedInputVisible({ win });
        focusIn();
        mock.timers.tick(200);
        focusIn();
        mock.timers.tick(150);
        assert.equal(scrolls.length, 1, '350 ms after the first focus');
        mock.timers.tick(200);
        assert.equal(scrolls.length, 2, '350 ms after the second focus');
    });

    it('stop() right after a focus does not scroll the page 350 ms later', () => {
        const { doc, win, scrolls, focusIn } = setup(508);

        doc.activeElement = new FakeField({ top: 600, bottom: 640 });

        const stop = keepFocusedInputVisible({ win });

        focusIn();
        stop();
        mock.timers.tick(1000);

        assert.deepEqual(scrolls, []);
    });

    it('stop() cancels the check of every focus that is still waiting, not only of the last one', () => {
        const { doc, win, scrolls, focusIn } = setup(508);

        doc.activeElement = new FakeField({ top: 600, bottom: 640 });

        const stop = keepFocusedInputVisible({ win });

        focusIn();
        mock.timers.tick(200);
        focusIn();
        stop();
        mock.timers.tick(1000);

        assert.deepEqual(scrolls, []);
    });
});
