// "Is this your phone?": the person at the terminal lets a device use the iOS proxy with one key.
// A private address says that a device is near, not whose it is.

import { terminal } from './output.ts';

type KeyInput = NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => unknown;
};

export interface ApproverOptions {
    input?: KeyInput;
    output?: { isTTY?: boolean };
    show?: (line: string) => void;
    /** What Ctrl+C does: while keys are read one by one it is a key, not a signal. */
    interrupt?: () => void;
    /** A key pressed this soon after a question was not meant for it. */
    settleMs?: number;
}

export interface Approver {
    /** Whether there is a terminal to ask in; without one every device is refused. */
    readonly canAsk: boolean;
    approve(client: string): Promise<boolean>;
}

export const createApprover = ({
    input = process.stdin,
    output = process.stdout,
    show = terminal.line,
    interrupt = () => {
        process.emit('SIGINT');
    },
    settleMs = 500,
}: ApproverOptions = {}): Approver => {
    const canAsk = input.isTTY === true && output.isTTY === true;
    let queue: Promise<unknown> = Promise.resolve();

    const ask = (client: string): Promise<boolean> =>
        new Promise((resolve) => {
            const askedAt = Date.now();
            let hinted = false;
            const finish = (answer: boolean) => {
                input.off('data', onKey);
                input.off('end', onEnd);
                input.setRawMode?.(false);
                input.pause();
                resolve(answer);
            };
            const onEnd = () => finish(false);
            const onKey = (chunk: Buffer | string) => {
                // A key held down or pressed twice comes as one piece: 'yy'.
                const key = [...new Set(chunk.toString().toLowerCase())].join('');

                if (key.includes('\x03')) {
                    finish(false);
                    interrupt();

                    return;
                }
                if (Date.now() - askedAt < settleMs) return;
                if (key === 'y' || key === 'n') {
                    show(key === 'y' ? `${client} is let in` : `${client} is refused`);
                    finish(key === 'y');

                    return;
                }
                if (!hinted) show('Press y or n, Latin letters');
                hinted = true;
            };

            show(
                `${client} asks to use the proxy. Is it your phone? Its address: Settings → Wi-Fi → (i) → IP Address. Press y to let it in until this command ends, n to refuse it`,
            );
            input.setRawMode?.(true);
            input.on('data', onKey);
            input.on('end', onEnd);
            input.resume();
        });

    return {
        canAsk,
        approve(client) {
            if (!canAsk) return Promise.resolve(false);

            const answer = queue.then(() => ask(client));

            queue = answer;

            return answer;
        },
    };
};
