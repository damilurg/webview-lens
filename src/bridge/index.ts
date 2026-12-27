// `webview-lens/bridge`: the contract between a web page and the app around it. It runs in a browser, in
// Node.js and in edge runtimes. New, and its names may still change before 1.0 (ADR-08).

export { compareContracts, type ContractComparison } from './compat.ts';
export {
    type AndroidBridge,
    BRIDGE_SCHEMA,
    type BridgeAnswer,
    type BridgeAnswers,
    type BridgeArgument,
    type BridgeCallback,
    type BridgeContract,
    type BridgeEnvelope,
    type BridgeEvent,
    type BridgeMethod,
    type BridgeMethodSide,
    type BridgePlatform,
    type CallMode,
    decodeContract,
    type DecodedContract,
    defineBridge,
    type IosBridge,
} from './contract.ts';
export type { ValueSchema, ValueType } from './value.ts';
