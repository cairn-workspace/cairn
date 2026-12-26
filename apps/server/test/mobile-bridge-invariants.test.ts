import { describe, expect, it, vi } from 'vitest';
import { createMobileBridgeService } from '../src/services/machines/mobile-bridge-service.js';

describe('mobile bridge control-lock and SSE stream invariants', () => {
  it('enforces single-holder mutual exclusion and monotonic fencing across handoffs', async () => {
    let clock = 1000;
    const onInput = vi.fn();
    const svc = createMobileBridgeService({ now: () => (clock += 100), onInput });
    const session = svc.openSession({
      teamId: 'team-1',
      machineId: 'machine-1',
      deviceId: 'iphone-1',
      deviceKind: 'ios-simulator',
    });

    const first = svc.acquireControl(session.sessionId, 'agent', 'agent-1');
    expect(first.ok).toBe(true);
    expect(first.state.holder).toBe('agent');
    expect(first.state.fence).toBe(1);

    const blockedHuman = svc.acquireControl(session.sessionId, 'human', 'user-1');
    expect(blockedHuman.ok).toBe(false);
    expect(blockedHuman.state.holder).toBe('agent');
    expect(blockedHuman.state.fence).toBe(1);

    const takeover = svc.acquireControl(session.sessionId, 'human', 'user-1', {
      forceTakeover: true,
    });
    expect(takeover.ok).toBe(true);
    expect(takeover.state.holder).toBe('human');
    expect(takeover.state.fence).toBe(2);

    const agentPreemptAttempt = svc.acquireControl(session.sessionId, 'agent', 'agent-1', {
      forceTakeover: true,
    });
    expect(agentPreemptAttempt.ok).toBe(false);
    expect(agentPreemptAttempt.state.holder).toBe('human');
    expect(agentPreemptAttempt.state.fence).toBe(2);

    const staleAgentInput = await svc.forwardInput(session.sessionId, 'agent', 'agent-1', {
      kind: 'home',
    });
    expect(staleAgentInput.ok).toBe(false);
    expect(staleAgentInput.reason).toBe('control_conflict');
    expect(onInput).not.toHaveBeenCalled();

    const activeHumanInput = await svc.forwardInput(session.sessionId, 'human', 'user-1', {
      kind: 'tap',
      x: 0.5,
      y: 0.5,
    });
    expect(activeHumanInput.ok).toBe(true);
    expect(onInput).toHaveBeenCalledTimes(1);

    const released = svc.releaseControl(session.sessionId, 'human', 'user-1');
    expect(released.holder).toBeNull();
    expect(released.fence).toBe(2);

    const reacquired = svc.acquireControl(session.sessionId, 'agent', 'agent-2');
    expect(reacquired.ok).toBe(true);
    expect(reacquired.state.fence).toBe(3);

    const revokedHumanInput = await svc.forwardInput(session.sessionId, 'human', 'user-1', {
      kind: 'back',
    });
    expect(revokedHumanInput.ok).toBe(false);
    expect(revokedHumanInput.reason).toBe('control_conflict');
  });

  it('isolates SSE frame fan-out across superseded and active sessions', () => {
    const svc = createMobileBridgeService();
    const s1 = svc.openSession({
      teamId: 'team-1',
      machineId: 'machine-1',
      deviceId: 'iphone-1',
      deviceKind: 'ios-simulator',
    });
    const s1Frames: number[] = [];
    svc.subscribeFrames(s1.sessionId, (frame) => s1Frames.push(frame.seq));

    svc.pushFrame(s1.sessionId, {
      sessionId: s1.sessionId,
      seq: 1,
      codec: 'png',
      width: 390,
      height: 844,
      timestampMs: 1000,
      keyframe: true,
      dataBase64: 'AAAAAQ==',
    });
    expect(s1Frames).toEqual([1]);

    svc.closeSession(s1.sessionId);

    const s2 = svc.openSession({
      teamId: 'team-1',
      machineId: 'machine-1',
      deviceId: 'iphone-1',
      deviceKind: 'ios-simulator',
    });
    const s2Frames: number[] = [];
    svc.subscribeFrames(s2.sessionId, (frame) => s2Frames.push(frame.seq));

    svc.pushFrame(s1.sessionId, {
      sessionId: s1.sessionId,
      seq: 2,
      codec: 'png',
      width: 390,
      height: 844,
      timestampMs: 1100,
      keyframe: true,
      dataBase64: 'AAAAAQ==',
    });
    expect(s1Frames).toEqual([1]);
    expect(s2Frames).toEqual([]);

    svc.pushFrame(s2.sessionId, {
      sessionId: s2.sessionId,
      seq: 1,
      codec: 'png',
      width: 390,
      height: 844,
      timestampMs: 1200,
      keyframe: true,
      dataBase64: 'AAAAAQ==',
    });
    expect(s2Frames).toEqual([1]);
  });
});
