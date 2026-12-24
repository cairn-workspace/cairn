import {
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  type HarnessRuntime,
  type MachineCapabilities,
  type OarSessionAccount,
  redactSecrets,
  type StreamRecord,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { type session, todo } from '../../db/schema.js';
import type { OarSessionStreamMetadata, OarStreamStore } from '../oar/oar-stream-store.js';
import { workerDispatchEnv } from '../oar/oar-worker-dispatch.js';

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

const PINNED_CONFIG_DIR_ENV_KEYS_BY_VENDOR: Readonly<Record<AccountVendor, readonly string[]>> = {
  claude: ['CLAUDE_CONFIG_DIR'],
  codex: ['CODEX_HOME'],
  devin: ['XDG_DATA_HOME', 'XDG_STATE_HOME'],
  opencode: ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'OPENCODE_CONFIG_DIR'],
  antigravity: ['GEMINI_HOME'],
  codebuddy: ['CODEBUDDY_CONFIG_DIR'],
  xai: [],
  grok: ['GROK_HOME'],
  copilot: [],
  doubao: [],
  cursor: ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME'],
  qwen: ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME'],
  kimi: ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME'],
  'minimax-code': ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME'],
  qoder: ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME'],
  'z-ai': [],
  factory: ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME'],
};

const NON_SUBSCRIPTION_PLAN_RE = /^(?:api[_-]?key|metered|payg)$/i;

export function withOarSessionAccount<T extends { id: string; runtime: HarnessRuntime }>(
  store: Pick<OarStreamStore, 'readSessionMetadata'>,
  row: T,
): T & { account?: OarSessionAccount | null } {
  const vendor = accountVendorOfHarnessRuntime(row.runtime);
  if (vendor === null) return row;
  const accountId = store.readSessionMetadata(row.id)?.accountId?.trim();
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

  for (const dirKey of PINNED_CONFIG_DIR_ENV_KEYS_BY_VENDOR[input.vendor]) {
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

function summarizeRecordStep(record: StreamRecord): string | null {
  if (!record.payload || typeof record.payload !== 'object') return null;
  const p = record.payload as Record<string, unknown>;
  if (record.kind === 'assistant' && typeof p.text === 'string' && p.text.trim() !== '') {
    return `assistant: ${p.text.replace(/\s+/g, ' ').trim().slice(0, 280)}`;
  }
  if (record.kind === 'user') {
    const text = typeof p.text === 'string' ? p.text : typeof p.input === 'string' ? p.input : null;
    if (text && text.trim() !== '') {
      return `user: ${text.replace(/\s+/g, ' ').trim().slice(0, 280)}`;
    }
  }
  if (record.kind === 'tool') {
    const name =
      typeof p.name === 'string' ? p.name : typeof p.toolName === 'string' ? p.toolName : null;
    const stage = typeof p.stage === 'string' ? p.stage : null;
    if (name && (stage === null || stage === 'ended' || stage === 'started')) {
      return `tool(${name}${stage ? `:${stage}` : ''})`;
    }
  }
  return null;
}

export function buildAccountSwitchContinuationPrompt(
  records: readonly StreamRecord[],
  meta: OarSessionStreamMetadata | null,
): string {
  const latestOwnerInput = meta?.ownerInputs?.at(-1)?.text?.trim();
  const baseGoal = meta?.prompt?.trim();
  const hasProgress = records.some((r) => r.kind === 'assistant' || r.kind === 'tool');

  if (!hasProgress) {
    if (latestOwnerInput && baseGoal && latestOwnerInput !== baseGoal) {
      return `${baseGoal}\n\nFollow-up instruction:\n${latestOwnerInput}`;
    }
    return latestOwnerInput || baseGoal || 'Continue the task.';
  }

  const redactedSteps = records
    .map((r) => summarizeRecordStep(r))
    .filter((line): line is string => line !== null)
    .slice(-20)
    .map((line) => String(redactSecrets(line).value));

  const sections: string[] = [
    'You are continuing an existing task in this workspace after automatic account switching due to a provider usage limit on the previous account.',
  ];
  if (baseGoal) {
    sections.push(`Original task goal:\n${baseGoal}`);
  }
  if (redactedSteps.length > 0) {
    sections.push(`Progress before account switch:\n${redactedSteps.join('\n')}`);
  }
  if (latestOwnerInput) {
    sections.push(`Latest owner follow-up:\n${latestOwnerInput}`);
  }
  sections.push('Continue the task from where it stopped. Do not repeat already completed steps.');
  return sections.join('\n\n');
}
