import { resolveMobileHostCapabilities } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { createMobileBridgeService } from '../src/services/machines/mobile-bridge-service.js';

describe('server mobile bridge session and lock coordinator', () => {
  it('tracks machine capabilities, fans out frames, enforces single-holder lock, and cleans up on disconnect', () => {
    const svc = createMobileBridgeService();
    svc.reportCapabilities(
      'machine-1',
      resolveMobileHostCapabilities({
        hostOs: 'macos',
        hasIphoneUse: true,
        hasScrcpy: true,
        hasAdb: true,
        hasMobileMcp: true,
        hasSimctl: true,
      }),
    );

    expect(svc.getCapabilities('machine-1')?.hostOs).toBe('macos');

    const session = svc.openSession({
      teamId: 'team-1',
      machineId: 'machine-1',
      deviceId: 'iphone-1',
      deviceKind: 'ios-device',
    });

    const frames: number[] = [];
    const unsubscribe = svc.subscribeFrames(session.sessionId, (frame) => frames.push(frame.seq));
    svc.pushFrame(session.sessionId, {
      sessionId: session.sessionId,
      seq: 1,
      codec: 'h264',
      width: 1179,
      height: 2556,
      timestampMs: 1000,
      keyframe: true,
      dataBase64: 'AAAAAQ==',
    });
    expect(frames).toEqual([1]);

    expect(svc.acquireControl(session.sessionId, 'human', 'user-1').ok).toBe(true);
    expect(svc.acquireControl(session.sessionId, 'agent', 'worker-1').ok).toBe(false);

    unsubscribe();
    svc.closeSession(session.sessionId);
    expect(svc.getSession(session.sessionId)).toBeUndefined();
  });

  it('closes sessions for a disconnected machine and clears all sessions on close', () => {
    const svc = createMobileBridgeService();
    const s1 = svc.openSession({
      teamId: 'team-1',
      machineId: 'machine-1',
      deviceId: 'iphone-1',
      deviceKind: 'ios-device',
    });
    const s2 = svc.openSession({
      teamId: 'team-1',
      machineId: 'machine-2',
      deviceId: 'android-1',
      deviceKind: 'android-emulator',
    });
    svc.closeMachineSessions('machine-1');
    expect(svc.getSession(s1.sessionId)).toBeUndefined();
    expect(svc.getSession(s2.sessionId)).toBeDefined();
    svc.close();
    expect(svc.getSession(s2.sessionId)).toBeUndefined();
  });
});
