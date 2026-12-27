// The CLI's terminal output: everything a command shows the person who runs it goes through here.
// Library code never writes to the terminal: it reports what the caller asked to see through
// callbacks (the CLI passes these) and its own diagnostics through createLogger (--verbose).

export interface Output {
    /** A line on stdout: progress, results, the page's console with --logs. */
    line(text?: string): void;
    /** Text on stdout without a line break: a question. */
    prompt(text: string): void;
    /** A line on stderr: errors and warnings. */
    error(text: string): void;
    /** One JSON document on stdout (--json). */
    json(value: object): void;
    /** Resolves once everything written to stdout has left the process. */
    flush(): Promise<void>;
    /**
     * For a program that reads this one: `leave` runs when it stopped reading stdout. A closed stderr
     * is no reason to end. Any other failure of the two is an error, as it is without this call.
     */
    onReaderGone(leave: () => void): void;
    /** A table on stdout (vitals results). */
    table(rows: Record<string, Record<string, string>>): void;
}

/** How a pipe with nobody at its other end answers a write; Windows may say EOF. */
const READER_GONE: ReadonlySet<string | undefined> = new Set(['EPIPE', 'EOF']);

export const terminal: Output = {
    line: (text = '') => {
        process.stdout.write(`${text}\n`);
    },
    prompt: (text) => {
        process.stdout.write(text);
    },
    error: (text) => {
        process.stderr.write(`${text}\n`);
    },
    json: (value) => {
        process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    },
    flush: () =>
        new Promise((resolve) => {
            process.stdout.write('', () => resolve());
        }),
    onReaderGone: (leave) => {
        const throwOther = (error: NodeJS.ErrnoException) => {
            if (!READER_GONE.has(error.code)) throw error;
        };

        process.stderr.on('error', throwOther);
        process.stdout.on('error', (error) => {
            throwOther(error);
            leave();
        });
    },
    table: (rows) => {
        console.table(rows);
    },
};

/** The request / error logger shape the dev override and the iOS proxy take. */
export const requestLog = { request: terminal.line, error: terminal.error };

/** Page console, exceptions and failed requests (--logs), as the telemetry options take them. */
export const pageLog = { log: terminal.line, error: terminal.error };
