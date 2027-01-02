import { type CompactionSummary, redactSecrets } from '@cairn/shared';

export const DEFAULT_SHADOW_COMPACTION_TIMEOUT_MS = 300_000;

const MAX_INCREMENTAL_TURN_CHARS = 1_200;
const MAX_INCREMENTAL_TOOL_HINT_CHARS = 160;
export const MAX_INCREMENTAL_BLOCK_CHARS = 8_000;
export const INCREMENTAL_TURNS_HEADER = '[Incremental turns during shadow compaction]';
export const INCREMENTAL_TURNS_FOOTER = '[End incremental turns]';

const TOOL_HINT_KEYS = [
  'title',
  'path',
  'Path',
  'command',
  'CommandLine',
  'query',
  'taskId',
  'toolSummary',
] as const;

export interface ShadowIncrementalTurn {
  readonly prompt: string;
  readonly assistantText: string;
  readonly toolActions?: readonly string[];
  readonly completedAt: number;
}

export interface WrittenSummary {
  readonly boundaryAt: number;
  readonly summary: CompactionSummary;
}

export interface PreparedShadowSession<TLive> {
  readonly live: TLive;
  readonly credentialFingerprint: string;
  readonly accountId?: string;
  readonly accountMachineId?: string;
  readonly accountEnv?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly flush: 'done' | 'failed';
  readonly written?: WrittenSummary;
  readonly route: 'handoff';
  readonly memoryPrefixKey?: string;
  readonly appendSystemPrompt?: string | null;
  readonly topModelsSnapshot?: { readonly section: string; readonly refs: readonly string[] };
  readonly onDiscard?: () => void;
}

export interface ShadowCompactionSlot<TLive> {
  state: 'preparing' | 'ready';
  readonly trigger: 'context_threshold';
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

function textOfStreamPayload(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return '';
  const entry = payload as Record<string, unknown>;
  for (const key of ['text', 'input', 'content']) {
    const value = entry[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

function capRedacted(raw: string, maxChars: number): string {
  const redacted = String(redactSecrets(raw).value ?? '').trim();
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function summarizeIncrementalToolAction(rawName: string, rawInput: unknown): string {
  const cleanName = rawName.trim().replace(/^mcp__[^_]+__/, '');
  if (cleanName === '' || cleanName === 'ToolSearch' || cleanName === 'DeferExecuteTool') {
    return '';
  }
  let parsedInput: unknown = rawInput;
  if (typeof rawInput === 'string' && rawInput.trim().startsWith('{')) {
    try {
      parsedInput = JSON.parse(rawInput) as unknown;
    } catch {
      parsedInput = null;
    }
  }
  if (typeof parsedInput === 'object' && parsedInput !== null && !Array.isArray(parsedInput)) {
    const obj = parsedInput as Record<string, unknown>;
    for (const key of TOOL_HINT_KEYS) {
      const candidate = obj[key];
      if (typeof candidate === 'string' && candidate.trim() !== '') {
        const hint = capRedacted(candidate, MAX_INCREMENTAL_TOOL_HINT_CHARS);
        if (hint !== '') return `${cleanName}(${hint})`;
      }
    }
  }
  return cleanName;
}

function extractToolRecordAction(payload: unknown, seenCallIds: Set<string>): string {
  if (typeof payload !== 'object' || payload === null) return '';
  const entry = payload as Record<string, unknown>;
  if (entry.stage === 'ended' || entry.stage === 'result') return '';
  for (const idKey of ['callId', 'call_id', 'toolCallId', 'id']) {
    const callId = entry[idKey];
    if (typeof callId === 'string' && callId.trim() !== '') {
      const normalized = callId.trim();
      if (seenCallIds.has(normalized)) return '';
      seenCallIds.add(normalized);
      break;
    }
  }
  for (const nameKey of ['tool', 'name', 'toolName']) {
    const nameVal = entry[nameKey];
    if (typeof nameVal === 'string' && nameVal.trim() !== '') {
      return summarizeIncrementalToolAction(nameVal, entry.input ?? entry.arguments);
    }
  }
  return '';
}

/**
 * Incremental user/tool/assistant turns that completed after a shadow summary boundary
 * so summary preparation never drops work done while it ran.
 */
export function collectIncrementalTurnsSince(
  records: readonly {
    readonly kind: string;
    readonly at?: number | undefined;
    readonly payload?: unknown;
  }[],
  boundaryAtMs: number,
  maxTurns = 40,
): ShadowIncrementalTurn[] {
  const turns: ShadowIncrementalTurn[] = [];
  const seenCallIds = new Set<string>();
  for (const record of records) {
    const at = typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : 0;
    if (at <= boundaryAtMs) continue;
    if (record.kind === 'user') {
      const prompt = textOfStreamPayload(record.payload);
      if (prompt !== '') {
        seenCallIds.clear();
        turns.push({ prompt, assistantText: '', completedAt: at });
      }
    } else if (record.kind === 'tool') {
      const action = extractToolRecordAction(record.payload, seenCallIds);
      if (action === '') continue;
      const last = turns.at(-1);
      if (last !== undefined && last.assistantText === '') {
        const prevActions = last.toolActions ?? [];
        if (!prevActions.includes(action)) {
          turns[turns.length - 1] = {
            ...last,
            toolActions: [...prevActions, action],
            completedAt: at,
          };
        }
      } else {
        turns.push({ prompt: '', assistantText: '', toolActions: [action], completedAt: at });
      }
    } else if (record.kind === 'assistant') {
      const text = textOfStreamPayload(record.payload);
      if (text === '') continue;
      const last = turns.at(-1);
      if (last !== undefined && last.assistantText === '') {
        turns[turns.length - 1] = { ...last, assistantText: text, completedAt: at };
      } else {
        turns.push({ prompt: '', assistantText: text, completedAt: at });
      }
    }
  }
  return turns.length <= maxTurns ? turns : turns.slice(turns.length - maxTurns);
}

export function formatShadowIncrementalTurns(
  turns: readonly ShadowIncrementalTurn[],
  maxBlockChars = MAX_INCREMENTAL_BLOCK_CHARS,
): string | null {
  if (turns.length === 0) return null;
  const envelopeOverhead = INCREMENTAL_TURNS_HEADER.length + INCREMENTAL_TURNS_FOOTER.length + 2;
  if (maxBlockChars <= envelopeOverhead + 2) return null;
  const bodyBudget = maxBlockChars - envelopeOverhead;

  const keptNewestFirst: string[] = [];
  let usedChars = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (turn === undefined) continue;
    const userText = capRedacted(turn.prompt, MAX_INCREMENTAL_TURN_CHARS);
    const toolsText =
      turn.toolActions && turn.toolActions.length > 0
        ? capRedacted(turn.toolActions.join(', '), MAX_INCREMENTAL_TURN_CHARS)
        : '';
    const assistantText = capRedacted(turn.assistantText, MAX_INCREMENTAL_TURN_CHARS);
    const entryLines: string[] = [];
    if (userText !== '') entryLines.push(`User: ${userText}`);
    if (toolsText !== '') entryLines.push(`Tools: ${toolsText}`);
    if (assistantText !== '') entryLines.push(`Assistant: ${assistantText}`);
    const entry = entryLines.join('\n');
    if (entry === '') continue;

    if (keptNewestFirst.length === 0 && entry.length > bodyBudget) {
      keptNewestFirst.push(`${entry.slice(0, Math.max(0, bodyBudget - 1))}…`);
      break;
    }
    const separator = keptNewestFirst.length > 0 ? 1 : 0;
    if (usedChars + separator + entry.length > bodyBudget) {
      break;
    }
    keptNewestFirst.push(entry);
    usedChars += separator + entry.length;
  }
  if (keptNewestFirst.length === 0) return null;
  return [INCREMENTAL_TURNS_HEADER, ...keptNewestFirst.reverse(), INCREMENTAL_TURNS_FOOTER].join(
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
