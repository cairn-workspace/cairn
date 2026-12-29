import { type CompactionSummary, redactSecrets } from '@cairn/shared';

export const SHADOW_COMPACTION_CONTEXT_RATIO = 0.68;
export const DEFAULT_SHADOW_COMPACTION_TIMEOUT_MS = 300_000;

const MAX_INCREMENTAL_TURN_CHARS = 1_200;
const MAX_INCREMENTAL_BLOCK_CHARS = 8_000;

export interface ShadowIncrementalTurn {
  readonly prompt: string;
  readonly assistantText: string;
  readonly completedAt: number;
}

export interface WrittenSummary {
  readonly boundaryAt: number;
  readonly summary: CompactionSummary;
}

export interface PreparedShadowSession<TLive> {
  readonly live: TLive;
  readonly pendingSystemPreamble: string | null;
  readonly credentialFingerprint: string;
  readonly accountId?: string;
  readonly accountEnv?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly flush: 'done' | 'failed';
  readonly written?: WrittenSummary;
  readonly route: 'handoff';
  readonly memoryPrefixKey?: string;
  readonly onDiscard?: () => void;
}

export interface ShadowCompactionSlot<TLive> {
  state: 'preparing' | 'ready';
  readonly trigger: 'context_threshold' | 'idle_pre_ttl';
  readonly startedAt: number;
  readonly incrementalTurns: ShadowIncrementalTurn[];
  readonly abortController: AbortController;
  promise: Promise<void>;
  prepared: PreparedShadowSession<TLive> | null;
}

export interface ShadowCompactionInspection {
  readonly state: 'idle' | 'preparing' | 'ready';
  readonly incrementalTurns: number;
  readonly processingQueue: boolean;
}

export function shadowCompactionThreshold(contextWindow: number, backgroundAt: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    return backgroundAt;
  }
  const shadowTarget = Math.floor(contextWindow * SHADOW_COMPACTION_CONTEXT_RATIO);
  return Math.min(backgroundAt, shadowTarget);
}

function capRedactedText(raw: string): string {
  const redacted = String(redactSecrets(raw).value ?? '').trim();
  if (redacted.length <= MAX_INCREMENTAL_TURN_CHARS) return redacted;
  return `${redacted.slice(0, MAX_INCREMENTAL_TURN_CHARS)}…`;
}

export function formatShadowIncrementalTurns(
  turns: readonly ShadowIncrementalTurn[],
): string | null {
  if (turns.length === 0) return null;
  const lines: string[] = [];
  let totalChars = 0;
  for (const turn of turns) {
    const userText = capRedactedText(turn.prompt);
    const assistantText = capRedactedText(turn.assistantText);
    const entryLines: string[] = [];
    if (userText !== '') entryLines.push(`User: ${userText}`);
    if (assistantText !== '') entryLines.push(`Assistant: ${assistantText}`);
    const entry = entryLines.join('\n');
    if (entry === '') continue;
    if (totalChars + entry.length > MAX_INCREMENTAL_BLOCK_CHARS) break;
    lines.push(entry);
    totalChars += entry.length;
  }
  if (lines.length === 0) return null;
  return ['[Incremental turns during shadow compaction]', ...lines, '[End incremental turns]'].join(
    '\n',
  );
}

export function abortShadowCompactionSlot<TLive>(
  slot: ShadowCompactionSlot<TLive> | null,
  disposeLive: (live: TLive) => Promise<void>,
): void {
  if (slot === null) return;
  slot.abortController.abort();
  const prepared = slot.prepared;
  slot.prepared = null;
  if (prepared !== null) {
    prepared.onDiscard?.();
    void disposeLive(prepared.live).catch(() => {});
  }
}

export function runWithShadowTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('shadow compaction aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      cb();
    };
    const onAbort = () => {
      finish(() => reject(new Error('shadow compaction aborted')));
    };
    const timer = setTimeout(
      () => {
        finish(() => reject(new Error(`shadow compaction timed out after ${timeoutMs}ms`)));
      },
      Math.max(1, timeoutMs),
    );
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}
