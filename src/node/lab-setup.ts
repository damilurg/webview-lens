// What is done to a page of the WebKit lab before an audit looks at it: fields are filled in, the
// network goes away, a button is pressed. In that order, so that a form can be sent without a network.
// A step that did not work is an error: the audit would look at another page than it says.

import { list, parseJson, rec, str } from '../shared/decode.ts';
import { sleep } from '../shared/utils.ts';
import type { LabAct, LabPage } from './drivers/playwright/lab.ts';

export interface Fill {
    /** CSS of the field. */
    readonly selector: string;
    /** What is typed or chosen; `on` or `off` for a box. It never gets into a message. */
    readonly value: string;
}

export interface LabSetup {
    readonly fills: readonly Fill[];
    /** The page loses the network once it has loaded and the fields are filled in. */
    readonly offline: boolean;
    /** CSS of what is pressed last. */
    readonly press?: string;
}

const TIMES = {
    everyMs: 100,
    /** Until the page has loaded, over a slow network too. */
    loadMs: 120_000,
    /** For a field or a button that the page draws later. */
    appearMs: 15_000,
    /** For requests that the page makes after it has loaded, or for the button. */
    quietMs: 5000,
    /** A page needs a moment to ask for something. */
    answerMs: 500,
} as const;

export type SetupTimes = Partial<Record<keyof typeof TIMES, number>>;

/** Waits until the page and what belongs to it has loaded. Rejects when it closes or takes too long. */
export const whenLoaded = async (
    page: Pick<LabPage, 'evaluate' | 'closed' | 'status'>,
    { loadMs = TIMES.loadMs, signal }: { loadMs?: number; signal?: AbortSignal | undefined } = {},
): Promise<void> => {
    const until = Date.now() + loadMs;
    let isGone = false;

    void page.closed.then(() => {
        isGone = true;
    });
    if (page.status !== undefined && page.status >= 400) {
        throw new Error(`The server answered ${page.status}: nothing was checked`);
    }
    for (;;) {
        // It rejects while the page is loaded again; the time runs on.
        const state = await page.evaluate('document.readyState').catch(() => 'loading');

        signal?.throwIfAborted();
        if (isGone) throw new Error('The page closed: nothing was checked');
        if (state === 'complete') return;
        if (Date.now() >= until) {
            throw new Error(`The page did not load in ${loadMs / 1000} s: nothing was checked`);
        }
        await sleep(TIMES.everyMs);
    }
};

const lookScript = (selector: string): string => `JSON.stringify((() => {
    let el;
    try { el = document.querySelector(${JSON.stringify(selector)}); } catch { return { state: 'selector' }; }
    if (!el) return { state: 'none' };
    return {
        state: 'found',
        tag: el.localName,
        type: el.type,
        autocomplete: el.getAttribute('autocomplete') ?? '',
        choices: el.localName === 'select' ? [...el.querySelectorAll('option')].flatMap((one) => [one.value, one.textContent.trim()]) : [],
    };
})())`;

interface Found {
    tag: string;
    type: string;
    autocomplete: string;
    choices: readonly string[];
}

type Look = Pick<LabPage, 'evaluate'>;

const find = async (
    page: Look,
    { flag, selector, appearMs }: { flag: string; selector: string; appearMs: number },
): Promise<Found> => {
    const until = Date.now() + appearMs;

    for (;;) {
        const seen = rec(parseJson(str(await page.evaluate(lookScript(selector))) ?? ''));

        if (seen?.state === 'selector') throw new Error(`${flag} "${selector}" is no CSS selector`);
        if (seen?.state === 'found') {
            return {
                tag: str(seen.tag) ?? '',
                type: str(seen.type) ?? '',
                autocomplete: str(seen.autocomplete) ?? '',
                choices: list(str)(seen.choices) ?? [],
            };
        }
        if (Date.now() >= until) {
            throw new Error(`${flag} "${selector}": nothing on the page has it`);
        }
        await sleep(TIMES.everyMs);
    }
};

const NO_FIELD: readonly string[] = ['button', 'submit', 'reset', 'image', 'file', 'hidden'];

/** What to do with a field, or why it is not filled in. */
const actFor = (
    { tag, type, autocomplete, choices }: Found,
    value: string,
): { act: LabAct } | { refused: string } => {
    // Signing in needs a decision about where the password comes from: a command line is seen by others.
    if (type === 'password' || autocomplete.includes('password')) {
        return {
            refused:
                'it is for a password, and signing in is not possible here yet: check a page that needs none',
        };
    }
    if (autocomplete.includes('one-time-code')) {
        return { refused: 'it is for a one-time code, and signing in is not possible here yet' };
    }
    if (tag === 'select') {
        return choices.includes(value)
            ? { act: { kind: 'choose', value } }
            : { refused: 'there is no such choice in it' };
    }
    if ((tag !== 'input' && tag !== 'textarea') || NO_FIELD.includes(type)) {
        return { refused: 'it is no field that can be filled in' };
    }
    if (type === 'radio') {
        return value === 'on'
            ? { act: { kind: 'check', on: true } }
            : { refused: 'it can only be turned on: write =on' };
    }
    if (type === 'checkbox') {
        return value === 'on' || value === 'off'
            ? { act: { kind: 'check', on: value === 'on' } }
            : { refused: 'it is a box: write =on or =off' };
    }

    return { act: { kind: 'type', value } };
};

const fillIn = async (
    page: Pick<LabPage, 'evaluate' | 'act'>,
    { selector, value }: Fill,
    appearMs: number,
): Promise<void> => {
    const flag = `--fill "${selector}"`;
    const wanted = actFor(await find(page, { flag: '--fill', selector, appearMs }), value);

    if ('refused' in wanted) throw new Error(`${flag}: ${wanted.refused}`);
    await page.act(selector, wanted.act).catch((error: Error) => {
        throw new Error(`${flag}: it is there, but it cannot be used. ${error.message}`);
    });
    if (wanted.act.kind !== 'type' || value === '') return;

    // A mask may write it in another way. A page that was not ready yet has dropped it.
    const kept = await page.evaluate(
        `document.querySelector(${JSON.stringify(selector)})?.value !== ''`,
    );

    if (kept !== true) throw new Error(`${flag}: the field stayed empty, the page did not take it`);
};

const PREPARED = '__webviewLensPrepared';

/** Whether the page is still the document that was prepared. A page that loads again is empty. */
export const isPrepared = async (page: Look): Promise<boolean> =>
    (await page.evaluate(`window.${PREPARED} === true`).catch(() => false)) === true;

export interface PrepareLabPageOptions {
    page: Pick<
        LabPage,
        'evaluate' | 'act' | 'loseNetwork' | 'quiet' | 'status' | 'closed' | 'isRouted'
    >;
    setup: LabSetup;
    times?: SetupTimes;
    log?: (line: string) => void;
    signal?: AbortSignal;
}

export const prepareLabPage = async ({
    page,
    setup: { fills, offline, press },
    times = {},
    log,
    signal,
}: PrepareLabPageOptions): Promise<void> => {
    const { loadMs, appearMs, quietMs, answerMs } = { ...TIMES, ...times };

    await whenLoaded(page, { loadMs, signal });
    // A page of a server is there before its scripts are.
    await page.quiet(quietMs);
    for (const fill of fills) {
        signal?.throwIfAborted();
        await fillIn(page, fill, appearMs);
        log?.(`Filled in ${fill.selector}`);
    }
    if (fills.length > 0) await page.evaluate('void document.activeElement?.blur?.()');
    if (offline) {
        await page.loseNetwork();
        if ((await page.evaluate('navigator.onLine')) !== false) {
            throw new Error(
                '--offline: the page still says that it is online: nothing was checked',
            );
        }
        log?.('The page has no network from here on (simulated)');
    }
    if (press !== undefined) {
        await find(page, { flag: '--press', selector: press, appearMs });
        await page.act(press, { kind: 'press' }).catch((error: Error) => {
            throw new Error(
                `--press "${press}": it is there, but it cannot be pressed. ${error.message}`,
            );
        });
        log?.(`Pressed ${press}`);
    }
    await sleep(answerMs);
    await page.quiet(quietMs);
    // The button may have led to another page.
    await whenLoaded({ ...page, status: undefined }, { loadMs, signal });
    await page.evaluate(`window.${PREPARED} = true`);
};
