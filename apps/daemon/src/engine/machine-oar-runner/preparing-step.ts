import { isOarSessionCloseRejection } from '@cairn/oar-runtime/record-pump';
import type { MachineOarSessionStatusBody, OarPreparingStep } from '@cairn/shared';
import { messageOf } from './types.js';

export const DEFAULT_PREPARING_HEARTBEAT_MS = 20_000;

export interface PreparingStepTracker {
  readonly report: (step: OarPreparingStep) => void;
  readonly flush: () => Promise<void>;
  readonly currentStep: () => OarPreparingStep | undefined;
  readonly signal: AbortSignal;
  readonly closeRejection: () => unknown;
  readonly formatPrepareReason: (detail: string) => string;
  readonly annotateError: (error: unknown) => unknown;
  readonly annotateResult: <T extends { status: string; error?: string }>(result: T) => T;
}

export function createPreparingStepTracker(options: {
  readonly sessionId: string;
  readonly runEpoch: number;
  readonly reportStatus: (body: MachineOarSessionStatusBody) => Promise<unknown>;
  readonly hasFirstRecord: () => boolean;
  readonly log: (line: string) => void;
  readonly onSessionClosed?: (error: unknown) => void;
  readonly heartbeatIntervalMs?: number;
}): PreparingStepTracker {
  let step: OarPreparingStep | undefined;
  let since: number | undefined;
  let chain: Promise<void> = Promise.resolve();
  let closed = false;
  let closedRejection: unknown;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  const abortController = new AbortController();
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_PREPARING_HEARTBEAT_MS;

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const enqueueStatus = (
    targetStep: OarPreparingStep,
    targetSince: number,
    isHeartbeat: boolean,
  ): void => {
    chain = chain
      .then(async () => {
        if (abortController.signal.aborted) return;
        if (isHeartbeat && (closed || options.hasFirstRecord())) return;
        await options.reportStatus({
          sessionId: options.sessionId,
          runEpoch: options.runEpoch,
          status: 'opening',
          preparing: { step: targetStep, since: targetSince },
        });
      })
      .catch((error: unknown) => {
        options.log(
          `OAR worker ${options.sessionId} preparing step ${targetStep} report failed: ${messageOf(error)}`,
        );
        if (isOarSessionCloseRejection(error)) {
          closed = true;
          stopHeartbeat();
          if (closedRejection === undefined) {
            closedRejection = error;
            abortController.abort(error);
            options.onSessionClosed?.(error);
          }
        }
      });
  };

  const startHeartbeat = (): void => {
    stopHeartbeat();
    if (closed || abortController.signal.aborted || heartbeatIntervalMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      if (
        closed ||
        abortController.signal.aborted ||
        step === undefined ||
        since === undefined ||
        options.hasFirstRecord()
      ) {
        stopHeartbeat();
        return;
      }
      enqueueStatus(step, since, true);
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  };

  const report = (next: OarPreparingStep): void => {
    if (closed || step === next) return;
    step = next;
    since = Date.now();
    enqueueStatus(next, since, false);
    startHeartbeat();
  };

  const flush = async (): Promise<void> => {
    closed = true;
    stopHeartbeat();
    await chain;
  };

  const formatPrepareReason = (detail: string): string =>
    step !== undefined
      ? `workspace prepare failed: [${step}] ${detail}`
      : `workspace prepare failed: ${detail}`;

  const annotateError = (error: unknown): unknown => {
    if (options.hasFirstRecord() || isOarSessionCloseRejection(error) || step === undefined) {
      return error;
    }
    const base = messageOf(error);
    return base.includes(step) ? error : new Error(`[${step}] ${base}`, { cause: error });
  };

  const annotateResult = <T extends { status: string; error?: string }>(result: T): T => {
    if (options.hasFirstRecord() || result.status !== 'failed' || step === undefined) {
      return result;
    }
    const base = result.error?.trim() || 'OAR worker session failed';
    const error = base.includes(step) ? base : `[${step}] ${base}`;
    return { ...result, error };
  };

  return {
    report,
    flush,
    currentStep: () => step,
    signal: abortController.signal,
    closeRejection: () => closedRejection,
    formatPrepareReason,
    annotateError,
    annotateResult,
  };
}
