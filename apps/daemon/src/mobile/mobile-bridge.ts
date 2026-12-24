import { randomUUID } from 'node:crypto';
import {
  type MobileBackendKind,
  type MobileControlHolder,
  type MobileControlLockState,
  type MobileDeviceKind,
  type MobileHostOs,
  type MobileInputCommand,
  mobileBackendForDeviceKind,
  mobileInputCommandSchema,
} from '@cairn/shared';
import type {
  MobileDeviceAdapter,
  MobileInputResult,
  MobileRawFrame,
  MobileStreamHandle,
} from './mobile-adapters.js';

export {
  createIphoneUseAdapter,
  createMobileMcpSimctlAdapter,
  createScrcpyAdbAdapter,
  type MobileDeviceAdapter,
  type MobileInputResult,
  type MobileRawFrame,
  type MobileStreamHandle,
} from './mobile-adapters.js';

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
}

export function createMobileBridge(deps: {
  adapters: Partial<Record<MobileBackendKind, MobileDeviceAdapter>>;
  now?: () => number;
}) {
  const now = deps.now ?? (() => Date.now());
  const sessions = new Map<string, ActiveSession>();

  const toInfo = (session: ActiveSession): MobileBridgeSessionInfo => ({
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    deviceKind: session.deviceKind,
    backend: session.backend,
    hostOs: session.hostOs,
    lock: { ...session.lock },
  });

  async function startSession(input: StartMobileSessionInput): Promise<MobileBridgeSessionInfo> {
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
      lock: { holder: null, holderId: null, fence: 0, acquiredAt: null },
      listeners,
    };
    sessions.set(sessionId, active);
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

    const current = session.lock;
    if (current.holder === holder && current.holderId === holderId) {
      return { ok: true, state: { ...current } };
    }
    const canPreempt =
      current.holder === null ||
      (holder === 'human' && current.holder === 'agent' && options?.forceTakeover === true);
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
    return await session.adapter.sendInput(session.deviceId, parsed);
  }

  async function stopSession(sessionId: string): Promise<void> {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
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
