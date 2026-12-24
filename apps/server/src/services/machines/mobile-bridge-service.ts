import { randomUUID } from 'node:crypto';
import {
  type MobileBackendKind,
  type MobileControlHolder,
  type MobileControlLockState,
  type MobileDeviceKind,
  type MobileHostCapabilities,
  type MobileStreamFrame,
  mobileBackendForDeviceKind,
  mobileHostCapabilitiesSchema,
  mobileStreamFrameSchema,
} from '@cairn/shared';

export interface MobileServerSession {
  sessionId: string;
  teamId: string;
  machineId: string;
  deviceId: string;
  deviceKind: MobileDeviceKind;
  backend: MobileBackendKind;
  lock: MobileControlLockState;
  lastFrameSeq: number;
}

export interface OpenMobileServerSessionInput {
  teamId: string;
  machineId: string;
  deviceId: string;
  deviceKind: MobileDeviceKind;
}

interface InternalServerSession extends MobileServerSession {
  subscribers: Set<(frame: MobileStreamFrame) => void>;
}

export function createMobileBridgeService(options?: { now?: () => number }) {
  const now = options?.now ?? (() => Date.now());
  const capabilitiesByMachine = new Map<string, MobileHostCapabilities>();
  const sessions = new Map<string, InternalServerSession>();

  const toPublic = (session: InternalServerSession): MobileServerSession => ({
    sessionId: session.sessionId,
    teamId: session.teamId,
    machineId: session.machineId,
    deviceId: session.deviceId,
    deviceKind: session.deviceKind,
    backend: session.backend,
    lock: { ...session.lock },
    lastFrameSeq: session.lastFrameSeq,
  });

  function reportCapabilities(machineId: string, capabilities: MobileHostCapabilities): void {
    capabilitiesByMachine.set(machineId, mobileHostCapabilitiesSchema.parse(capabilities));
  }

  function getCapabilities(machineId: string): MobileHostCapabilities | undefined {
    return capabilitiesByMachine.get(machineId);
  }

  function openSession(input: OpenMobileServerSessionInput): MobileServerSession {
    const sessionId = randomUUID();
    const session: InternalServerSession = {
      sessionId,
      teamId: input.teamId,
      machineId: input.machineId,
      deviceId: input.deviceId,
      deviceKind: input.deviceKind,
      backend: mobileBackendForDeviceKind(input.deviceKind),
      lock: { holder: null, holderId: null, fence: 0, acquiredAt: null },
      lastFrameSeq: 0,
      subscribers: new Set(),
    };
    sessions.set(sessionId, session);
    return toPublic(session);
  }

  function subscribeFrames(
    sessionId: string,
    listener: (frame: MobileStreamFrame) => void,
  ): () => void {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`mobile session ${sessionId} not found`);
    session.subscribers.add(listener);
    return () => {
      session.subscribers.delete(listener);
    };
  }

  function pushFrame(sessionId: string, frame: MobileStreamFrame): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    const parsed = mobileStreamFrameSchema.parse(frame);
    session.lastFrameSeq = parsed.seq;
    for (const listener of session.subscribers) {
      listener(parsed);
    }
  }

  function acquireControl(
    sessionId: string,
    holder: MobileControlHolder,
    holderId: string,
    opts?: { forceTakeover?: boolean },
  ): { ok: boolean; state: MobileControlLockState } {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`mobile session ${sessionId} not found`);
    const current = session.lock;
    if (current.holder === holder && current.holderId === holderId) {
      return { ok: true, state: { ...current } };
    }
    const canPreempt =
      current.holder === null ||
      (holder === 'human' && current.holder === 'agent' && opts?.forceTakeover === true);
    if (!canPreempt) {
      return { ok: false, state: { ...current } };
    }
    session.lock = {
      holder,
      holderId,
      fence: current.fence + 1,
      acquiredAt: now(),
    };
    return { ok: true, state: { ...session.lock } };
  }

  function releaseControl(
    sessionId: string,
    holder: MobileControlHolder,
    holderId: string,
  ): MobileControlLockState {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`mobile session ${sessionId} not found`);
    if (session.lock.holder === holder && session.lock.holderId === holderId) {
      session.lock = {
        holder: null,
        holderId: null,
        fence: session.lock.fence,
        acquiredAt: null,
      };
    }
    return { ...session.lock };
  }

  function closeSession(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    session.subscribers.clear();
    sessions.delete(sessionId);
  }

  function closeMachineSessions(machineId: string): void {
    for (const [sessionId, session] of sessions) {
      if (session.machineId !== machineId) continue;
      session.subscribers.clear();
      sessions.delete(sessionId);
    }
  }

  function close(): void {
    for (const session of sessions.values()) {
      session.subscribers.clear();
    }
    sessions.clear();
  }

  function getSession(sessionId: string): MobileServerSession | undefined {
    const session = sessions.get(sessionId);
    return session ? toPublic(session) : undefined;
  }

  return {
    reportCapabilities,
    getCapabilities,
    openSession,
    subscribeFrames,
    pushFrame,
    acquireControl,
    releaseControl,
    closeSession,
    closeMachineSessions,
    close,
    getSession,
  };
}
