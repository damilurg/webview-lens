// The training contract, and small ones around a single method. No real app has these methods.
import fs from 'node:fs';
import path from 'node:path';

import { type BridgeContract, defineBridge } from '../../src/bridge/index.ts';
import { parseJson } from '../../src/shared/decode.ts';

export const TRAINING_FILE = path.resolve(
    import.meta.dirname,
    '../../examples/bridge/training-contract.json',
);

/** As it is in the file: a test may change its own copy. */
export const trainingJson = () =>
    parseJson(fs.readFileSync(TRAINING_FILE, 'utf8')) as Record<string, any>;

export const training = (): BridgeContract => defineBridge(trainingJson());

/** A contract with one method, called `ask`. */
export const contractWith = (method: object, more: object = {}) => ({
    schema: 'webview-lens/bridge-1',
    name: 'one',
    version: '1.0.0',
    android: { namespace: 'App' },
    ios: {},
    methods: { ask: method },
    ...more,
});
