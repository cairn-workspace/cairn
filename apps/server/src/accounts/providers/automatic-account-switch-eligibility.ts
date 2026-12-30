import { accountDirectoryEnvKeysFor } from '@cairn/oar-runtime';
import {
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  type HarnessRuntime,
  type MachineCapabilities,
  type OarSessionAccount,
  type StreamRecord,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { type session, todo } from '../../db/schema.js';
import type {
  OarSessionStreamMetadata,
  OarStreamStore,
} from '../../services/oar/oar-stream-store.js';
import { workerDispatchEnv } from '../../services/oar/oar-worker-dispatch.js';
import type { AppContext } from '../../system/context.js';

type SessionRow = typeof session.$inferSelect;

const NON_SUBSCRIPTION_ENV_KEYS_BY_VENDOR: Readonly<Record<AccountVendor, readonly string[]>> = {
  claude: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'AWS_BEARER_TOKEN_BEDROCK',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
  ],
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  devin: ['DEVIN_API_KEY', 'WINDSURF_API_KEY'],
  opencode: [
    'OPENCODE_API_KEY',
    'OPENCODE_AUTH_CONTENT',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'OPENROUTER_API_KEY',
    'DEEPSEEK_API_KEY',
    'XAI_API_KEY',
    'GROQ_API_KEY',
    'MISTRAL_API_KEY',
    'CEREBRAS_API_KEY',
    'TOGETHER_API_KEY',
    'AZURE_OPENAI_API_KEY',
    'AWS_BEARER_TOKEN_BEDROCK',
  ],
  antigravity: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  codebuddy: ['CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN'],
  xai: ['XAI_API_KEY'],
  grok: ['XAI_API_KEY', 'GROK_API_KEY'],
  copilot: ['GITHUB_TOKEN', 'GH_TOKEN', 'COPILOT_GITHUB_TOKEN'],
  doubao: [],
  cursor: ['CURSOR_API_KEY'],
  qwen: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'OPENAI_API_KEY'],
  kimi: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
  'minimax-code': ['MINIMAX_API_KEY'],
  qoder: ['QODER_API_KEY'],
  'z-ai': ['ZAI_API_KEY', 'ZHIPU_API_KEY'],
  factory: ['FACTORY_API_KEY'],
};

const NON_SUBSCRIPTION_PLAN_RE = /^(?:api[_-]?key|metered|payg)$/i;

export function withOarSessionAccount<T extends { id: string; runtime: HarnessRuntime }>(
  store: Pick<OarStreamStore, 'readSessionMetadata'>,
  row: T,
  preloadedMeta?: OarSessionStreamMetadata | null,
): T & { account?: OarSessionAccount | null } {
  const vendor = accountVendorOfHarnessRuntime(row.runtime);
  if (vendor === null) return row;
  const meta = preloadedMeta !== undefined ? preloadedMeta : store.readSessionMetadata(row.id);
  const accountId = meta?.accountId?.trim();
  if (!accountId) return row;
  return {
    ...row,
    account: { vendor, accountId },
  };
}

export function sessionProjectId(
  ctx: Pick<AppContext, 'db'>,
  row: Pick<SessionRow, 'id' | 'teamId'>,
  meta: OarSessionStreamMetadata | null,
): string | null {
  if (meta?.projectId !== undefined) return meta.projectId;
  const linked = ctx.db
    .select({ projectId: todo.projectId })
    .from(todo)
    .where(and(eq(todo.latestBuildId, row.id), eq(todo.teamId, row.teamId)))
    .get();
  return linked?.projectId ?? null;
}

type SwitchEligibilityResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'non-subscription' | 'history-cannot-move' };

export function evaluateSessionAccountSwitchEligibility(
  ctx: Pick<AppContext, 'db' | 'secretBox'>,
  input: {
    row: SessionRow;
    vendor: AccountVendor;
    fromAccountId: string;
    capabilities: MachineCapabilities | null | undefined;
    meta: OarSessionStreamMetadata | null;
    records: readonly StreamRecord[];
  },
): SwitchEligibilityResult {
  const projectId = sessionProjectId(ctx, input.row, input.meta);
  const grantedEnv = workerDispatchEnv(ctx.db, ctx.secretBox, input.row.teamId, projectId) ?? {};

  for (const key of NON_SUBSCRIPTION_ENV_KEYS_BY_VENDOR[input.vendor]) {
    const val = grantedEnv[key];
    if (typeof val === 'string' && val.trim() !== '') {
      return { ok: false, reason: 'non-subscription' };
    }
  }
  const fromEntry = input.capabilities?.accounts?.[input.vendor]?.accounts.find(
    (a) => a.id === input.fromAccountId,
  );
  if (fromEntry?.plan !== undefined && NON_SUBSCRIPTION_PLAN_RE.test(fromEntry.plan.trim())) {
    return { ok: false, reason: 'non-subscription' };
  }

  for (const dirKey of accountDirectoryEnvKeysFor(input.vendor)) {
    const val = grantedEnv[dirKey];
    if (typeof val === 'string' && val.trim() !== '') {
      return { ok: false, reason: 'history-cannot-move' };
    }
  }
  const harnessMatrix = input.capabilities?.harnesses?.find((h) => h.runtime === input.row.runtime);
  if (harnessMatrix?.operations.resume === 'unsupported') {
    return { ok: false, reason: 'history-cannot-move' };
  }

  const hasConversationProgress = input.records.some(
    (r) => r.kind === 'assistant' || r.kind === 'tool',
  );
  const hasGoalPrompt = typeof input.meta?.prompt === 'string' && input.meta.prompt.trim() !== '';
  if (hasConversationProgress && input.row.runtimeSessionId === null && !hasGoalPrompt) {
    return { ok: false, reason: 'history-cannot-move' };
  }

  return { ok: true };
}
