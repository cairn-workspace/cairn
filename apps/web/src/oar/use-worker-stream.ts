import { useCallback, useEffect, useState } from 'react';
import { randomId } from '../lib/random-id.js';
import {
  createOarWorkerStreamController,
  OAR_WORKER_CONTROL_OPERATIONS,
  type OarWorkerControlCapabilities,
  type OarWorkerControlOperation,
  type OarWorkerStreamController,
  type OarWorkerStreamControllerOptions,
  type OarWorkerStreamState,
} from './stream-controller.js';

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
  sendInput: (text: string, options?: { clientMessageId?: string }) => Promise<void>;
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
  const [controller, setController] = useState<OarWorkerStreamController | null>(null);
  const [state, setState] = useState<OarWorkerStreamState>(() => loadingState(sessionId));

  useEffect(() => {
    const next = factory({
      sessionId,
      ...(capabilities === undefined ? {} : { capabilities }),
    });
    setController(next);
    setState(next.getState());
    const unsubscribe = next.subscribe(setState);
    return () => {
      unsubscribe();
      next.dispose();
    };
  }, [capabilities, factory, sessionId]);

  const sendInput = useCallback(
    async (text: string, options?: { clientMessageId?: string }): Promise<void> => {
      if (controller === null) throw new Error('OAR worker stream is not connected');
      await controller.sendInput(text, {
        clientMessageId: options?.clientMessageId ?? newClientMessageId(),
      });
    },
    [controller, newClientMessageId],
  );

  const loadOlder = useCallback(async (): Promise<void> => {
    if (controller === null) return;
    await controller.loadOlder?.();
  }, [controller]);

  const visible = state.sessionId === sessionId ? state : loadingState(sessionId);
  return { state: visible, sendInput, loadOlder };
}
