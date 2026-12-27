import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Cdp } from '../src/node/cdp.ts';
import { createCdpInspectorSession } from '../src/node/drivers/android.ts';
import { createIosInspectorSession } from '../src/node/drivers/ios/index.ts';
import { takeLabPicture } from '../src/node/lab-picture.ts';
import {
    canCaptureScreen,
    COVER_LIFETIME_MS,
    coverScript,
    decodeCover,
    UNCOVER_SCRIPT,
} from '../src/node/screenshot.ts';
import { parseJson } from '../src/shared/decode.ts';

/** The part of an element the page scripts touch, with a CSSStyleDeclaration of its own. */
const el = (
    localName: string,
    props: Record<string, unknown> = {},
    children: readonly FakeElement[] = [],
) => {
    const styles = new Map<string, { value: string; priority: string }>();
    const attributes: Record<string, string> = {};

    if (typeof props.contenteditable === 'string') {
        attributes.contenteditable = props.contenteditable;
    }

    return {
        localName,
        type: '',
        textContent: '',
        children,
        getAttribute: (name: string) => attributes[name] ?? null,
        style: {
            getPropertyValue: (name: string) => styles.get(name)?.value ?? '',
            getPropertyPriority: (name: string) => styles.get(name)?.priority ?? '',
            setProperty: (name: string, value: string, priority = '') => {
                styles.delete(name);
                if (value !== '') styles.set(name, { value, priority });
            },
        },
        ...props,
    };
};

interface FakeElement {
    localName: string;
    children: readonly FakeElement[];
    style: ReturnType<typeof el>['style'];
    [property: string]: unknown;
}

const descendants = (nodes: readonly FakeElement[]): FakeElement[] =>
    nodes.flatMap((node) => [node, ...descendants(node.children)]);

const root = (children: readonly FakeElement[]) => ({
    querySelectorAll: () => descendants(children),
});

/** A page that runs the scripts as the WebView would; its timers run when the test says so. */
const pageWith = (children: FakeElement[], visibility = 'visible') => {
    const timers: { run: () => void; ms: number }[] = [];
    let frames = 0;
    const globals = {
        window: {},
        document: {
            visibilityState: visibility,
            querySelectorAll: () => descendants(children),
        },
        location: { href: 'https://stand.example.test/pay?session=SYNTH1#code=SYNTH1' },
        innerWidth: 390,
        innerHeight: 700,
        requestAnimationFrame: (run: () => void) => {
            frames += 1;
            queueMicrotask(run);
        },
        setTimeout: (run: () => void, ms: number) => timers.push({ run, ms }),
        clearTimeout: (id: number) => void timers.splice(id - 1, 1),
    };
    const run = (script: string): unknown =>
        new Function(...Object.keys(globals), `return ${script};`)(...Object.values(globals));

    return {
        children,
        timers,
        frames: () => frames,
        cover: async () => decodeCover(parseJson(String(await run(coverScript())))),
        uncover: () => run(UNCOVER_SCRIPT),
    };
};

const hidesText = ({ style }: FakeElement): boolean =>
    style.getPropertyValue('-webkit-text-security') === 'disc' &&
    style.getPropertyPriority('-webkit-text-security') === 'important';
const isInvisible = ({ style }: FakeElement): boolean =>
    style.getPropertyValue('opacity') === '0' &&
    style.getPropertyPriority('opacity') === 'important';

describe('what a screenshot covers', () => {
    it('what the user typed becomes dots, frames are not drawn; labels and empty fields stay', async () => {
        const typed = [
            el('input', { type: 'text', value: 'SYNTH' }),
            el('input', { type: 'tel', value: '4111' }),
            el('textarea', { type: 'textarea', value: 'SYNTH' }),
            el('div', { contenteditable: '', textContent: 'SYNTH' }),
        ];
        const inShadow = el('input', { type: 'text', value: 'SYNTH' });
        const host = el('ion-input', { shadowRoot: root([inShadow]) });
        const frame = el('iframe');
        const left = [
            el('input', { type: 'text', value: '' }),
            el('input', { type: 'submit', value: 'Pay' }),
            el('input', { type: 'checkbox', value: 'on' }),
            el('div', { contenteditable: 'false', textContent: 'Total' }),
            el('p', { textContent: 'Balance' }),
        ];
        const page = pageWith([el('form', {}, typed), host, frame, ...left]);
        const cover = await page.cover();

        assert.deepEqual(cover, {
            url: 'https://stand.example.test/pay?session=SYNTH1#code=SYNTH1',
            visible: true,
            width: 390,
            height: 700,
            fields: 5,
            frames: 1,
        });
        assert.ok([...typed, inShadow].every(hidesText));
        assert.ok(isInvisible(frame));
        // A page with `transition: all` would fade the frame out, and the picture could catch it.
        assert.equal(frame.style.getPropertyValue('transition-property'), 'none');
        assert.ok(!left.some((node) => hidesText(node) || isInvisible(node)));
        // The styles are on the screen only after the next frame.
        assert.equal(page.frames(), 2);
    });

    it('afterwards the page has its own styles back', async () => {
        const field = el('input', { type: 'text', value: 'SYNTH' });
        const frame = el('iframe');

        frame.style.setProperty('opacity', '0.5', 'important');

        const page = pageWith([field, frame]);

        await page.cover();
        assert.equal(page.uncover(), true);
        assert.equal(field.style.getPropertyValue('-webkit-text-security'), '');
        assert.equal(frame.style.getPropertyValue('opacity'), '0.5');
        assert.equal(frame.style.getPropertyPriority('opacity'), 'important');
        assert.equal(frame.style.getPropertyValue('transition-property'), '');
        assert.equal(page.timers.length, 0);
    });

    it('a field that appeared, or lost its cover, while the page was drawn: not clean', async () => {
        const late = pageWith([el('p')]);

        await late.cover();
        late.children.push(el('input', { type: 'text', value: 'SYNTH' }));
        assert.equal(late.uncover(), false);

        const field = el('input', { type: 'text', value: 'SYNTH' });
        const restyled = pageWith([field]);

        await restyled.cover();
        field.style.setProperty('-webkit-text-security', '');
        assert.equal(restyled.uncover(), false);
    });

    it('a page that was replaced meanwhile has no cover: not clean', () => {
        assert.equal(pageWith([]).uncover(), false);
    });

    it('takes the cover off by itself when nobody does, and a picture taken by then is not clean', async () => {
        const field = el('input', { type: 'text', value: 'SYNTH' });
        const page = pageWith([field]);

        await page.cover();
        assert.equal(page.timers[0]?.ms, COVER_LIFETIME_MS);
        page.timers[0]?.run();
        assert.equal(hidesText(field), false);
        assert.equal(page.uncover(), false);
    });

    it('a second cover starts from the page as it was', async () => {
        const field = el('input', { type: 'text', value: 'SYNTH' });
        const page = pageWith([field]);

        await page.cover();
        await page.cover();
        assert.equal(page.uncover(), true);
        assert.equal(hidesText(field), false);
    });

    it('a page behind another screen is left alone: it draws no frames', async () => {
        const field = el('input', { type: 'text', value: 'SYNTH' });
        const page = pageWith([field], 'hidden');

        assert.equal((await page.cover())?.visible, false);
        assert.equal(hidesText(field), false);
        assert.equal(page.frames(), 0);
    });

    it('a strange answer is not a cover', () => {
        for (const input of [undefined, null, 5, {}, { url: 'x', visible: true, width: '1' }]) {
            assert.equal(decodeCover(input), undefined);
        }
    });
});

/** A transport that records the commands and answers the picture ones. */
const transportWith = (answer: unknown) => {
    const calls: { method: string; params: unknown }[] = [];
    const cdp: Cdp = {
        send: async (method, params = {}) => {
            calls.push({ method, params });

            return answer;
        },
        on: () => () => undefined,
        once: () => new Promise(() => undefined),
        close: () => undefined,
        closed: new Promise(() => undefined),
    };

    return { cdp, calls };
};

const AREA = { width: 390, height: 700 };

describe('the picture of the page, by platform', () => {
    it('Android: Page.captureScreenshot, as JPEG', async () => {
        const { cdp, calls } = transportWith({ data: '/9j/AA==' });
        const session = createCdpInspectorSession(cdp);

        assert.ok(canCaptureScreen(session));
        assert.deepEqual(await session.captureScreen(AREA), {
            mimeType: 'image/jpeg',
            data: '/9j/AA==',
        });
        assert.deepEqual(calls, [
            { method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 80 } },
        ]);
    });

    it('iOS: WebKit has no captureScreenshot; Page.snapshotRect of the viewport, a data URL', async () => {
        const { cdp, calls } = transportWith({ dataURL: 'data:image/png;base64,iVBORw==' });
        const session = createIosInspectorSession(cdp);

        assert.ok(canCaptureScreen(session));
        assert.deepEqual(await session.captureScreen(AREA), {
            mimeType: 'image/png',
            data: 'iVBORw==',
        });
        assert.deepEqual(calls, [
            {
                method: 'Page.snapshotRect',
                params: { x: 0, y: 0, width: 390, height: 700, coordinateSystem: 'Viewport' },
            },
        ]);
    });

    it('an empty picture is an error, not a blank image', async () => {
        for (const answer of [{}, { data: '' }, null]) {
            const session = createCdpInspectorSession(transportWith(answer).cdp);

            assert.ok(canCaptureScreen(session));
            await assert.rejects(session.captureScreen(AREA), /no picture/);
        }
        for (const dataURL of ['data:,', 'data:image/png;base64,', 'https://a.test/x.png']) {
            const session = createIosInspectorSession(transportWith({ dataURL }).cdp);

            assert.ok(canCaptureScreen(session));
            await assert.rejects(session.captureScreen(AREA), /no picture/);
        }
    });

    it('a session of another driver may not have it', () => {
        assert.equal(canCaptureScreen({}), false);
        assert.equal(canCaptureScreen({ captureScreen: true }), false);
    });
});

describe('a picture of the page in the WebKit lab', () => {
    const COVER = {
        url: 'https://a.example.test/',
        visible: true,
        width: 1,
        height: 1,
        fields: 1,
        frames: 0,
    };

    /** A page that answers the cover and the uncover script with these. */
    const labPage = ({
        cover = JSON.stringify(COVER),
        uncover = async () => true,
        fails = false,
    }: {
        cover?: unknown;
        uncover?: () => Promise<unknown>;
        fails?: boolean;
    }) => {
        const steps: string[] = [];

        return {
            steps,
            page: {
                evaluate: async (expression: string) => {
                    if (expression === UNCOVER_SCRIPT) {
                        steps.push('uncover');

                        return uncover();
                    }
                    steps.push('cover');

                    return cover;
                },
                picture: async () => {
                    steps.push('picture');
                    if (fails) throw new Error('no such element');

                    return Buffer.from('png');
                },
            },
        };
    };

    it('is taken between the cover and its removal', async () => {
        const { page, steps } = labPage({});

        assert.equal(String(await takeLabPicture({ page })), 'png');
        assert.deepEqual(steps, ['cover', 'picture', 'uncover']);
    });

    it('is not taken at all without a cover', async () => {
        for (const cover of [
            null,
            'not JSON',
            '{}',
            JSON.stringify({ ...COVER, visible: false }),
            ...Object.keys(COVER).map((name) => JSON.stringify({ ...COVER, [name]: null })),
        ]) {
            const { page, steps } = labPage({ cover });

            assert.equal(await takeLabPicture({ page }), undefined);
            assert.deepEqual(steps, ['cover'], String(cover));
        }
    });

    it('is thrown away when the cover did not hold, or nobody can say that it did', async () => {
        for (const uncover of [
            async () => false,
            async () => undefined,
            () => Promise.reject(new Error('the page is gone')),
        ]) {
            assert.equal(await takeLabPicture(labPage({ uncover })), undefined);
        }
    });

    it('that failed still takes the cover off', async () => {
        const { page, steps } = labPage({ fails: true });

        await assert.rejects(takeLabPicture({ page }), /no such element/);
        assert.deepEqual(steps, ['cover', 'picture', 'uncover']);
    });
});
