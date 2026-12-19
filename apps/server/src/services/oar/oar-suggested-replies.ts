import type { Runtime } from '@cairn/oar-runtime';
import { QUICK_REPLIES_MAX, QUICK_REPLY_MAX_CHARS, quickRepliesRowId } from '@cairn/shared';
import { desc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage } from '../../db/schema.js';
import { askQuestionContentOf } from '../coordinator/coordinator-question-store.js';
import { storeQuickReplies } from '../coordinator/coordinator-quick-replies.js';
import type { CoordinatorRuntimeRegistry } from '../coordinator/oar-coordinator-runtime.js';
import {
  type CoordinatorTurnKind,
  runNoToolsOarTurn,
} from '../coordinator/oar-coordinator-supervisor.js';
import type { ConversationStreamHub } from '../system/events.js';

const MIN_SUBSTANTIVE_CHARS = 24;
const MAX_PROMPT_EXCERPT = 1200;
const MAX_REPLY_EXCERPT = 2000;
const DEFAULT_TIMEOUT_MS = 20_000;

export function shouldGenerateSuggestedReplies(
  deps: { readonly db: Db },
  input: {
    readonly threadId: string;
    readonly stepId: string;
    readonly kind: CoordinatorTurnKind;
    readonly status: 'completed' | 'failed' | 'aborted';
    readonly suppressNoop: boolean;
    readonly assistantText: string;
  },
): boolean {
  if (input.kind !== 'user' && input.kind !== 'worker_completion') return false;
  if (input.status !== 'completed' || input.suppressNoop) return false;
  if (input.assistantText.trim().length < MIN_SUBSTANTIVE_CHARS) return false;

  const existing = deps.db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, quickRepliesRowId(input.stepId)))
    .get();
  if (existing !== undefined) return false;

  const recent = deps.db
    .select({ role: chiefMessage.role, content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, input.threadId))
    .orderBy(desc(chiefMessage.createdAt))
    .limit(20)
    .all();

  for (const row of recent) {
    if (row.role !== 'system') continue;
    const question = askQuestionContentOf(row.content);
    if (question?.status === 'pending') return false;
  }

  return true;
}

export function parseSuggestedRepliesOutput(raw: string): string[] {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed !== '') out.push(trimmed);
      if (out.length >= QUICK_REPLIES_MAX) break;
    }
    return out;
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
    return [];
  }
}

function buildSuggestionPrompt(userPrompt: string, assistantText: string): string {
  const userExcerpt = userPrompt.trim().slice(0, MAX_PROMPT_EXCERPT);
  const replyExcerpt = assistantText.trim().slice(0, MAX_REPLY_EXCERPT);
  return [
    `Generate 0 to ${QUICK_REPLIES_MAX} concise, natural next-step follow-up replies the user might click next.`,
    `Rules: output ONLY a JSON array of plain strings (e.g. ["Option 1","Option 2"] or []), each <= ${QUICK_REPLY_MAX_CHARS} characters, in the exact language of the user's message, with concrete complete phrasing (no placeholders, no destructive confirmations). Return [] when no natural follow-up is needed.`,
    `User input:\n${userExcerpt}`,
    `Assistant reply:\n${replyExcerpt}`,
  ].join('\n\n');
}

export async function generateAndStoreSuggestedReplies(
  deps: {
    readonly db: Db;
    readonly convHub?: ConversationStreamHub;
    readonly registry?: CoordinatorRuntimeRegistry;
    readonly runtimeOverride?: Runtime;
    readonly logger?: {
      info?: (obj: object, message: string) => void;
      warn?: (obj: object, message: string) => void;
    };
  },
  input: {
    readonly threadId: string;
    readonly stepId: string;
    readonly kind: CoordinatorTurnKind;
    readonly status: 'completed' | 'failed' | 'aborted';
    readonly suppressNoop: boolean;
    readonly userPrompt: string;
    readonly assistantText: string;
    readonly model?: string;
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly env?: Record<string, string>;
  },
): Promise<string[]> {
  if (!shouldGenerateSuggestedReplies(deps, input)) {
    return [];
  }

  try {
    const result = await runNoToolsOarTurn({
      prompt: buildSuggestionPrompt(input.userPrompt, input.assistantText),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(deps.registry !== undefined ? { registry: deps.registry } : {}),
      ...(deps.runtimeOverride !== undefined ? { runtimeOverride: deps.runtimeOverride } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
    });
    if (result.status !== 'completed') {
      deps.logger?.warn?.(
        {
          stepId: input.stepId,
          threadId: input.threadId,
          status: result.status,
          error: result.error,
        },
        'post-turn suggested replies turn did not complete',
      );
      return [];
    }
    const candidates = parseSuggestedRepliesOutput(result.assistantText);
    if (candidates.length === 0) {
      const trimmed = result.assistantText.trim();
      if (trimmed !== '' && trimmed !== '[]') {
        deps.logger?.info?.(
          { stepId: input.stepId, threadId: input.threadId, sample: trimmed.slice(0, 120) },
          'post-turn suggested replies returned no usable items',
        );
      }
      return [];
    }
    return storeQuickReplies(
      { db: deps.db, ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}) },
      input.threadId,
      input.stepId,
      candidates,
    );
  } catch (error) {
    deps.logger?.warn?.(
      { stepId: input.stepId, threadId: input.threadId, error: String(error) },
      'post-turn suggested replies failed',
    );
    return [];
  }
}
