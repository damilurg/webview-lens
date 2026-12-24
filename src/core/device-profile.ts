// What a browser on this computer is set to so that a page gets the size, the pixels and the touch of
// an iPhone, and what a report has to say about it. It finds layout and WebKit problems without a
// phone. It is not an iPhone, and not the WKWebView of an app.
//
// Internal: no command uses the profiles yet, and nothing here depends on what runs the browser.

import type { Fidelity, Platform, Runtime } from './device.ts';

export type Orientation = 'portrait' | 'landscape';

/** CSS px. */
export interface Size {
    readonly width: number;
    readonly height: number;
}

export interface Engine {
    readonly name: 'webkit';
    readonly version: string;
}

export interface DeviceProfile {
    readonly name: string;
    /**
     * The numbers of a version never change, so that a report can be repeated from `name@version`.
     * New numbers are a new version, added next to the old one.
     */
    readonly version: number;
    readonly label: string;
    readonly platform: Platform;
    /** Stays portrait when the phone is turned, as in the source. */
    readonly screen: Size;
    /** What is left for the page between the bars of the browser named in `imitates`. */
    readonly viewport: Readonly<Record<Orientation, Size>>;
    readonly deviceScaleFactor: number;
    readonly touch: boolean;
    readonly userAgent: string;
    /**
     * Whose viewport and user agent these are. The WKWebView of an app is no possible value: its page
     * is as large as the app makes it, and its user agent has no `Version/… Safari/…`.
     */
    readonly imitates: 'mobile-safari';
    /** The engine the profile was made for. The one that runs may be another: see `labReport`. */
    readonly engine: Engine;
}

// Copied from the list of devices in playwright-core 1.66.1 (Apache-2.0, Microsoft Corporation;
// test/fixtures/playwright-1.66.1-iphones.json is that part of it). The list changes with every release
// of Playwright, the user agent at least, so it is copied and not read from whatever is installed.
// iPhone SE is not here: the list gives it the whole screen as the viewport, without Safari's bars.
// The iPhone 18 models are not here: the list does not have them.
const SAFARI_27_2 = {
    version: 1,
    platform: 'ios',
    deviceScaleFactor: 3,
    touch: true,
    userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1',
    imitates: 'mobile-safari',
    engine: { name: 'webkit', version: '27.2' },
} as const;

export const DEVICE_PROFILES: readonly DeviceProfile[] = [
    {
        ...SAFARI_27_2,
        name: 'iphone-16e',
        label: 'iPhone 16e',
        screen: { width: 390, height: 844 },
        viewport: {
            portrait: { width: 390, height: 651 },
            landscape: { width: 726, height: 340 },
        },
    },
    {
        ...SAFARI_27_2,
        name: 'iphone-16',
        label: 'iPhone 16',
        screen: { width: 393, height: 852 },
        viewport: {
            portrait: { width: 393, height: 659 },
            landscape: { width: 734, height: 343 },
        },
    },
    {
        ...SAFARI_27_2,
        name: 'iphone-16-pro',
        label: 'iPhone 16 Pro',
        screen: { width: 402, height: 874 },
        viewport: {
            portrait: { width: 402, height: 681 },
            landscape: { width: 756, height: 352 },
        },
    },
    {
        ...SAFARI_27_2,
        name: 'iphone-17',
        label: 'iPhone 17',
        screen: { width: 402, height: 874 },
        viewport: {
            portrait: { width: 402, height: 681 },
            landscape: { width: 756, height: 352 },
        },
    },
    {
        ...SAFARI_27_2,
        name: 'iphone-17-pro-max',
        label: 'iPhone 17 Pro Max',
        screen: { width: 440, height: 956 },
        viewport: {
            portrait: { width: 440, height: 763 },
            landscape: { width: 838, height: 390 },
        },
    },
];

/** What a report calls the profile, and what finds the same numbers again. */
export const profileId = ({ name, version }: Pick<DeviceProfile, 'name' | 'version'>): string =>
    `${name}@${version}`;

/** `iphone-16-pro`: its newest version; `iphone-16-pro@1`: that version or an error, never another. */
export const findProfile = (
    reference: string,
    profiles: readonly DeviceProfile[] = DEVICE_PROFILES,
): DeviceProfile => {
    const [newest] = profiles
        .filter((profile) => profile.name === reference || profileId(profile) === reference)
        .toSorted((a, b) => b.version - a.version);

    if (newest) return newest;

    throw new Error(
        `No device profile "${reference}". There are: ${profiles.map(profileId).join(', ')}`,
    );
};

/** What somebody who reads a report may take for checked, and how far each of it is. */
const LAB_FIDELITY = {
    viewport: 'simulated',
    pixels: 'simulated',
    touch: 'simulated',
    orientation: 'simulated',
    userAgent: 'simulated',
    // WebKit built for this computer: not the one of iOS, whatever its version is.
    engine: 'simulated',
    safeArea: 'unsupported',
    keyboard: 'unsupported',
    autofill: 'unsupported',
    swipeNavigation: 'unsupported',
    systemDialogs: 'unsupported',
    bridge: 'unsupported',
} as const satisfies Readonly<Record<string, Fidelity>>;

export type LabAspect = keyof typeof LAB_FIDELITY;

export interface LabReport {
    /** `name@version` */
    readonly profile: string;
    readonly device: string;
    readonly runtime: Extract<Runtime, 'browser'>;
    readonly orientation: Orientation;
    readonly screen: Size;
    readonly viewport: Size;
    readonly deviceScaleFactor: number;
    readonly touch: boolean;
    readonly userAgent: string;
    readonly imitates: DeviceProfile['imitates'];
    readonly engine: {
        readonly name: Engine['name'];
        readonly expected: string;
        /** `null`: whoever ran the browser did not say. */
        readonly running: string | null;
        readonly matches: boolean | null;
    };
    readonly fidelity: Readonly<Record<LabAspect, Fidelity>>;
}

export interface LabReportOptions {
    profile: DeviceProfile;
    orientation?: Orientation;
    /** The version that the running browser gives. */
    runningEngine?: string;
}

export const labReport = ({
    profile,
    orientation = 'portrait',
    runningEngine,
}: LabReportOptions): LabReport => ({
    profile: profileId(profile),
    device: profile.label,
    runtime: 'browser',
    orientation,
    screen: profile.screen,
    viewport: profile.viewport[orientation],
    deviceScaleFactor: profile.deviceScaleFactor,
    touch: profile.touch,
    userAgent: profile.userAgent,
    imitates: profile.imitates,
    engine: {
        name: profile.engine.name,
        expected: profile.engine.version,
        running: runningEngine ?? null,
        matches: runningEngine === undefined ? null : runningEngine === profile.engine.version,
    },
    fidelity: LAB_FIDELITY,
});

const ASPECTS: ReadonlyArray<readonly [LabAspect, string]> = [
    ['viewport', 'viewport'],
    ['pixels', 'pixels'],
    ['touch', 'touch'],
    ['orientation', 'orientation'],
    ['userAgent', 'user agent'],
    ['engine', 'engine'],
    ['safeArea', 'safe area'],
    ['keyboard', 'keyboard'],
    ['autofill', 'autofill'],
    ['swipeNavigation', 'swipe navigation'],
    ['systemDialogs', 'system dialogs'],
    ['bridge', 'bridge'],
];

const describeEngine = ({ expected, running, matches }: LabReport['engine']): string => {
    if (running === null) {
        return `Engine: WebKit of an unknown version, the profile was made for ${expected}`;
    }

    return `Engine: WebKit ${running}${matches ? '' : `, the profile was made for ${expected}`}`;
};

/** The report in words, one line each. */
export const formatLabReport = (report: LabReport): string[] => {
    const { profile, device, orientation, viewport, deviceScaleFactor, engine, fidelity } = report;
    const named = (wanted: Fidelity): string =>
        ASPECTS.filter(([aspect]) => fidelity[aspect] === wanted)
            .map(([, name]) => name)
            .join(', ');

    return [
        `${device} (${profile}), ${orientation}: ${viewport.width}x${viewport.height} CSS px at ${deviceScaleFactor}x`,
        "A browser on this computer, not an iPhone: size and user agent as in Mobile Safari, not as in an app's WKWebView",
        describeEngine(engine),
        `Simulated: ${named('simulated')}`,
        `Not supported here, check it on a phone: ${named('unsupported')}`,
    ];
};
