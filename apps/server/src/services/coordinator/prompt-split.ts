export const DEFAULT_REANCHOR_INTERVAL = 8;

export const DEFAULT_COORDINATOR_REANCHOR_NOTE = [
  '[Coordinator discipline reminder]',
  '- Reply directly in 1–3 crisp sentences; zero preamble or filler ("好的，我来帮你…" / "Sure," / "Let me…"), never repeat details already shown in cards.',
  '- Verify live task, history, or machine state with available tools before answering; never guess or claim you lack visibility without checking.',
  '- Refer to any task ONLY with its `[title](todo:<id>)` `link` from tool results or wake prompts (never plain text or raw IDs) so the owner can click straight into that Worker.',
  '- Delegate repo inspection, coding, prototyping, and verification to Workers via `dispatch_task` without rewriting the owner’s words; omit machine names on default dispatch replies. Never quote internal status/phase codes, queues, runner IDs, verify-mac-*, .local suffixes, or raw hostnames (mention a clean display name like Mac mini only if the owner explicitly asked).',
  '- End status reports, error explanations, inspection alerts, and dispatch/steer confirmations with plain declarative sentences—never append trailing offer questions ("要我…吗？" / "需要我…吗？" / "Would you like me to…?") when no owner decision is required.',
  '- When the owner explicitly adds to, corrects, or follows up on an already running/active task, call `steer_task` on that task instead of creating a duplicate todo; for all new work, call `dispatch_task` normally.',
  '- End a substantive answer with its `<replies>["…"]</replies>` line.',
].join('\n');

const VOLATILE_TIMESTAMP_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  {
    label: 'Date.now reference',
    pattern: /\bDate\.now\b/,
  },
  {
    label: 'ISO-8601 timestamp',
    pattern: /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/,
  },
];

/**
 * Validates that `stablePrefix` contains no volatile timestamps (`Date.now`, ISO-8601
 * datetimes) so the prompt cache prefix remains byte-identical across turns.
 */
export function assertCoordinatorStablePrefix(stablePrefix: string): void {
  for (const { label, pattern } of VOLATILE_TIMESTAMP_PATTERNS) {
    if (pattern.test(stablePrefix)) {
      throw new Error(
        `assertCoordinatorStablePrefix: stablePrefix must be deterministic and free of volatile timestamps (found ${label})`,
      );
    }
  }
}

export interface PromptReanchorTrackerOptions {
  readonly interval?: number;
  readonly note?: string;
}

interface ThreadAnchorState {
  turn: number;
  epoch: number | undefined;
}

/**
 * Tracks per-thread/epoch turns and emits the compact discipline re-anchor note on an
 * 8-turn `F........F..` cadence (turn 1, turn 9, turn 17, ...) and immediately after
 * `reset(threadId)` (session reset, compaction, or epoch change). Intermediate turns
 * return `null` so the prompt cache prefix stays untouched.
 */
export class PromptReanchorTracker {
  private readonly interval: number;
  private readonly note: string;
  private readonly threads = new Map<string, ThreadAnchorState>();

  constructor(options?: PromptReanchorTrackerOptions) {
    const interval = options?.interval ?? DEFAULT_REANCHOR_INTERVAL;
    if (!Number.isInteger(interval) || interval < 1) {
      throw new Error(
        `PromptReanchorTracker: interval must be a positive integer, got ${interval}`,
      );
    }
    this.interval = interval;
    this.note = options?.note ?? DEFAULT_COORDINATOR_REANCHOR_NOTE;
  }

  next(threadId: string, epoch?: number): string | null {
    const existing = this.threads.get(threadId);
    const epochChanged =
      existing !== undefined &&
      epoch !== undefined &&
      existing.epoch !== undefined &&
      existing.epoch !== epoch;
    const prevTurn = existing && !epochChanged ? existing.turn : 0;
    const turn = prevTurn + 1;
    this.threads.set(threadId, { turn, epoch: epoch ?? existing?.epoch });
    if ((turn - 1) % this.interval === 0) {
      return this.note;
    }
    return null;
  }

  reset(threadId: string): void {
    this.threads.delete(threadId);
  }

  peekTurn(threadId: string): number {
    return this.threads.get(threadId)?.turn ?? 0;
  }
}
