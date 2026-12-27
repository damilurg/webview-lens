// An InspectorSession leaves out what its platform cannot do, and every caller has to look. Here the
// operation is there and says so.

import { type Capability, type DeviceDescriptor, UnsupportedError } from '../../core/device.ts';
import { canCaptureScreen } from '../screenshot.ts';
import type { CompleteSession } from './ports.ts';
import type { InspectorSession } from './types.ts';

export const completeSession = (
    session: InspectorSession,
    provider: Pick<DeviceDescriptor, 'provider' | 'platform'>,
): CompleteSession => {
    const unsupported = (capability: Capability) => (): Promise<never> =>
        Promise.reject(new UnsupportedError(capability, provider));

    return {
        ...session,
        setNetworkThrottle: session.setNetworkThrottle ?? unsupported('networkThrottle'),
        setCpuThrottle: session.setCpuThrottle ?? unsupported('cpuThrottle'),
        getMemoryUsageMb: session.getMemoryUsageMb ?? unsupported('memory'),
        attachTelemetry: session.attachTelemetry ?? unsupported('logs'),
        captureScreen: canCaptureScreen(session)
            ? session.captureScreen
            : unsupported('screenshot'),
    };
};
