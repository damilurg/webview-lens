import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import type { Fidelity } from '../src/core/device.ts';
import {
    DEVICE_PROFILES,
    type DeviceProfile,
    findProfile,
    formatLabReport,
    labReport,
    profileId,
} from '../src/core/device-profile.ts';
import { detectWebViewEnv } from '../src/rum/context.ts';

interface PlaywrightDevice {
    userAgent: string;
    screen: { width: number; height: number };
    viewport: { width: number; height: number };
    deviceScaleFactor: number;
    hasTouch: boolean;
    defaultBrowserType: string;
}

const { devices } = JSON.parse(
    fs.readFileSync(
        path.join(import.meta.dirname, 'fixtures', 'playwright-1.66.1-iphones.json'),
        'utf8',
    ),
) as { devices: Record<string, PlaywrightDevice> };

const sourceOf = (label: string): PlaywrightDevice => {
    const device = devices[label];

    assert.ok(device, `${label} is not in the list the profiles are made from`);

    return device;
};

const FIRST_VERSIONS = [
    'iphone-16@1',
    'iphone-16-pro@1',
    'iphone-16e@1',
    'iphone-17@1',
    'iphone-17-pro-max@1',
];

/**
 * Screenshot sizes Apple accepts for the group of phones a model is in, portrait, pixels.
 * https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/
 * (read on 2026-12-24).
 */
const APPLE_SIZES: Readonly<Record<string, readonly string[]>> = {
    'iphone-17-pro-max': ['1260x2736', '1290x2796', '1320x2868'],
    'iphone-17': ['1179x2556', '1206x2622'],
    'iphone-16-pro': ['1179x2556', '1206x2622'],
    'iphone-16': ['1179x2556', '1206x2622'],
    'iphone-16e': ['1170x2532', '1125x2436', '1080x2340'],
};

const pro = findProfile('iphone-16-pro@1');

describe('Device profiles: the numbers', () => {
    // A report names a profile with its version. When the numbers have to change, add the next
    // version next to this one: a page checked with version 1 must get the same again.
    it('version 1 of every profile stays what it was made from', () => {
        for (const id of FIRST_VERSIONS) {
            const profile = findProfile(id);
            const portrait = sourceOf(profile.label);
            const landscape = sourceOf(`${profile.label} landscape`);

            assert.equal(profileId(profile), id);
            assert.deepEqual(profile.screen, portrait.screen, id);
            assert.deepEqual(
                profile.viewport,
                { portrait: portrait.viewport, landscape: landscape.viewport },
                id,
            );
            assert.equal(profile.deviceScaleFactor, portrait.deviceScaleFactor, id);
            assert.equal(profile.touch, portrait.hasTouch, id);
            assert.equal(profile.userAgent, portrait.userAgent, id);
            assert.equal(profile.userAgent, landscape.userAgent, id);
            assert.equal(profile.engine.name, portrait.defaultBrowserType, id);
        }
    });

    it('the screen in pixels is one that Apple names for this group of phones', () => {
        for (const profile of DEVICE_PROFILES) {
            const { screen, deviceScaleFactor: scale } = profile;

            assert.ok(
                APPLE_SIZES[profile.name]?.includes(
                    `${screen.width * scale}x${screen.height * scale}`,
                ),
                profileId(profile),
            );
        }
    });

    it('the page is never larger than the screen, and turns with the phone', () => {
        for (const { screen, viewport } of DEVICE_PROFILES) {
            assert.ok(viewport.portrait.width <= screen.width);
            assert.ok(viewport.portrait.height <= screen.height);
            assert.ok(viewport.portrait.width < viewport.portrait.height);
            assert.ok(viewport.landscape.width <= screen.height);
            assert.ok(viewport.landscape.height <= screen.width);
            assert.ok(viewport.landscape.width > viewport.landscape.height);
        }
    });

    it('a name and version belong to one profile, and versions are whole numbers from 1', () => {
        const ids = DEVICE_PROFILES.map(profileId);

        assert.equal(new Set(ids).size, ids.length);
        for (const { version } of DEVICE_PROFILES) {
            assert.ok(Number.isInteger(version) && version >= 1);
        }
    });
});

describe('Device profiles: finding one', () => {
    const versions: readonly DeviceProfile[] = [
        { ...pro, version: 1 },
        { ...pro, version: 10 },
        { ...pro, version: 2 },
    ];

    it('a name alone gives the newest version, a name with a version exactly that one', () => {
        assert.equal(findProfile('iphone-16-pro', versions).version, 10);
        assert.equal(findProfile('iphone-16-pro@2', versions).version, 2);
    });

    it('an unknown name lists what there is', () => {
        assert.throws(() => findProfile('iphone-99'), {
            message: `No device profile "iphone-99". There are: ${DEVICE_PROFILES.map(profileId).join(', ')}`,
        });
    });

    it('another version is never given instead of the one that was asked for', () => {
        for (const reference of ['iphone-16-pro@3', 'iphone-16-pro@', 'iphone-16-pro@1.0', '@1']) {
            assert.throws(
                () => findProfile(reference, versions),
                /There are: iphone-16-pro@1, /,
                reference,
            );
        }
    });
});

describe('Device profiles: not the WebView of an app', () => {
    it('the user agent is the one of Mobile Safari and does not pass for a WKWebView', () => {
        for (const profile of DEVICE_PROFILES) {
            assert.equal(profile.imitates, 'mobile-safari');
            // The classifier that RUM uses: reports from the lab do not count as the app's.
            assert.equal(detectWebViewEnv(profile.userAgent), 'browser', profileId(profile));
            assert.ok(
                profile.userAgent.includes(` Version/${profile.engine.version} `),
                `${profileId(profile)}: the user agent names another version than the engine`,
            );
        }
    });
});

describe('Lab report', () => {
    it('says which profile it was, how the page was shown and what is only simulated', () => {
        assert.deepEqual(labReport({ profile: pro, runningEngine: '27.2' }), {
            profile: 'iphone-16-pro@1',
            device: 'iPhone 16 Pro',
            runtime: 'browser',
            orientation: 'portrait',
            screen: { width: 402, height: 874 },
            viewport: { width: 402, height: 681 },
            deviceScaleFactor: 3,
            touch: true,
            userAgent: pro.userAgent,
            imitates: 'mobile-safari',
            engine: { name: 'webkit', expected: '27.2', running: '27.2', matches: true },
            fidelity: {
                viewport: 'simulated',
                pixels: 'simulated',
                touch: 'simulated',
                orientation: 'simulated',
                userAgent: 'simulated',
                engine: 'simulated',
                safeArea: 'unsupported',
                keyboard: 'unsupported',
                autofill: 'unsupported',
                swipeNavigation: 'unsupported',
                systemDialogs: 'unsupported',
                bridge: 'unsupported',
            },
        });
    });

    it('the same input gives the same report, also after JSON', () => {
        const options = { profile: pro, orientation: 'landscape', runningEngine: '27.2' } as const;
        const report = labReport(options);

        assert.deepEqual(labReport(options), report);
        assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
        assert.deepEqual(report.viewport, { width: 756, height: 352 });
    });

    it('nothing in a browser is called native', () => {
        const native: Fidelity = 'native';

        for (const profile of DEVICE_PROFILES) {
            assert.ok(!Object.values(labReport({ profile }).fidelity).includes(native));
        }
    });

    it('an engine of another version is named, an unknown one is not taken for a match', () => {
        const other = labReport({ profile: pro, runningEngine: '26.0' });
        const unknown = labReport({ profile: pro });

        assert.equal(other.engine.matches, false);
        assert.equal(
            formatLabReport(other)[2],
            'Engine: WebKit 26.0, the profile was made for 27.2',
        );
        assert.equal(unknown.engine.running, null);
        assert.equal(unknown.engine.matches, null);
        assert.equal(
            formatLabReport(unknown)[2],
            'Engine: WebKit of an unknown version, the profile was made for 27.2',
        );
    });

    it('in words: a browser and not an iPhone, with what has to be checked on a phone', () => {
        assert.deepEqual(formatLabReport(labReport({ profile: pro, runningEngine: '27.2' })), [
            'iPhone 16 Pro (iphone-16-pro@1), portrait: 402x681 CSS px at 3x',
            "A browser on this computer, not an iPhone: size and user agent as in Mobile Safari, not as in an app's WKWebView",
            'Engine: WebKit 27.2',
            'Simulated: viewport, pixels, touch, orientation, user agent, engine',
            'Not supported here, check it on a phone: safe area, keyboard, autofill, swipe navigation, system dialogs, bridge',
        ]);
    });
});
