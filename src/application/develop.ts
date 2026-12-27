// `develop`: the local server's page inside the app, in place of the stand's, for as long as a person
// works on it. What is the same for every provider of phones is here: the local server first, then the
// override, then page after page until the end, and everything opened on the way is released together.
// How a page gets the local server is the provider's: it comes in as a factory (CreateAppOverride).
//
// Nothing here prints or knows a platform. The caller gets events and says what a person reads.

import { createScope, type Scope, untilAborted } from '../core/scope.ts';
import { createSession, type SessionDevice, type SessionOptions } from '../core/session.ts';
import type { InPageRules, OverrideRules } from '../node/drivers/ports.ts';

export interface DevelopRequest {
    /** The local server, such as http://localhost:3000. */
    local: string;
    /** Starts the local server when it does not answer. */
    command?: string;
    /** The origin of the stand. Without it, the one of the page that is found, if the provider can. */
    remote?: string;
    rules: Omit<OverrideRules, 'remote' | 'local' | 'logger'>;
    /** Not for a proxy, which passes sockets and streams on as they are. */
    inPage: InPageRules;
    /** The console of the page is asked for too. */
    logs: boolean;
}

/** Why a page is left while its phone is still there. */
export type PageEnd = { type: 'page-closed' } | { type: 'page-replaced'; url: string };

export type DevelopEvent =
    | PageEnd
    /** A page is found and about to be attached to. `devtoolsUrl`: where its DevTools open. */
    | { type: 'page'; title: string; remote: string; devtoolsUrl?: string }
    /** The page shows the local server. */
    | { type: 'serving'; remote: string; local: string; canReload: boolean }
    /** The console of the page is streamed. */
    | { type: 'logs'; url: string }
    /** Attaching failed and is tried again. */
    | { type: 'attach-failed'; error: unknown }
    | { type: 'reload-failed'; error: unknown };

export type ReportDevelop = (event: DevelopEvent) => void;

/** The steps of createSession. An `ended` that says why is reported, unless the phone is gone too. */
export interface AppPages<
    Device extends SessionDevice = SessionDevice,
    Page = unknown,
> extends Pick<SessionOptions<Device, Page>, 'findDevice' | 'findPage' | 'attachTimeoutMs'> {
    attach(page: Page, scope: Scope): Promise<{ ended: Promise<PageEnd | void> }>;
}

/** An override at work, for all pages of one run. */
export interface AppOverride {
    /** Absent when there is no page to attach to: a proxy serves whatever the phone asks for. */
    readonly pages?: AppPages;
    /** Loads the page on screen again; nothing to do between two pages. */
    reload?(): Promise<void>;
}

/** What a provider opens belongs to `own`, and its waits end at `signal`. */
export interface AppStage extends Pick<Scope, 'own' | 'signal'> {
    report: ReportDevelop;
}

/** Given for each provider where the commands are composed. Called once the local server answers. */
export type CreateAppOverride = (
    request: DevelopRequest,
    stage: AppStage,
) => AppOverride | Promise<AppOverride>;

export interface DevelopDeps extends Pick<
    SessionOptions<SessionDevice, unknown>,
    'onChange' | 'onReleaseError' | 'retryMs'
> {
    createOverride: CreateAppOverride;
    /** Resolves once `url` answers. `onStart`: the server it started, at once. */
    waitForServer(
        url: string,
        options: {
            command?: string;
            signal: AbortSignal;
            onStart: (server: { stop(): void }) => void;
        },
    ): Promise<unknown>;
    report: ReportDevelop;
    /** Asks to be told when to reload, only when the override can. Returns how to stop asking. */
    onReload?(reload: () => void): () => void;
}

export interface Development {
    /** Ends it from any moment and releases everything. Later calls change nothing. */
    close(reason?: unknown): Promise<void>;
    /** Settles when it is over and released: rejects with the error that ended it. */
    readonly finished: Promise<void>;
}

export const develop = (
    request: DevelopRequest,
    {
        createOverride,
        waitForServer,
        report,
        onReload = () => () => undefined,
        onChange = () => undefined,
        onReleaseError = () => undefined,
        ...pace
    }: DevelopDeps,
): Development => {
    const scope = createScope(onReleaseError);
    const { own, signal } = scope;

    const follow = ({ attach, ...steps }: AppPages): Promise<void> => {
        const session = createSession({
            ...pace,
            ...steps,
            attach: async (page, round) => {
                const { ended } = await attach(page, round);

                return {
                    ended: ended.then((end) => {
                        // Otherwise the phone is gone, and its link has said what happened.
                        if (end && !round.signal.aborted) report(end);
                    }),
                };
            },
            onAttachError: (error) => report({ type: 'attach-failed', error }),
            onChange,
            onReleaseError,
        });

        own(() => session.close());
        // Its end is in `finished`.
        void session.connect().catch(() => undefined);

        return session.finished;
    };

    const run = async (): Promise<void> => {
        const { local, command } = request;

        // Before the override: its port may be taken, and the server must not outlive the run then.
        await waitForServer(local, {
            ...(command ? { command } : {}),
            signal,
            onStart: ({ stop }) => own(stop),
        });
        signal.throwIfAborted();

        const app = await createOverride(request, { own, signal, report });

        signal.throwIfAborted();
        if (app.reload) {
            own(
                onReload(() => {
                    app.reload?.().catch((error: unknown) =>
                        report({ type: 'reload-failed', error }),
                    );
                }),
            );
        }
        if (app.pages) return follow(app.pages);

        return untilAborted(new Promise<never>(() => undefined), signal);
    };

    const finished = run().then(
        () => scope.close(),
        async (error: unknown) => {
            // Read before closing, which aborts it: a run that was closed did not fail.
            const { aborted: isClosed } = signal;

            await scope.close(error);
            if (!isClosed) throw error;
        },
    );

    // Nobody has to listen: the caller may only close it.
    finished.catch(() => undefined);

    return { close: scope.close, finished };
};
