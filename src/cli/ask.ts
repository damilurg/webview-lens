// A one-time secret asked for in the terminal: nothing typed is shown, kept in a history or logged.
// Without a terminal (a pipe) the first line of stdin is the answer.

import readline from 'node:readline';
import { Writable } from 'node:stream';

import { terminal } from './output.ts';

export interface AskHiddenOptions {
    input?: NodeJS.ReadableStream & { isTTY?: boolean };
    /** Shows the question. */
    prompt?: (text: string) => void;
}

export const askHidden = (
    question: string,
    { input = process.stdin, prompt = terminal.prompt }: AskHiddenOptions = {},
): Promise<string> =>
    new Promise((resolve, reject) => {
        // readline echoes what is typed to its output: this one drops it.
        const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
        const reader = readline.createInterface({
            input,
            output: nowhere,
            terminal: input.isTTY === true,
            historySize: 0,
        });

        prompt(question);
        reader.once('line', (line) => {
            resolve(line);
            reader.close();
        });
        // In raw mode Ctrl+C is a key, not a signal.
        reader.once('SIGINT', () => reader.close());
        // After an answer the promise is settled and this does nothing.
        reader.once('close', () => {
            prompt('\n');
            reject(new Error('No pairing code given'));
        });
    });
