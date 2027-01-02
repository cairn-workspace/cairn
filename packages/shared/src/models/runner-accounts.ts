import { z } from 'zod';
import { parseQuotaResetsAtMs } from '../protocol/task-failure.js';
import {
  isAllowanceExhaustedErrorText,
  isAllowanceExhaustedStatus,
} from './allowance-exhausted.js';

export const ACCOUNT_VENDORS = [
  'claude',
  'codex',
  'devin',
  'opencode',
  'antigravity',
  'codebuddy',
  'xai',
  'grok',
  'copilot',
  'doubao',
  'cursor',
  'qwen',
  'kimi',
  'minimax-code',
  'qoder',
  'z-ai',
  'factory',
] as const;
export type AccountVendor = (typeof ACCOUNT_VENDORS)[number];
export const accountVendorSchema = z.enum(ACCOUNT_VENDORS);

export function isAccountVendor(value: string | null | undefined): value is AccountVendor {
  return typeof value === 'string' && (ACCOUNT_VENDORS as readonly string[]).includes(value);
}

export const ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE: readonly AccountVendor[] = [
  'devin',
  'opencode',
  'cursor',
  'qwen',
  'qoder',
  'z-ai',
];

export function accountVendorReportsQuota(vendor: AccountVendor): boolean {
  return !ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE.includes(vendor);
}

const ACCOUNT_VENDORS_WITH_HIDDEN_QUOTA: readonly AccountVendor[] = ['codebuddy', 'doubao'];

/** Whether people see the quota of this vendor's accounts; routing may still read it. */
export function accountVendorShowsQuota(vendor: AccountVendor): boolean {
  return accountVendorReportsQuota(vendor) && !ACCOUNT_VENDORS_WITH_HIDDEN_QUOTA.includes(vendor);
}

export const ACCOUNT_VENDORS_SIGNED_IN_ONCE_PER_OS_USER: readonly AccountVendor[] = [
  'codebuddy',
  'doubao',
  'cursor',
  'minimax-code',
];

export function accountVendorSignsInOncePerRunner(vendor: string): boolean {
  return isAccountVendor(vendor) && ACCOUNT_VENDORS_SIGNED_IN_ONCE_PER_OS_USER.includes(vendor);
}

export const PROVIDER_SOLD_BY: Readonly<Record<string, string>> = {
  'opencode-go': 'opencode',
  'kimi-coding': 'kimi',
  'qwen-token-plan': 'qwen',
  'qwen-token-plan-cn': 'qwen',
  'qwen-token-plan-individual': 'qwen',
  'z-ai-coding-cn': 'z-ai',
};

const VENDOR_OF_PROVIDER_SOURCE: Readonly<Record<string, AccountVendor>> = {
  'acp:doubao': 'doubao',
  'claude-code': 'claude',
  'openai-codex': 'codex',
  'github-copilot': 'copilot',
  grok: 'xai',
};

const SOURCE_OF_ACCOUNT_VENDOR: Readonly<Partial<Record<AccountVendor, string>>> = {
  doubao: 'acp:doubao',
  xai: 'grok',
  copilot: 'github-copilot',
};

const PROVIDER_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ['claude', 'claude-code', 'anthropic'],
  ['codex', 'openai-codex', 'openai'],
  ['antigravity', 'google'],
  ['doubao', 'acp:doubao'],
  ['copilot', 'github-copilot'],
  ['xai', 'grok'],
];

export function accountVendorOfProvider(source: string | null | undefined): AccountVendor | null {
  if (typeof source !== 'string') return null;
  const key = source.trim().toLowerCase();
  if (!key) return null;
  const canonical = PROVIDER_SOLD_BY[key] ?? key;
  const vendor = VENDOR_OF_PROVIDER_SOURCE[canonical] ?? canonical;
  return isAccountVendor(vendor) ? vendor : null;
}

export function providerSourceOfVendor(vendor: string): string {
  return isAccountVendor(vendor) ? (SOURCE_OF_ACCOUNT_VENDOR[vendor] ?? vendor) : vendor;
}

export function providerAliasesOf(provider: string): readonly string[] {
  const key = provider.trim().toLowerCase();
  if (!key) return [];
  const group = PROVIDER_ALIAS_GROUPS.find((entries) => entries.includes(key));
  return group ?? [key];
}

export const ACCOUNT_VENDORS_WITH_RUNNER_LOGOUT: readonly AccountVendor[] = [
  'claude',
  'codex',
  'codebuddy',
  'doubao',
  'cursor',
  'kimi',
  'grok',
  'factory',
];

export function accountVendorSignsOutOnRemoval(vendor: AccountVendor): boolean {
  return ACCOUNT_VENDORS_WITH_RUNNER_LOGOUT.includes(vendor);
}

export const ACCOUNT_LOGIN_QR_PNG_BASE64_MAX = 65536;

export const accountLoginQrSchema = z
  .string()
  .min(24)
  .max(ACCOUNT_LOGIN_QR_PNG_BASE64_MAX)
  .regex(/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/);

/** Default 5-hour cooldown before an automatically switched-off account can be auto-selected again (Orca host-owned-settings.ts). */
export const DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS = 5 * 60 * 60 * 1000;

/**
 * How a signed-in account reaches another runner: `copy` sends its login file (the vendor allows copying it and the
 * token does not rotate), `authorize-once` mints one long-lived token after one browser approval and sends it to every
 * chosen runner, `sign-in` has the owner sign in on that runner because a copied login would rotate away.
 */
export const ACCOUNT_COPY_MODES = ['copy', 'authorize-once', 'sign-in'] as const;
export type AccountCopyMode = (typeof ACCOUNT_COPY_MODES)[number];

export const ACCOUNT_COPY_MODE: Record<AccountVendor, AccountCopyMode> = {
  claude: 'authorize-once',
  codex: 'sign-in',
  devin: 'copy',
  opencode: 'copy',
  antigravity: 'sign-in',
  codebuddy: 'sign-in',
  xai: 'sign-in',
  grok: 'sign-in',
  copilot: 'sign-in',
  doubao: 'sign-in',
  cursor: 'sign-in',
  qwen: 'sign-in',
  kimi: 'sign-in',
  'minimax-code': 'sign-in',
  qoder: 'sign-in',
  'z-ai': 'sign-in',
  factory: 'sign-in',
};

export const ACCOUNT_COPY_TARGET_STATES = ['waiting', 'copying', 'completed', 'failed'] as const;
export type AccountCopyTargetState = (typeof ACCOUNT_COPY_TARGET_STATES)[number];

export const ACCOUNT_COPY_FAILURES = [
  'runner-outdated',
  'offline',
  'source-signed-out',
  'check-failed',
  'needs-authorize',
] as const;
export type AccountCopyFailure = (typeof ACCOUNT_COPY_FAILURES)[number];

export const accountSyncTargetSchema = z.object({
  hostId: z.string().min(1),
  state: z.enum(ACCOUNT_COPY_TARGET_STATES),
  failure: z.enum(ACCOUNT_COPY_FAILURES).optional(),
});
export type AccountSyncTarget = z.infer<typeof accountSyncTargetSchema>;

export const claudeAuthorizeUrlSchema = z
  .string()
  .max(4096)
  .regex(/^https:\/\/claude\.ai\/oauth\/authorize\?[A-Za-z0-9\-._~%&=+:/?#]+$/);

export const accountSyncSchema = z.object({
  id: z.string().min(1),
  vendor: accountVendorSchema,
  identityKey: z.string().min(1),
  sourceHostId: z.string().min(1),
  accountId: z.string().min(1),
  auto: z.boolean(),
  authorize: z.object({ url: claudeAuthorizeUrlSchema.optional() }).optional(),
  targets: z.array(accountSyncTargetSchema),
});
export type AccountSync = z.infer<typeof accountSyncSchema>;

const ACCOUNT_ID_IDENTITY = 'ID ';

export const accountIdIdentity = (accountId: string) => `${ACCOUNT_ID_IDENTITY}${accountId}`;

export function idOfAccountIdIdentity(identity: string): string | null {
  if (!identity.startsWith(ACCOUNT_ID_IDENTITY)) return null;
  const id = identity.slice(ACCOUNT_ID_IDENTITY.length).trim();
  return id === '' ? null : id;
}

export function accountIdentityKey(account: {
  id: string;
  identity?: string | null;
  label: string;
}) {
  const identity = account.identity?.trim().toLowerCase() ?? '';
  if (identity !== '') return `who:${identity}`;
  const label = account.label.trim().toLowerCase();
  return label.includes('@') ? `who:${label}` : `id:${account.id}`;
}

/** Each vendor's product name, the same in every language. */
export const ACCOUNT_VENDOR_NAMES: Record<AccountVendor, string> = {
  claude: 'Claude',
  codex: 'Codex',
  devin: 'Devin',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
  codebuddy: 'CodeBuddy',
  xai: 'xAI',
  grok: 'Grok',
  copilot: 'GitHub Copilot',
  doubao: '豆包',
  cursor: 'Cursor',
  qwen: 'Qwen',
  kimi: 'Kimi',
  'minimax-code': 'MiniMax Code',
  qoder: 'Qoder',
  'z-ai': 'Z.AI',
  factory: 'Factory',
};

/** The account an OAR session runs on (`OarSession.account`); a resumed session keeps or updates it on switch. */
export const oarSessionAccountSchema = z.object({
  vendor: accountVendorSchema,
  accountId: z.string().min(1).max(64),
});
export type OarSessionAccount = z.infer<typeof oarSessionAccountSchema>;

export const ACCOUNT_SWITCH_STATES = ['switching', 'switched', 'blocked', 'aborted'] as const;
export const accountSwitchStateSchema = z.enum(ACCOUNT_SWITCH_STATES);
export type AccountSwitchState = z.infer<typeof accountSwitchStateSchema>;

export const ACCOUNT_SWITCH_REASONS = [
  'no-account',
  'history-cannot-move',
  'non-subscription',
  'owner-changed-selection',
  'setting-disabled',
] as const;
export const accountSwitchReasonSchema = z.enum(ACCOUNT_SWITCH_REASONS);
export type AccountSwitchReason = z.infer<typeof accountSwitchReasonSchema>;

/**
 * A worker stream's `lifecycle` record when its session changes account: `switching` while an automatic switch waits
 * for the turn to end, `switched` once the session resumed on `toAccountId`, `blocked` when no switch is possible,
 * and `aborted` when the owner manually changed the selection or disabled switching before the turn ended.
 */
export const ACCOUNT_SWITCH_EVENT = 'account_switch';
export const accountSwitchRecordSchema = z.object({
  event: z.literal(ACCOUNT_SWITCH_EVENT),
  state: accountSwitchStateSchema,
  vendor: accountVendorSchema,
  fromAccountId: z.string().min(1).max(64),
  toAccountId: z.string().min(1).max(64).optional(),
  fromLabel: z.string().min(1).optional(),
  toLabel: z.string().min(1).optional(),
  machineName: z.string().min(1).optional(),
  summary: z.string().min(1).optional(),
  limitedModel: z.string().min(1).optional(),
  limitReason: z.string().min(1).optional(),
  automatic: z.boolean(),
  reason: accountSwitchReasonSchema.optional(),
});
export type AccountSwitchRecord = z.infer<typeof accountSwitchRecordSchema>;

export const WORKER_COMPACTION_EVENT = 'compaction';
export const workerCompactionRecordSchema = z.object({
  event: z.literal(WORKER_COMPACTION_EVENT),
  trigger: z
    .enum(['context_threshold', 'idle_pre_ttl', 'account_switch', 'handoff', 'native'])
    .optional(),
  summary: z.string().min(1).optional(),
  entries: z.number().int().nonnegative().optional(),
  reason: z.string().min(1).optional(),
});
export type WorkerCompactionRecord = z.infer<typeof workerCompactionRecordSchema>;

const ANTIGRAVITY_QUOTA_NOTICE_RE =
  /(Individual|Third-party) quota reached\. Please(?: switch to Gemini models or)? upgrade your subscription to increase your limits\. Resets in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\./u;

export function isStandaloneAntigravityQuotaNotice(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('⚠')) return false;
  const rest = trimmed.slice(1).trimStart();
  const m = ANTIGRAVITY_QUOTA_NOTICE_RE.exec(rest);
  return m !== null && m.index === 0 && m[0].length === rest.length;
}

export function stripStandaloneAntigravityQuotaNotice(text: string): string {
  if (!text.includes('quota reached.')) return text;
  const lines = text.split('\n');
  let changed = false;
  const kept = lines.filter((line) => {
    if (isStandaloneAntigravityQuotaNotice(line)) {
      changed = true;
      return false;
    }
    return true;
  });
  return changed ? kept.join('\n').trimEnd() : text;
}

export const quotaRecapConsumerSchema = z.object({
  kind: z.enum(['task', 'coordinator']),
  id: z.string().min(1),
  title: z.string().min(1),
  seqNum: z.number().int().positive().optional(),
  model: z.string().min(1).optional(),
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  sharePercent: z.number().int().min(0).max(100),
});
export type QuotaRecapConsumer = z.infer<typeof quotaRecapConsumerSchema>;

export const quotaRecapAccountSchema = z.object({
  accountId: z.string().min(1),
  label: z.string().min(1),
  identity: z.string().min(1).optional(),
  windowName: z.string().min(1).optional(),
  windowDurationMs: z.number().int().positive().optional(),
  usedPercent: z.number().min(0).max(100).optional(),
  resetsAt: z.string().min(1).optional(),
  weeklyLeftPercent: z.number().min(0).max(100).optional(),
});
export type QuotaRecapAccount = z.infer<typeof quotaRecapAccountSchema>;

export const quotaUsageRecapSchema = z.object({
  windowHours: z.number().int().positive(),
  totalTokens: z.number().int().nonnegative(),
  consumerCount: z.number().int().nonnegative(),
  accounts: z.array(quotaRecapAccountSchema).max(6),
  topConsumers: z.array(quotaRecapConsumerSchema).max(5),
  nextAccountLabel: z.string().min(1).optional(),
  nextAccountLeftPercent: z.number().min(0).max(100).optional(),
  limitedModel: z.string().min(1).optional(),
  limitReason: z.string().min(1).optional(),
});
export type QuotaUsageRecap = z.infer<typeof quotaUsageRecapSchema>;

/** A Coordinator conversation row the server writes after a runner's account changes. */
export const ACCOUNT_SWITCHED_KIND = 'account_switched';
export const accountSwitchedContentSchema = z.object({
  kind: z.literal(ACCOUNT_SWITCHED_KIND),
  machineId: z.string().min(1),
  machineName: z.string().min(1),
  vendor: accountVendorSchema,
  fromLabel: z.string().min(1),
  toLabel: z.string().min(1),
  automatic: z.boolean(),
  /** How many running tasks continue on the new account. */
  moved: z.number().int().nonnegative(),
  recap: quotaUsageRecapSchema.optional(),
  summary: z.string().min(1).optional(),
  limitedModel: z.string().min(1).optional(),
  limitReason: z.string().min(1).optional(),
});
export type AccountSwitchedContent = z.infer<typeof accountSwitchedContentSchema>;

export const QUOTA_EXHAUSTED_KIND = 'quota_exhausted';
export const quotaExhaustedContentSchema = z.object({
  kind: z.literal(QUOTA_EXHAUSTED_KIND),
  machineId: z.string().min(1).optional(),
  machineName: z.string().min(1).optional(),
  vendor: accountVendorSchema,
  exhaustedAccountLabel: z.string().min(1).optional(),
  pausedTasks: z.number().int().nonnegative(),
  earliestResetAt: z.string().min(1).optional(),
  recap: quotaUsageRecapSchema,
});
export type QuotaExhaustedContent = z.infer<typeof quotaExhaustedContentSchema>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownField(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function epochOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Shared classifier for OAR usage-limit / rate-limit failure records (for example `turn_ended`
 * with `failure: 'quota' | 'rate_limited'`) across server and web consumers. Auth failures always
 * take precedence over HTTP 429 or free-text quota tokens, and plain words ending in "rate" (such
 * as "generate") never match.
 */
export function isQuotaOrRateLimitError(payload: unknown): boolean {
  if (!isPlainRecord(payload)) return false;

  const failure = ownField(payload, 'failure');
  const outcome = ownField(payload, 'outcome');
  const code = ownField(payload, 'code');
  const status = ownField(payload, 'status');
  const outcomeRecord = isPlainRecord(outcome) ? outcome : null;
  const outcomeFailure = outcomeRecord !== null ? ownField(outcomeRecord, 'failure') : undefined;
  const outcomeCode = outcomeRecord !== null ? ownField(outcomeRecord, 'code') : undefined;

  if (failure === 'auth' || outcomeFailure === 'auth') return false;

  if (
    failure === 'quota' ||
    failure === 'rate_limited' ||
    failure === 'billing' ||
    outcome === 'rate_limited' ||
    code === 'quota' ||
    code === 'rate_limited' ||
    code === 'billing' ||
    isAllowanceExhaustedStatus(status) ||
    isAllowanceExhaustedStatus(code) ||
    outcomeFailure === 'quota' ||
    outcomeFailure === 'rate_limited' ||
    outcomeFailure === 'billing' ||
    outcomeCode === 'quota' ||
    outcomeCode === 'rate_limited' ||
    outcomeCode === 'billing' ||
    isAllowanceExhaustedStatus(outcomeCode)
  ) {
    return true;
  }

  const haystack = [
    ownField(payload, 'reason'),
    ownField(payload, 'message'),
    ownField(payload, 'error'),
    code,
  ]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');

  return isAllowanceExhaustedErrorText(haystack);
}

function textResetAt(payload: Record<string, unknown>, now: number): number | null {
  for (const key of ['reason', 'message', 'error']) {
    const value = ownField(payload, key);
    const parsed = typeof value === 'string' ? parseQuotaResetsAtMs(value, now) : null;
    if (parsed !== null) return parsed;
  }
  return null;
}

/**
 * Extract an epoch-millisecond reset timestamp from a usage-limit or rate-limit record: an explicit
 * timestamp field, else the provider's own wording: an absolute time or "resets in 10d 2h" counted from `now`.
 */
export function quotaResetsAtOf(payload: unknown, now: number = Date.now()): number | null {
  if (!isPlainRecord(payload)) return null;
  return (
    epochOf(ownField(payload, 'resetsAt')) ??
    epochOf(ownField(payload, 'retryAt')) ??
    epochOf(ownField(payload, 'resumesAt')) ??
    epochOf(ownField(payload, 'resetAt')) ??
    epochOf(ownField(payload, 'retry_at')) ??
    textResetAt(payload, now)
  );
}

export function mergeAccountOrder(
  accounts: Readonly<Record<string, unknown>>,
  currentOrder: readonly string[],
  requestedIds: readonly string[],
): string[] {
  const seen = new Set<string>();
  const nextOrder: string[] = [];
  for (const id of requestedIds) {
    if (accounts[id] !== undefined && !seen.has(id)) {
      seen.add(id);
      nextOrder.push(id);
    }
  }
  for (const id of currentOrder) {
    if (accounts[id] !== undefined && !seen.has(id)) {
      seen.add(id);
      nextOrder.push(id);
    }
  }
  return nextOrder;
}
