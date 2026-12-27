// The document of the stand-in's page, for the keyboard audit: a tree of elements and a layout that
// knows blocks one below the other. Understood is what is written in `style="…"`: height, position
// (fixed and sticky with top or bottom), padding-bottom, overflow-y, display, visibility and, for a
// picture, background (#rrggbb) and opacity 0, in px and with var(--name, fallback). Everything else is as wide as the page, and an element without a height is as
// high as what is in it. Stylesheets are not read, text has no size. What a real browser does beyond that
// (fonts, margins, flex) is checked by the same tests on a real WebKit.
'use strict';

const VOID = ['input', 'meta', 'br', 'img', 'link'];

/** `tag`, `#id`, `.class`, `[name]`, `[name="value"]`, `:not(…)`, joined; no spaces, no `>`. */
const compile = (text) => {
    const checks = [];
    let rest = text.trim();

    if (rest === '') throw new SyntaxError('empty selector');
    while (rest !== '') {
        const [whole, not, tag, id, className, attribute, quoted, bare] =
            /^:not\(([^)]*)\)|^(\*|[a-zA-Z][\w-]*)|^#([a-zA-Z][\w-]*)|^\.([a-zA-Z][\w-]*)|^\[([\w-]+)(?:=(?:"([^"]*)"|([^"\]]*)))?\]/.exec(
                rest,
            ) ?? [];

        if (whole === undefined) throw new SyntaxError("'" + text + "' is not a valid selector");
        rest = rest.slice(whole.length);
        const value = quoted ?? bare;

        if (not !== undefined) {
            const inner = compile(not);

            checks.push((el) => !inner(el));
        }
        if (tag !== undefined) checks.push((el) => tag === '*' || el.localName === tag);
        if (id !== undefined) checks.push((el) => el.id === id);
        if (className !== undefined) checks.push((el) => el.classList.includes(className));
        if (attribute !== undefined)
            checks.push((el) =>
                value === undefined
                    ? el.getAttribute(attribute) !== null
                    : el.getAttribute(attribute) === value,
            );
    }

    return (el) => checks.every((check) => check(el));
};

const selects = (selector) => {
    const any = selector.split(',').map(compile);

    return (el) => any.some((one) => one(el));
};

exports.createDom = (sandbox, { size, screen }) => {
    const document = sandbox.document;
    const windowTarget = new EventTarget();
    const documentTarget = new EventTarget();
    let html = null;
    let active = null;
    let scrolled = 0;

    const listenOn = (object, target) => {
        for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent'])
            object[name] = target[name].bind(target);
    };

    class Element extends EventTarget {
        constructor(localName, attributes, parent) {
            super();
            this.localName = localName;
            this.attributes = attributes;
            this.parentElement = parent;
            this.childNodes = [];
            this.nodeType = 1;
            this.inner = 0;
            this.declared = {};
            for (const part of (attributes.style ?? '').split(';')) {
                const at = part.indexOf(':');

                if (at > 0) this.declared[part.slice(0, at).trim()] = part.slice(at + 1).trim();
            }
            this.priorities = {};
            const own = {
                setProperty: (key, value, priority = '') => {
                    this.declared[key] = value;
                    this.priorities[key] = priority;
                },
                getPropertyValue: (key) => this.declared[key] ?? '',
                getPropertyPriority: (key) => this.priorities[key] ?? '',
            };

            this.style = new Proxy(this.declared, {
                get: (all, name) => own[name] ?? all[name] ?? '',
            });
            this.value = attributes.value ?? '';
            this.checked = 'checked' in attributes;
        }
        get tagName() {
            return this.localName.toUpperCase();
        }
        get id() {
            return this.attributes.id ?? '';
        }
        get type() {
            return this.localName === 'input'
                ? (this.attributes.type ?? 'text')
                : this.attributes.type;
        }
        /** Of a select: the first choice, until another one is chosen. */
        get value() {
            return this.localName === 'select' && this.typed === ''
                ? (this.querySelector('option')?.value ?? '')
                : this.typed;
        }
        set value(text) {
            this.typed = text;
        }
        get readOnly() {
            return 'readonly' in this.attributes;
        }
        get disabled() {
            return 'disabled' in this.attributes;
        }
        get classList() {
            return (this.attributes.class ?? '').split(' ').filter(Boolean);
        }
        get children() {
            return this.childNodes.filter(({ nodeType }) => nodeType === 1);
        }
        get textContent() {
            return this.childNodes.map((node) => node.textContent).join('');
        }
        get isConnected() {
            return this === html || Boolean(this.parentElement?.isConnected);
        }
        set innerHTML(text) {
            for (const child of this.children) child.parentElement = null;
            this.childNodes = [];
            fill(this, text);
        }
        getAttribute(name) {
            return this.attributes[name] ?? null;
        }
        setAttribute(name, value) {
            this.attributes[name] = String(value);
        }
        matches(selector) {
            return selects(selector)(this);
        }
        closest(selector) {
            return this.matches(selector) ? this : (this.parentElement?.closest(selector) ?? null);
        }
        contains(other) {
            return other !== null && (other === this || this.contains(other.parentElement));
        }
        querySelectorAll(selector) {
            const matches = selects(selector);

            return this.children.flatMap((child) => [
                ...(matches(child) ? [child] : []),
                ...child.querySelectorAll(selector),
            ]);
        }
        querySelector(selector) {
            return this.querySelectorAll(selector)[0] ?? null;
        }
        getBoundingClientRect() {
            const { top, height } = rects().get(this) ?? { top: 0, height: 0 };
            const width = rects().has(this) ? size().width : 0;

            return { top, height, bottom: top + height, left: 0, right: width, width };
        }
        get clientHeight() {
            return this === html ? size().height : this.getBoundingClientRect().height;
        }
        get scrollHeight() {
            return this === html
                ? Math.max(size().height, flow(html))
                : Math.max(this.clientHeight, flow(this));
        }
        get scrollTop() {
            return this === html
                ? Math.min(scrolled, this.scrollHeight - this.clientHeight)
                : this.inner;
        }
        scrollIntoView() {
            const { top, bottom } = this.getBoundingClientRect();

            for (let el = this; el; el = el.parentElement)
                if (['fixed', 'sticky'].includes(css(el, 'position'))) return;
            if (top < 0) scrollTo(0, scrolled + top);
            if (bottom > size().height) scrollTo(0, scrolled + bottom - size().height);
        }
        focus() {
            if (active === this) return;
            active?.blur();
            active = this;
            send(documentTarget, 'focusin', this);
        }
        blur() {
            if (active !== this) return;
            active = null;
            send(documentTarget, 'focusout', this);
        }
    }

    /** The target is the element: a bubbling event as its listener on the document sees it. */
    const send = (to, type, target) => {
        const event = new Event(type);

        if (target) Object.defineProperty(event, 'target', { value: target });
        to.dispatchEvent(event);
    };
    const css = (el, name) => {
        const value = el.declared[name] ?? '';
        const [, variable, fallback] = /^var\((--[\w-]+)(?:,\s*([^)]*))?\)$/.exec(value) ?? [];

        if (variable === undefined) return value;

        return html.declared[variable] ?? fallback ?? '';
    };
    const px = (el, name) => (css(el, name) === '' ? undefined : Number.parseFloat(css(el, name)));
    const isOut = (el) => css(el, 'position') === 'fixed';
    const isDrawn = (el) =>
        css(el, 'display') !== 'none' &&
        !['script', 'style', 'meta', 'title', 'head'].includes(el.localName);
    /** The height of what is in an element. */
    const flow = (el) =>
        el.children
            .filter((child) => isDrawn(child) && !isOut(child))
            .reduce((sum, child) => sum + heightOf(child), 0) + (px(el, 'padding-bottom') ?? 0);
    const heightOf = (el) => {
        if (isOut(el) && px(el, 'top') !== undefined && px(el, 'bottom') !== undefined)
            return size().height - px(el, 'top') - px(el, 'bottom');

        return px(el, 'height') ?? flow(el);
    };
    /** Where everything is now, in the order in which it is drawn. */
    const rects = () => {
        const found = new Map();
        const late = [];
        const place = (el, natural) => {
            const height = heightOf(el);
            const [up, down] = [px(el, 'top'), px(el, 'bottom')];
            let top = natural;

            if (isOut(el)) top = up ?? size().height - (down ?? 0) - height;
            if (css(el, 'position') === 'sticky') {
                if (up !== undefined) top = Math.max(natural, up);
                if (down !== undefined) top = Math.min(natural, size().height - down - height);
            }
            found.set(el, { top, height });

            let next = top;

            for (const child of el.children.filter(isDrawn)) {
                if (isOut(child)) {
                    late.push(child);
                    continue;
                }
                place(child, next);
                next += heightOf(child);
            }
        };

        if (!html) return found;
        place(html, -html.scrollTop);
        for (const el of late) place(el, 0);

        return found;
    };
    const elementFromPoint = (_, y) => {
        if (y < 0 || y >= size().height) return null;

        let hit = null;

        for (const [el, { top, height }] of rects())
            if (y >= top && y < top + height && css(el, 'visibility') !== 'hidden') hit = el;

        return hit;
    };
    const scrollTo = (_, y) => {
        const before = html.scrollTop;

        scrolled = Math.max(0, Math.min(y, html.scrollHeight - html.clientHeight));
        if (scrolled !== before) send(documentTarget, 'scroll');
    };
    const fill = (parent, text) => {
        let at = parent;

        for (const [, close, open, attributes, words] of text.matchAll(
            /<\/([a-z][a-z0-9]*)>|<([a-z][a-z0-9]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>|([^<]+)/g,
        )) {
            if (words !== undefined) {
                at.childNodes.push({ nodeType: 3, textContent: words });
                continue;
            }
            if (close !== undefined) {
                if (at.localName === close && at !== parent) at = at.parentElement;
                continue;
            }

            const given = Object.fromEntries(
                [...attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, name, value = '']) => [
                    name,
                    value,
                ]),
            );
            const element = new Element(open, given, at);

            at.childNodes.push(element);
            if (!VOID.includes(open)) at = element;
        }
    };

    class VisualViewport extends EventTarget {
        get height() {
            return size().height;
        }
        get width() {
            return size().width;
        }
        get offsetTop() {
            return 0;
        }
        get pageTop() {
            return html?.scrollTop ?? 0;
        }
    }
    class ScreenOrientation extends EventTarget {
        get angle() {
            return size().width > size().height ? 90 : 0;
        }
        get type() {
            return this.angle === 90 ? 'landscape-primary' : 'portrait-primary';
        }
    }
    class Screen {
        orientation = new ScreenOrientation();
        get width() {
            return screen().width;
        }
        get height() {
            return screen().height;
        }
    }
    const visualViewport = new VisualViewport();
    const screenObject = new Screen();
    const define = (object, getters) => {
        for (const [name, get] of Object.entries(getters))
            Object.defineProperty(object, name, { configurable: true, enumerable: true, get });
    };

    listenOn(sandbox, windowTarget);
    listenOn(document, documentTarget);
    define(sandbox, {
        innerWidth: () => size().width,
        innerHeight: () => size().height,
        scrollY: () => html?.scrollTop ?? 0,
        orientation: () => screenObject.orientation.angle,
    });
    define(document, {
        documentElement: () => html,
        scrollingElement: () => html,
        body: () => html?.querySelector('body') ?? null,
        // An element that is taken off the page has the focus no more, and no event says so.
        activeElement: () => (active?.isConnected ? active : document.body),
        visibilityState: () => 'visible',
        compatMode: () => 'CSS1Compat',
        readyState: () => 'complete',
    });
    Object.assign(sandbox, {
        window: sandbox,
        top: sandbox,
        visualViewport,
        screen: screenObject,
        HTMLElement: Element,
        Event,
        clearTimeout,
        // It must not keep the test's process once the page is gone.
        setInterval: (run, ms) => void setInterval(run, ms).unref(),
        requestAnimationFrame: (run) => setImmediate(run),
        scrollTo,
        scrollBy: (x, y) => scrollTo(0, html.scrollTop + (typeof x === 'object' ? x.top : y)),
        getComputedStyle: (el) => ({
            position: css(el, 'position') || 'static',
            display: css(el, 'display') || 'block',
            visibility: css(el, 'visibility') || 'visible',
            overflowY: css(el, 'overflow-y') || 'visible',
        }),
    });
    Object.assign(document, {
        elementFromPoint,
        querySelector: (selector) => html?.querySelector(selector) ?? null,
        querySelectorAll: (selector) => html?.querySelectorAll(selector) ?? [],
    });

    /**
     * What is on the screen, as bands of one color from side to side, the later over the earlier. A field
     * shows its text as a band of 10 px in a color of its own; dots tell only how long the text is.
     */
    const bands = () => {
        const drawn = [];

        for (const [el, { top, height }] of rects()) {
            if (css(el, 'visibility') === 'hidden' || css(el, 'opacity') === '0') continue;
            if (css(el, 'background')) drawn.push({ top, height, color: css(el, 'background') });
            if (el.localName !== 'input' || el.value === '') continue;

            const isDots = css(el, '-webkit-text-security') === 'disc';
            const seen = isDots ? '*'.repeat(el.value.length) : el.value;
            const sum = [...seen].reduce((all, char) => (all * 31 + char.codePointAt(0)) % 4096, 7);

            drawn.push({
                top: top + 5,
                height: 10,
                color: '#0' + sum.toString(16).padStart(5, '0'),
            });
        }

        return drawn;
    };

    /** An event of the element that its listeners on the document hear as well. */
    const happen = (el, type) => {
        el.dispatchEvent(new Event(type));
        send(documentTarget, type, el);
    };

    return {
        bands,
        /** What a person does, as Playwright does it: with the focus and the events. */
        type: (el, value) => {
            el.focus();
            el.value = value;
            happen(el, 'input');
        },
        choose: (el, value) => {
            const choice = el
                .querySelectorAll('option')
                .find((one) => one.value === value || one.textContent.trim() === value);

            if (!choice) return false;
            el.value = choice.value;
            happen(el, 'input');
            happen(el, 'change');

            return true;
        },
        check: (el, on) => {
            if (el.checked === on) return;
            el.focus();
            el.checked = on;
            happen(el, 'click');
            happen(el, 'change');
        },
        press: (el) => happen(el, 'click'),
        loaded: () => send(windowTarget, 'load'),
        disconnected: () => send(windowTarget, 'offline'),
        parse: (text) => {
            const markup = text
                .replaceAll(/<!doctype[^>]*>/gi, '')
                .replaceAll(/<(script|style)>[\s\S]*?<\/\1>/g, '');

            html = new Element('html', {}, null);
            fill(html, markup.includes('<body') ? markup : '<body>' + markup + '</body>');
        },
        resized: (hasTurned) => {
            send(windowTarget, 'resize');
            send(visualViewport, 'resize');
            if (!hasTurned) return;
            send(screenObject.orientation, 'change');
            send(windowTarget, 'orientationchange');
        },
    };
};
