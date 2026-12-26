import { randomUUID } from 'node:crypto';
import {
  acquireMobileControlLock,
  emptyMobileControlLock,
  type MobileBackendKind,
  type MobileControlHolder,
  type MobileControlLockState,
  type MobileDeviceKind,
  type MobileHostOs,
  type MobileInputCommand,
  mobileBackendForDeviceKind,
  mobileInputCommandSchema,
  releaseMobileControlLock,
} from '@cairn/shared';
import type {
  MobileDeviceAdapter,
  MobileInputResult,
  MobileRawFrame,
  MobileStreamHandle,
} from './mobile-adapters.js';

export type {
  MobileDeviceAdapter,
  MobileInputResult,
  MobileRawFrame,
  MobileStreamHandle,
} from './mobile-adapters.js';

class MobileDeviceBusyError extends Error {
  readonly deviceId: string;
  readonly existingSessionId: string;

  constructor(deviceId: string, existingSessionId: string) {
    super(`mobile device ${deviceId} is already active in session ${existingSessionId}`);
    this.name = 'MobileDeviceBusyError';
    this.deviceId = deviceId;
    this.existingSessionId = existingSessionId;
  }
}

export class MobileControlConflictError extends Error {
  readonly holder: MobileControlHolder | null;
  readonly holderId: string | null;

  constructor(message: string, holder: MobileControlHolder | null, holderId: string | null) {
    super(message);
    this.name = 'MobileControlConflictError';
    this.holder = holder;
    this.holderId = holderId;
  }
}

export interface MobileSequencedFrame extends MobileRawFrame {
  sessionId: string;
  seq: number;
  timestampMs: number;
}

export interface MobileControlAcquireResult {
  ok: boolean;
  state: MobileControlLockState;
}

export interface MobileBridgeSessionInfo {
  sessionId: string;
  deviceId: string;
  deviceKind: MobileDeviceKind;
  backend: MobileBackendKind;
  hostOs: MobileHostOs;
  lock: MobileControlLockState;
}

export interface StartMobileSessionInput {
  deviceId: string;
  deviceKind: MobileDeviceKind;
  hostOs: MobileHostOs;
  onFrame?: (frame: MobileSequencedFrame) => void;
}

export interface ForwardMobileInputRequest {
  holder: MobileControlHolder;
  holderId: string;
  command: MobileInputCommand;
}

interface ActiveSession {
  sessionId: string;
  deviceId: string;
  deviceKind: MobileDeviceKind;
  backend: MobileBackendKind;
  hostOs: MobileHostOs;
  adapter: MobileDeviceAdapter;
  stream: MobileStreamHandle;
  seq: number;
  lock: MobileControlLockState;
  listeners: Set<(frame: MobileSequencedFrame) => void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

export function createMobileBridge(deps: {
  adapters: Partial<Record<MobileBackendKind, MobileDeviceAdapter>>;
  now?: () => number;
  idleTimeoutMs?: number;
}) {
  const now = deps.now ?? (() => Date.now());
  const idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const sessions = new Map<string, ActiveSession>();

  const clearIdleTimer = (session: ActiveSession) => {
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  };

  const resetIdleTimer = (session: ActiveSession) => {
    clearIdleTimer(session);
    if (idleTimeoutMs <= 0) return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      void stopSession(session.sessionId);
    }, idleTimeoutMs);
    session.idleTimer.unref?.();
  };

  const toInfo = (session: ActiveSession): MobileBridgeSessionInfo => ({
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    deviceKind: session.deviceKind,
    backend: session.backend,
    hostOs: session.hostOs,
    lock: { ...session.lock },
  });

  async function startSession(input: StartMobileSessionInput): Promise<MobileBridgeSessionInfo> {
    for (const existing of sessions.values()) {
      if (existing.deviceId === input.deviceId) {
        throw new MobileDeviceBusyError(input.deviceId, existing.sessionId);
      }
    }
    const backend = mobileBackendForDeviceKind(input.deviceKind);
    const adapter = deps.adapters[backend];
    if (!adapter) {
      throw new Error(`mobile backend ${backend} is not configured`);
    }
    const sessionId = randomUUID();
    const listeners = new Set<(frame: MobileSequencedFrame) => void>();
    if (input.onFrame) listeners.add(input.onFrame);

    let active: ActiveSession | null = null;
    const stream = await adapter.openStream(input.deviceId, (rawFrame) => {
      if (!active) return;
      active.seq += 1;
      const sequenced: MobileSequencedFrame = {
        ...rawFrame,
        sessionId,
        seq: active.seq,
        timestampMs: now(),
      };
      for (const listener of active.listeners) {
        listener(sequenced);
      }
    });

    active = {
      sessionId,
      deviceId: input.deviceId,
      deviceKind: input.deviceKind,
      backend,
      hostOs: input.hostOs,
      adapter,
      stream,
      seq: 0,
      lock: emptyMobileControlLock(),
      listeners,
      idleTimer: null,
    };
    sessions.set(sessionId, active);
    resetIdleTimer(active);
    return toInfo(active);
  }

  function acquireControl(
    sessionId: string,
    holder: MobileControlHolder,
    holderId: string,
    options?: { forceTakeover?: boolean },
  ): MobileControlAcquireResult {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`mobile session ${sessionId} not found`);
    const result = acquireMobileControlLock(session.lock, holder, holderId, now(), options);
    if (result.ok) session.lock = result.state;
    resetIdleTimer(session);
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
    resetIdleTimer(session);
    return { ...session.lock };
  }

  async function forwardInput(
    sessionId: string,
    request: ForwardMobileInputRequest,
  ): Promise<MobileInputResult> {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`mobile session ${sessionId} not found`);
    const parsed = mobileInputCommandSchema.parse(request.command);
    if (session.lock.holder !== request.holder || session.lock.holderId !== request.holderId) {
      throw new MobileControlConflictError(
        `mobile control lock held by ${session.lock.holder ?? 'none'}`,
        session.lock.holder,
        session.lock.holderId,
      );
    }
    resetIdleTimer(session);
    return await session.adapter.sendInput(session.deviceId, parsed);
  }

  async function stopSession(sessionId: string): Promise<void> {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    clearIdleTimer(session);
    session.listeners.clear();
    session.lock = {
      holder: null,
      holderId: null,
      fence: session.lock.fence,
      acquiredAt: null,
    };
    await session.stream.stop();
  }

  async function handleDisconnect(sessionId: string): Promise<void> {
    await stopSession(sessionId);
  }

  function getSession(sessionId: string): MobileBridgeSessionInfo | undefined {
    const session = sessions.get(sessionId);
    return session ? toInfo(session) : undefined;
  }

  async function close(): Promise<void> {
    await Promise.all([...sessions.keys()].map((sessionId) => stopSession(sessionId)));
  }

  return {
    startSession,
    acquireControl,
    releaseControl,
    forwardInput,
    stopSession,
    handleDisconnect,
    getSession,
    close,
  };
}

export type MobileBridge = ReturnType<typeof createMobileBridge>;
