// The flags for what is done to a page in WebKit before an audit looks at it: `--throttle`, `--fill`,
// `--offline` and `--press`. src/node/lab-setup.ts does it.

import type { NetworkThrottlePreset } from '../node/drivers/types.ts';
import type { Fill, LabSetup } from '../node/lab-setup.ts';
import { redactSecrets } from '../node/redact.ts';
import type { CliContext } from './context.ts';

/** Where the selector ends: the first `=` that is not in brackets or quotes. */
const endOfSelector = (text: string): number => {
    let quote = '';
    let depth = 0;

    for (const [index, char] of text.split('').entries()) {
        if (quote !== '') {
            if (char === quote) quote = '';
            continue;
        }
        if (char === '"' || char === "'") quote = char;
        if (char === '[') depth += 1;
        if (char === ']') depth -= 1;
        if (char === '=' && depth === 0) return index;
    }

    return -1;
};

/** `#email=a@b.test`. The error is without the text: what is typed stays out of the logs. */
export const parseFill = (text: string): Fill => {
    const at = endOfSelector(text);
    const selector = text.slice(0, Math.max(at, 0)).trim();

    if (selector === '') {
        throw new Error(
            "Expected --fill '<css>=<value>', such as --fill '#email=test@example.com'",
        );
    }

    return { selector, value: text.slice(at + 1) };
};

/** What an audit in WebKit starts from, besides the address. */
export interface LabStart {
    throttle: NetworkThrottlePreset;
    /** Undefined: the page is looked at as it opens. */
    setup: LabSetup | undefined;
    /** Of the state that the page is brought to, for the name of its picture and report. */
    state: string;
}

export const labStartOf = ({ values, cfg }: Pick<CliContext, 'values' | 'cfg'>): LabStart => {
    const { offline = false, press } = values;
    const fills = (values.fill ?? []).map(parseFill);
    // The config has it for `vitals` and `audit --budget`: here only the flag counts.
    const throttle = (values.throttle === undefined ? undefined : cfg.throttle) ?? 'none';
    const isChanged = fills.length > 0 || press !== undefined;

    if (press === '') throw new Error("Expected --press '<css>'");

    return {
        throttle,
        setup:
            isChanged || offline || throttle !== 'none'
                ? { fills, offline, ...(press === undefined ? {} : { press }) }
                : undefined,
        state: [isChanged && 'filled', offline && 'offline'].filter(Boolean).join('-'),
    };
};

/** For the report: which fields, never what was typed. */
export const describeStart = ({ throttle, setup }: Pick<LabStart, 'throttle' | 'setup'>) => ({
    throttle: throttle === 'none' ? null : throttle,
    filled: (setup?.fills ?? []).map(({ selector }) => redactSecrets(selector)),
    offline: setup?.offline ?? false,
    pressed: setup?.press === undefined ? null : redactSecrets(setup.press),
});

/** For JUnit XML: the network, where it is not the one of this computer. */
export const networkProperty = ({
    throttle,
    setup,
}: Pick<LabStart, 'throttle' | 'setup'>): Record<string, string> => {
    const network = [throttle !== 'none' && throttle, setup?.offline && 'offline'].filter(Boolean);

    return network.length > 0 ? { network: `${network.join(', then ')} (simulated)` } : {};
};
