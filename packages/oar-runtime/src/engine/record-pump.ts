import { setTimeout as delay } from 'node:timers/promises';
import type { StreamAppendRequest, StreamAppendResponse, StreamRecordInput } from '@cairn/shared';
import { CLIENT_ERROR_CODES } from '@cairn/shared';
import type { OarStreamRecordPart } from './stream-mapper.js';

export type OarAppendRecords = (input: StreamAppendRequest) => Promise<StreamAppendResponse>;
export type OarPumpSleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const TRANSIENT_HTTP_STATUSES = new Set([408, 425, 429]);

export function httpStatusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

export function isTerminalOarAppendError(error: unknown): boolean {
  const status = httpStatusOf(error);
  if (status === undefined) return false;
  if (status === 409) return true;
  return status >= 400 && status < 500 && !TRANSIENT_HTTP_STATUSES.has(status);
}

const OAR_SESSION_CLOSE_CODES = new Set([
  CLIENT_ERROR_CODES.sessionClosed,
  CLIENT_ERROR_CODES.sessionNotFound,
  CLIENT_ERROR_CODES.staleRunEpoch,
  'future_run_epoch',
]);

export function responseErrorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === 'string' && direct !== '') return direct;
  const body = (error as { body?: unknown }).body;
  if (typeof body === 'object' && body !== null) {
    const code = (body as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code;
  }
  if (typeof body !== 'string' || body.trim() === '') return undefined;
  try {
    const parsed = JSON.parse(body) as { code?: unknown };
    return typeof parsed.code === 'string' && parsed.code !== '' ? parsed.code : undefined;
  } catch {
    return undefined;
  }
}

export function isOarSessionCloseRejection(error: unknown): boolean {
  const status = httpStatusOf(error);
  if (status === 404) return true;
  if (status !== 409) return false;
  const code = responseErrorCodeOf(error);
  return code !== undefined && OAR_SESSION_CLOSE_CODES.has(code);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export interface OarStreamRecordPumpOptions {
  readonly sessionId: string;
  readonly runEpoch: number;
  readonly append: OarAppendRecords;
  readonly initialOarSeq?: number;
  /** Replaces the pump's own counter when another component (the lifecycle) owns oarSeqs. */
  readonly allocateOarSeq?: () => number;
  /** Unacked records to replay first, already stamped with their original oarSeq. */
  readonly initialPending?: readonly StreamRecordInput[];
  readonly batchSize?: number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  readonly sleep?: OarPumpSleep;
  readonly onTerminalFailure?: (error: Error) => void;
}

/**
 * Assigns the epoch-local oarSeq exactly once, keeps every unacknowledged
 * record at the head of one ordered queue, and never reorders around a retry.
 */
export class OarStreamRecordPump {
  private readonly batchSize: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly sleep: OarPumpSleep;
  private nextOarSeq: number;
  private pending: StreamRecordInput[] = [];
  private scheduled = false;
  private sending: Promise<void> | undefined;
  private terminalError: Error | undefined;
  private readonly idleWaiters = new Set<() => void>();
  private readonly terminalAbortController = new AbortController();

  constructor(private readonly options: OarStreamRecordPumpOptions) {
    const pending = options.initialPending ? [...options.initialPending] : [];
    const maxPendingSeq = pending.reduce((max, r) => Math.max(max, r.oarSeq), -1);
    this.nextOarSeq = Math.max(options.initialOarSeq ?? 0, maxPendingSeq + 1);
    this.pending = pending;
    this.batchSize = options.batchSize ?? 100;
    this.retryBaseMs = options.retryBaseMs ?? 100;
    this.retryMaxMs = options.retryMaxMs ?? 2_000;
    this.sleep =
      options.sleep ??
      ((ms, signal) => delay(ms, undefined, { ref: false, signal }).catch(() => {}));
    if (this.pending.length > 0) this.scheduleKick();
  }

  get failure(): Error | undefined {
    return this.terminalError;
  }

  get unackedRecords(): readonly StreamRecordInput[] {
    return [...this.pending];
  }

  enqueue(parts: readonly OarStreamRecordPart[]): void {
    if (parts.length === 0 || this.terminalError !== undefined) return;
    const allocate = this.options.allocateOarSeq ?? (() => this.nextOarSeq++);
    const records = parts.map((part) => ({ ...part, oarSeq: allocate() }));
    this.pending.push(...records);
    this.scheduleKick();
  }

  /** Queue records whose oarSeq was already allocated (and spooled) by the lifecycle. */
  enqueueStamped(records: readonly StreamRecordInput[]): void {
    if (records.length === 0 || this.terminalError !== undefined) return;
    this.pending.push(...records);
    this.scheduleKick();
  }

  fail(error: unknown): void {
    this.markTerminal(error);
  }

  async waitForIdle(): Promise<void> {
    for (;;) {
      if (this.terminalError) throw this.terminalError;
      if (this.pending.length === 0 && !this.sending && !this.scheduled) return;
      await new Promise<void>((resolve) => {
        this.idleWaiters.add(resolve);
      });
    }
  }

  private scheduleKick(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.kick();
      this.notifyIdleWaiters();
    });
  }

  private kick(): void {
    if (this.sending || this.terminalError || this.pending.length === 0) return;
    this.sending = this.pump().finally(() => {
      this.sending = undefined;
      this.kick();
      this.notifyIdleWaiters();
    });
  }

  private async pump(): Promise<void> {
    let backoff = this.retryBaseMs;
    while (this.pending.length > 0 && !this.terminalError) {
      const batch = this.pending.slice(0, this.batchSize);
      try {
        await this.options.append({
          sessionId: this.options.sessionId,
          runEpoch: this.options.runEpoch,
          records: batch,
        });
        this.pending.splice(0, batch.length);
        backoff = this.retryBaseMs;
        this.notifyIdleWaiters();
      } catch (error) {
        if (isTerminalOarAppendError(error)) {
          this.markTerminal(error);
          return;
        }
        if (this.terminalError) return;
        await this.sleepUntilRetry(backoff);
        backoff = Math.min(Math.max(backoff * 2, 1), this.retryMaxMs);
      }
    }
  }

  private async sleepUntilRetry(ms: number): Promise<void> {
    const signal = this.terminalAbortController.signal;
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        signal.removeEventListener('abort', finish);
        resolve();
      };
      signal.addEventListener('abort', finish, { once: true });
      Promise.resolve()
        .then(() => this.sleep(ms, signal))
        .then(finish, finish);
    });
  }

  private markTerminal(error: unknown): void {
    if (this.terminalError) return;
    this.terminalError = asError(error);
    this.terminalAbortController.abort(this.terminalError);
    try {
      this.options.onTerminalFailure?.(this.terminalError);
    } catch (handlerError) {
      console.warn(
        `[oar-runtime] record-pump: onTerminalFailure handler threw: ${handlerError instanceof Error ? handlerError.message : String(handlerError)}`,
      );
    }
    this.notifyIdleWaiters();
  }

  private notifyIdleWaiters(): void {
    const waiters = [...this.idleWaiters];
    this.idleWaiters.clear();
    for (const resolve of waiters) resolve();
  }
}
