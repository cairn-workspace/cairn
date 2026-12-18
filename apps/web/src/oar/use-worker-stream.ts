import { useCallback, useEffect, useState } from 'react';
import { randomId } from '../lib/random-id.js';
import { peekWorkerSessionMemory } from './session-memory-store.js';
import { sharedStreamCache } from './stream-cache.js';
import {
  controlRejectionOfRecords,
  createOarWorkerStreamController,
  OAR_WORKER_CONTROL_OPERATIONS,
  type OarWorkerControlCapabilities,
  type OarWorkerControlOperation,
  type OarWorkerStreamController,
  type OarWorkerStreamControllerOptions,
  type OarWorkerStreamState,
} from './stream-controller.js';
import { displayItemOfStreamRecord } from './stream-model.js';

export interface OarWorkerStreamDependencies {
  createController?: (options: OarWorkerStreamControllerOptions) => OarWorkerStreamController;
  createClientMessageId?: () => string;
}

function loadingState(sessionId: string): OarWorkerStreamState {
  return {
    sessionId,
    status: 'loading',
    afterSeq: 0,
    hasOlder: false,
    loadingOlder: false,
    olderLoaded: false,
    loadOlderError: null,
    records: [],
    items: [],
    error: null,
    capabilities: {},
    controlRejection: null,
  };
}

function initialStateForSession(
  sessionId: string,
  capabilities: OarWorkerControlCapabilities | undefined,
  useSharedStores: boolean,
): OarWorkerStreamState {
  if (!useSharedStores) {
    return {
      ...loadingState(sessionId),
      capabilities: capabilities ?? {},
    };
  }
  const memory = peekWorkerSessionMemory(sessionId);
  if (memory !== null && memory.records.length > 0) {
    return {
      sessionId,
      status: 'loading',
      afterSeq: memory.afterSeq,
      hasOlder: memory.hasOlder,
      loadingOlder: false,
      olderLoaded: memory.olderLoaded,
      loadOlderError: null,
      records: memory.records,
      items: memory.items,
      error: null,
      capabilities: capabilities ?? {},
      controlRejection: controlRejectionOfRecords(memory.records),
      summary: memory.summary,
    };
  }
  const cached = sharedStreamCache().peek?.(sessionId) ?? null;
  if (cached !== null) {
    const records = cached.records.filter((record) => record.sessionId === sessionId);
    if (records.length > 0) {
      const latestCachedSeq = records.reduce(
        (latest, record) => Math.max(latest, record.globalSeq),
        cached.checkpoint?.globalSeq ?? 0,
      );
      return {
        ...loadingState(sessionId),
        afterSeq: latestCachedSeq,
        records,
        items: records.map(displayItemOfStreamRecord),
        capabilities: capabilities ?? {},
        controlRejection: controlRejectionOfRecords(records),
      };
    }
  }
  return {
    ...loadingState(sessionId),
    capabilities: capabilities ?? {},
  };
}

/** Only an explicit `unsupported` flag removes a control; unprobed stays available. */
export function unsupportedOperationsOf(
  capabilities: OarWorkerControlCapabilities | undefined,
): OarWorkerControlOperation[] {
  return OAR_WORKER_CONTROL_OPERATIONS.filter(
    (operation) => capabilities?.[operation] === 'unsupported',
  );
}

export interface OarWorkerStreamControllerHandle {
  state: OarWorkerStreamState;
  sendInput: (text: string) => Promise<void>;
  loadOlder: () => Promise<void>;
}

export function useOarWorkerStreamController({
  sessionId,
  capabilities,
  createController,
  createClientMessageId,
}: {
  sessionId: string;
  capabilities?: OarWorkerControlCapabilities | undefined;
} & OarWorkerStreamDependencies): OarWorkerStreamControllerHandle {
  const factory = createController ?? createOarWorkerStreamController;
  const newClientMessageId = createClientMessageId ?? randomId;
  const useSharedStores = createController === undefined;
  const [controller, setController] = useState<OarWorkerStreamController | null>(null);
  const [state, setState] = useState<OarWorkerStreamState>(() =>
    initialStateForSession(sessionId, capabilities, useSharedStores),
  );

  useEffect(() => {
    const next = factory({
      sessionId,
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(createController === undefined ? { backgroundBackfillOlder: true } : {}),
    });
    setController(next);
    setState(next.getState());
    const unsubscribe = next.subscribe(setState);
    return () => {
      unsubscribe();
      next.dispose();
    };
  }, [capabilities, createController, factory, sessionId]);

  const sendInput = useCallback(
    async (text: string): Promise<void> => {
      if (controller === null) throw new Error('OAR worker stream is not connected');
      await controller.sendInput(text, { clientMessageId: newClientMessageId() });
    },
    [controller, newClientMessageId],
  );

  const loadOlder = useCallback(async (): Promise<void> => {
    if (controller === null) return;
    await controller.loadOlder?.();
  }, [controller]);

  const visible =
    state.sessionId === sessionId
      ? state
      : initialStateForSession(sessionId, capabilities, useSharedStores);
  return { state: visible, sendInput, loadOlder };
}
