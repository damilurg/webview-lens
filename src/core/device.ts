// What is said about a phone, or whatever else shows the page, in the same words for every
// platform: which one it is, how it is reached and what can be done with it.
//
// Internal: the names a package user would see are not decided yet.

export type Platform = 'android' | 'ios';

/** What runs the page. Independent of the platform and of the transport. */
export type Runtime = 'physical' | 'simulator' | 'emulator' | 'browser';

export type Transport = 'usb' | 'wifi' | 'local' | 'remote';

/** How far a thing can be trusted: the phone's own, made to look like it, or not there at all. */
export type Fidelity = 'native' | 'simulated' | 'unsupported';

/** What not every provider can do. Listing the phones and reading a page are what each one does. */
export type Capability =
    'pairing' | 'override' | 'networkThrottle' | 'cpuThrottle' | 'memory' | 'logs' | 'screenshot';

/** `false`: the operation rejects with UnsupportedError. It never pretends to have worked. */
export type Capabilities = Readonly<Record<Capability, boolean>>;

export interface DeviceDescriptor {
    /** Which implementation sees the phone. */
    readonly provider: string;
    readonly platform: Platform;
    /**
     * Which phone it is: the same on a cable and over Wi-Fi, today and tomorrow. Missing while the
     * phone does not tell it, such as before it has allowed debugging.
     */
    readonly id?: string;
    /** What the provider's tool calls it now, and what `--serial` takes. */
    readonly address: string;
    readonly runtime: Runtime;
    readonly transport: Transport;
    /** The other operations can be used with it. */
    readonly ready: boolean;
    readonly name?: string;
    readonly capabilities: Capabilities;
}

const NAMES: Readonly<Record<Capability, string>> = {
    pairing: 'Pairing by code',
    override: 'The local page in the app',
    networkThrottle: 'Network throttling',
    cpuThrottle: 'CPU throttling',
    memory: 'Memory use of the page',
    logs: 'The console of the page',
    screenshot: 'A picture of the page',
};

/** The provider has no such operation: trying again does not help, another platform may. */
export class UnsupportedError extends Error {
    readonly capability: Capability;
    readonly provider: string;

    constructor(
        capability: Capability,
        { provider, platform }: Pick<DeviceDescriptor, 'provider' | 'platform'>,
        message = `${NAMES[capability]} is not supported on ${platform}`,
    ) {
        super(message);
        this.name = 'UnsupportedError';
        this.capability = capability;
        this.provider = provider;
    }
}
