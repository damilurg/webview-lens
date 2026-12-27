// What a command needs from a platform, in four small parts. Each provider has all four and passes
// the same tests (test/helpers/provider-contract.ts); what it cannot do rejects with
// UnsupportedError, and its capabilities say so beforehand.
//
// Internal: DeviceDriver and InspectorSession stay the public contract, and the providers are made of
// them.

import type { Capabilities, DeviceDescriptor, Platform } from '../../core/device.ts';
import type { Scope } from '../../core/scope.ts';
import type { FoundPage, SessionDevice } from '../../core/session.ts';
import type { PairAndroidOptions } from '../adb-pair.ts';
import type { OverrideOptions } from '../override.ts';
import type { ScreenCapture } from '../screenshot.ts';
import type {
    DoctorReport,
    DriverTargetOptions,
    InspectableTarget,
    InspectorSession,
    TargetPredicate,
} from './types.ts';

export interface DiscoveryPort {
    /**
     * The phones this provider sees, one entry for each connection: a phone on a cable and Wi-Fi may
     * be there twice, with the same id. Empty without the provider's tool.
     */
    list(signal?: AbortSignal): Promise<readonly DeviceDescriptor[]>;
}

export type PairingOptions = Pick<PairAndroidOptions, 'address' | 'askCode' | 'log' | 'adbPath'>;

export interface PairingPort {
    /** Pairs a phone by the code it shows and connects it. */
    pair(options: PairingOptions): Promise<DeviceDescriptor>;
}

/** Every operation is there: one that the platform lacks rejects with UnsupportedError. */
export type CompleteSession = Required<InspectorSession> & ScreenCapture;

export interface FollowOptions extends Omit<DriverTargetOptions, 'signal'> {
    matches: TargetPredicate;
    /**
     * Of several matching pages the one on screen, which may take asking each of them. Default: true.
     * On iOS that takes a page from another inspector for a moment.
     */
    onScreen?: boolean;
}

/**
 * The page of one phone, for a whole command: any phone has the first page, and from then on only
 * that phone is looked at. The two steps fit createSession.
 */
export interface PageFollower {
    /** The phone; after the first page the same one, as soon as it is back. */
    findDevice(scope: Pick<Scope, 'signal'>): Promise<SessionDevice>;
    /** The page on the phone that findDevice gave last. */
    findPage(
        device: SessionDevice,
        scope: Pick<Scope, 'signal'>,
    ): Promise<FoundPage<InspectableTarget>>;
    /**
     * `doctor` of that phone, at once: for a caller who is asked again and again and cannot wait. The first
     * report with pages decides which phone it is, as the first page does. While that one is away, the
     * report says so and has no pages; it never has those of another phone.
     */
    report(): Promise<DoctorReport>;
    /** What `--serial` would call the phone; undefined before the first page. */
    readonly serial: string | undefined;
}

export interface InspectorPort {
    follow(options: FollowOptions): PageFollower;
    inspect(target: InspectableTarget): Promise<CompleteSession>;
}

/** What to serve in place of the stand, said the same way on each platform. */
export type OverrideRules = Pick<
    OverrideOptions,
    | 'remote'
    | 'local'
    | 'remoteBase'
    | 'localBase'
    | 'quietPrefixes'
    | 'bypassPrefixes'
    | 'forwardedHeaders'
    | 'allowCredentials'
    | 'logger'
>;

/** Sockets and streams, for an override that answers inside the page (a proxy passes them on as they are). */
export type InPageRules = Required<Pick<OverrideOptions, 'wsPrefixes' | 'hmrPorts' | 'ssePolicy'>>;

export interface RunningOverride {
    /** Stops serving the local page. Later calls change nothing. */
    close(): void | Promise<void>;
}

/** `Options` add where: a page on Android, a port for the proxy on iOS. */
export interface OverridePort<
    Options extends OverrideRules = never,
    Running extends RunningOverride = RunningOverride,
> {
    readonly start: (options: Options) => Promise<Running>;
}

export interface DeviceProvider {
    readonly name: string;
    readonly platform: Platform;
    readonly capabilities: Capabilities;
    readonly discovery: DiscoveryPort;
    readonly pairing: PairingPort;
    readonly inspector: InspectorPort;
    readonly override: OverridePort;
}
