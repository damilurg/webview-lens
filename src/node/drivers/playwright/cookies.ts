// The cookies of a page at the origin of a stand whose answers come from the local server. The
// browser would keep and send them by itself, but Playwright shows a routed request without its
// cookies and hands over one `Set-Cookie` of several, so both go through the cookies of the context.

import type { PlaywrightContext, PlaywrightCookie } from './load.ts';

/** `gone`: the server takes the cookie back. `refused`: why a browser would not keep it. */
export type SetCookie =
    | { kind: 'kept'; cookie: PlaywrightCookie }
    | { kind: 'gone'; cookie: PlaywrightCookie }
    | { kind: 'refused'; reason: string };

const splitAt = (text: string, separator: string): [string, string] => {
    const at = text.indexOf(separator);

    return at < 0 ? [text.trim(), ''] : [text.slice(0, at).trim(), text.slice(at + 1).trim()];
};

/** The folder of the page: the path of a cookie that names none (RFC 6265 §5.1.4). */
const folderOf = (pathname: string): string =>
    pathname.slice(0, Math.max(pathname.lastIndexOf('/'), 1));

const SAME_SITE: Readonly<Record<string, 'Strict' | 'Lax' | 'None'>> = {
    strict: 'Strict',
    lax: 'Lax',
    none: 'None',
};

/** When it ends, in seconds; undefined: with the browser. Max-Age wins over Expires (§5.3). */
const endOf = (attributes: ReadonlyMap<string, string>, now: number): number | undefined => {
    const maxAge = attributes.get('max-age');
    const seconds = maxAge ? Number(maxAge) : Number.NaN;

    if (Number.isInteger(seconds)) return seconds > 0 ? Math.floor(now / 1000) + seconds : 0;

    const date = Date.parse(attributes.get('expires') ?? '');

    return Number.isNaN(date) ? undefined : Math.floor(date / 1000);
};

/** One `Set-Cookie` header as the page at `url` would take it. */
export const parseSetCookie = (header: string, url: string, now = Date.now()): SetCookie => {
    const { hostname, pathname, protocol } = new URL(url);
    const [pair, rest] = splitAt(header, ';');
    const [name, value] = splitAt(pair, '=');
    const attributes = new Map(
        rest.split(';').map((part) => {
            const [key, text] = splitAt(part, '=');

            return [key.toLowerCase(), text] as const;
        }),
    );

    if (!pair.includes('=') || !name) return { kind: 'refused', reason: 'it has no name' };

    const secure = attributes.has('secure');
    const given = (attributes.get('domain') ?? '').toLowerCase();
    const domain = given.startsWith('.') ? given.slice(1) : given;
    const at = attributes.get('path') ?? '';

    if (secure && protocol !== 'https:') {
        return { kind: 'refused', reason: 'it is Secure and the page is not on https' };
    }
    if (
        domain &&
        domain !== hostname &&
        !(domain.includes('.') && hostname.endsWith(`.${domain}`))
    ) {
        return { kind: 'refused', reason: `its Domain is not that of ${hostname}` };
    }
    if (name.startsWith('__Secure-') && !secure) {
        return { kind: 'refused', reason: 'its name starts with __Secure- and it is not Secure' };
    }
    if (name.startsWith('__Host-') && (!secure || domain || at !== '/')) {
        return {
            kind: 'refused',
            reason: 'its name starts with __Host-: it has to be Secure, with Path=/ and no Domain',
        };
    }

    const expires = endOf(attributes, now);
    const sameSite = SAME_SITE[(attributes.get('samesite') ?? '').toLowerCase()];
    const cookie: PlaywrightCookie = {
        name,
        value,
        domain: domain ? `.${domain}` : hostname,
        path: at.startsWith('/') ? at : folderOf(pathname),
        httpOnly: attributes.has('httponly'),
        secure,
        ...(expires === undefined ? {} : { expires }),
        ...(sameSite ? { sameSite } : {}),
    };

    return { kind: expires !== undefined && expires * 1000 <= now ? 'gone' : 'kept', cookie };
};

const keyOf = ({ name, domain, path }: PlaywrightCookie): string =>
    JSON.stringify([name, domain, path]);

/**
 * The cookies of the context, for the local server. A cookie of the stand's own host can only come
 * from that server or its page, since nothing else answers there. One of the whole domain may come
 * from another, real site opened in the same window: it is passed on only as the server set it.
 */
export const createLabCookies = (
    context: Pick<PlaywrightContext, 'cookies' | 'addCookies' | 'clearCookies'>,
) => {
    const wide = new Map<string, string>();
    /** One after another: Playwright takes a cookie away by clearing all and adding the others again. */
    let last: Promise<unknown> = Promise.resolve();
    const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
        const result = last.then(run);

        last = result.catch(() => undefined);

        return result;
    };

    return {
        read: (url: string): Promise<PlaywrightCookie[]> =>
            inTurn(async () =>
                (await context.cookies(url)).filter(
                    (cookie) =>
                        !cookie.domain.startsWith('.') || wide.get(keyOf(cookie)) === cookie.value,
                ),
            ),
        /** Keeps what the answer of `url` sets; `refuse` hears why one was not kept. */
        store: (headers: readonly string[], url: string, refuse: (reason: string) => void) =>
            inTurn(async () => {
                for (const header of headers) {
                    const parsed = parseSetCookie(header, url);

                    if (parsed.kind === 'refused') {
                        refuse(parsed.reason);
                        continue;
                    }

                    const { name, domain, path, value } = parsed.cookie;

                    if (parsed.kind === 'gone') {
                        wide.delete(keyOf(parsed.cookie));
                        await context.clearCookies({ name, domain, path });
                        continue;
                    }
                    if (domain.startsWith('.')) wide.set(keyOf(parsed.cookie), value);
                    await context.addCookies([parsed.cookie]);
                }
            }),
    };
};
