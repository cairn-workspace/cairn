import { randomUUID } from 'node:crypto';
import {
  acquireMobileControlLock,
  emptyMobileControlLock,
  type MobileBackendKind,
  type MobileControlHolder,
  type MobileControlLockState,
  type MobileDeviceKind,
  type MobileHostCapabilities,
  type MobileInputCommand,
  type MobileStreamFrame,
  mobileBackendForDeviceKind,
  mobileHostCapabilitiesSchema,
  mobileInputCommandSchema,
  mobileStreamFrameSchema,
  releaseMobileControlLock,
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

export function createMobileBridgeService(options?: {
  now?: () => number;
  onInput?: (session: MobileServerSession, input: MobileInputCommand) => void | Promise<void>;
}) {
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
      lock: emptyMobileControlLock(),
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
    const result = acquireMobileControlLock(session.lock, holder, holderId, now(), opts);
    if (result.ok) session.lock = result.state;
    return result;
  }

  function releaseControl(
    sessionId: string,
    holder: MobileControlHolder,
    holderId: string,
  ): MobileControlLockState {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`mobile session ${sessionId} not found`);
    session.lock = releaseMobileControlLock(session.lock, holder, holderId);
    return { ...session.lock };
  }

  async function forwardInput(
    sessionId: string,
    holder: MobileControlHolder,
    holderId: string,
    rawCommand: MobileInputCommand,
  ): Promise<{ ok: boolean; reason?: 'control_conflict'; state: MobileControlLockState }> {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`mobile session ${sessionId} not found`);
    const command = mobileInputCommandSchema.parse(rawCommand);
    if (
      session.lock.holder !== null &&
      (session.lock.holder !== holder || session.lock.holderId !== holderId)
    ) {
      return { ok: false, reason: 'control_conflict', state: { ...session.lock } };
    }
    if (options?.onInput) {
      await options.onInput(toPublic(session), command);
    }
    return { ok: true, state: { ...session.lock } };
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

  function listSessions(teamId?: string): MobileServerSession[] {
    const out: MobileServerSession[] = [];
    for (const session of sessions.values()) {
      if (teamId !== undefined && session.teamId !== teamId) continue;
      out.push(toPublic(session));
    }
    return out;
  }

  return {
    reportCapabilities,
    getCapabilities,
    openSession,
    subscribeFrames,
    pushFrame,
    acquireControl,
    releaseControl,
    forwardInput,
    closeSession,
    closeMachineSessions,
    close,
    getSession,
    listSessions,
  };
}

export type MobileBridgeService = ReturnType<typeof createMobileBridgeService>;
