import {
  ACCOUNT_SWITCH_EVENT,
  ACCOUNT_SWITCHED_KIND,
  type AccountSwitchReason,
  type AccountSwitchRecord,
  type AccountSwitchState,
  type AccountVendor,
  accountSwitchedContentSchema,
  accountSwitchRecordSchema,
  accountVendorOfHarnessRuntime,
  DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS,
  type HarnessRuntime,
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineVendorAccounts,
  type OarSessionAccount,
  parseStoredCapabilities,
  redactSecrets,
  type StreamRecord,
} from '@cairn/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { chiefMessage, machine, session, team, todo } from '../db/schema.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { coordinatorThreadRow, ensureChief } from './chief-store.js';
import type { MachinePresenceFacet } from './events.js';
import { machineRowDisplayName } from './machine-display.js';
import type { OarSessionStreamMetadata, OarStreamStore } from './oar-stream-store.js';
import {
  buildOarWorkerEventPlan,
  emitFollowupEpochRestartUserEcho,
  type OarWorkerDispatchDeps,
  resolveFollowupEpochRestartInTransaction,
  workerDispatchEnv,
} from './oar-worker-dispatch.js';
import { quotaResetsAtOf } from './quota-classifier.js';
import {
  applyOarQuotaWait,
  type QuotaWaitDeps,
  releaseOarQuotaWaitForHandoff,
} from './quota-wait.js';

type SessionRow = typeof session.$inferSelect;
type MachineRow = typeof machine.$inferSelect;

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
  copilot: ['GITHUB_TOKEN', 'GH_TOKEN', 'COPILOT_GITHUB_TOKEN'],
};

const PINNED_CONFIG_DIR_ENV_KEYS_BY_VENDOR: Readonly<Record<AccountVendor, readonly string[]>> = {
  claude: ['CLAUDE_CONFIG_DIR'],
  codex: ['CODEX_HOME'],
  devin: ['XDG_DATA_HOME', 'XDG_STATE_HOME'],
  opencode: ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'OPENCODE_CONFIG_DIR'],
  antigravity: ['CAIRN_ANTIGRAVITY_ACCOUNT_DIR'],
  codebuddy: ['CODEBUDDY_CONFIG_DIR'],
  xai: [],
  copilot: [],
};

const NON_SUBSCRIPTION_PLAN_RE = /^(?:api[_-]?key|metered|payg)$/i;

interface PendingAutomaticAccountSwitch {
  readonly sessionId: string;
  readonly runEpoch: number;
  readonly teamId: string;
  readonly machineId: string;
  readonly vendor: AccountVendor;
  readonly fromAccountId: string;
  readonly baselineManualSelectionSeq: number;
  readonly baselineSettingDisableSeq: number;
  readonly resetsAt: number | null;
  readonly errorPayload: Record<string, unknown>;
}

const pendingAutomaticSwitches = new Map<string, PendingAutomaticAccountSwitch>();
const manualSelectionSeqByScope = new Map<string, number>();
const settingDisableSeqByTeam = new Map<string, number>();

function selectionScopeKey(teamId: string, machineId: string, vendor: AccountVendor): string {
  return `${teamId}:${machineId}:${vendor}`;
}

function pendingSwitchKey(sessionId: string, runEpoch: number): string {
  return `${sessionId}:${runEpoch}`;
}

function currentManualSelectionSeq(
  teamId: string,
  machineId: string,
  vendor: AccountVendor,
): number {
  return manualSelectionSeqByScope.get(selectionScopeKey(teamId, machineId, vendor)) ?? 0;
}

function currentSettingDisableSeq(teamId: string): number {
  return settingDisableSeqByTeam.get(teamId) ?? 0;
}

/** Record an explicit owner active-account selection change so in-flight automatic switches abort. */
export function noteManualAccountSelection(
  teamId: string,
  machineId: string,
  vendor: AccountVendor,
): void {
  const key = selectionScopeKey(teamId, machineId, vendor);
  manualSelectionSeqByScope.set(key, (manualSelectionSeqByScope.get(key) ?? 0) + 1);
}

/** Record an owner change to `automaticAccountSwitching` (Orca setting disable floor). */
export function noteAutomaticAccountSwitchingChanged(teamId: string, enabled: boolean): void {
  if (!enabled) {
    settingDisableSeqByTeam.set(teamId, (settingDisableSeqByTeam.get(teamId) ?? 0) + 1);
  }
}

export { accountVendorOfHarnessRuntime };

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

export function isTeamAutomaticAccountSwitchingEnabled(
  ctx: Pick<AppContext, 'db'>,
  teamId: string,
): boolean {
  const row = ctx.db
    .select({ enabled: team.automaticAccountSwitching })
    .from(team)
    .where(eq(team.id, teamId))
    .get();
  return row?.enabled === true;
}

function candidateHasExhaustedQuotaWindow(entry: MachineAccountEntry, now: number): boolean {
  const windows = entry.usage?.windows;
  if (!windows || windows.length === 0) return false;
  for (const w of windows) {
    if (w.usedPercent < 100) continue;
    if (w.resetsAt === undefined) return true;
    const resetMs = Date.parse(w.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs > now) return true;
  }
  return false;
}

export function isRunnerVendorAccountEligible(
  entry: MachineAccountEntry,
  now: number,
  excludeAccountId?: string,
): boolean {
  if (excludeAccountId !== undefined && entry.id === excludeAccountId) return false;
  if (entry.paused) return false;
  if (typeof entry.cooldownUntil === 'number' && entry.cooldownUntil > now) return false;
  if (entry.state !== 'signed-in') return false;
  if (typeof entry.limitedUntil === 'number' && entry.limitedUntil > now) return false;
  if (candidateHasExhaustedQuotaWindow(entry, now)) return false;
  return true;
}

/**
 * Orca `next-account-resolution.ts`: walk the vendor's accounts on this runner in the owner's
 * configured order (starting after `fromAccountId` and wrapping in order) and pick the first
 * account that is not paused, not in cooldown, signed-in, and has available quota.
 */
export function resolveNextRunnerVendorAccount(
  vendorAccounts: MachineVendorAccounts | undefined,
  fromAccountId: string,
  now: number,
): MachineAccountEntry | null {
  if (!vendorAccounts || vendorAccounts.accounts.length === 0) return null;
  const list = vendorAccounts.accounts;
  const fromIdx = list.findIndex((a) => a.id === fromAccountId);
  const startIdx = (fromIdx + 1) % list.length;
  for (let offset = 0; offset < list.length; offset += 1) {
    const candidate = list[(startIdx + offset) % list.length];
    if (candidate === undefined) continue;
    if (isRunnerVendorAccountEligible(candidate, now, fromAccountId)) {
      return candidate;
    }
  }
  return null;
}

export function retireRunnerAccountOnQuota(
  ctx: Pick<AppContext, 'db' | 'hub'> & {
    machineHub: Pick<AppContext['machineHub'], 'sendToMachine'>;
  },
  input: {
    machineRow: MachineRow;
    caps: MachineCapabilities | null | undefined;
    vendor: AccountVendor;
    fromAccountId: string;
    nextAccount: MachineAccountEntry | null;
    resetsAt: number | null;
    now: number;
  },
): boolean {
  const { machineRow, caps, vendor, fromAccountId, nextAccount, resetsAt, now } = input;
  const cooldownUntil = now + DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS;
  const limitedUntil = resetsAt !== null && resetsAt > now ? resetsAt : cooldownUntil;
  ctx.machineHub.sendToMachine(machineRow.id, {
    type: 'machine.account.patch',
    vendor,
    accountId: fromAccountId,
    limitedUntil,
    cooldownUntil,
  });
  if (nextAccount !== null) {
    const setSent = ctx.machineHub.sendToMachine(machineRow.id, {
      type: 'machine.account.set_active',
      vendor,
      accountId: nextAccount.id,
    });
    if (!setSent) return false;
  }

  const existingVendor = caps?.accounts?.[vendor];
  if (caps !== undefined && caps !== null && existingVendor !== undefined) {
    const updatedCaps: MachineCapabilities = {
      ...caps,
      accounts: {
        ...caps.accounts,
        [vendor]: {
          ...existingVendor,
          activeAccountId: nextAccount?.id ?? existingVendor.activeAccountId,
          accounts: existingVendor.accounts.map((acc) =>
            acc.id === fromAccountId
              ? {
                  ...acc,
                  state: 'limited' as const,
                  limitedUntil,
                  cooldownUntil,
                }
              : acc,
          ),
        },
      },
    };
    ctx.db
      .update(machine)
      .set({ capabilities: updatedCaps })
      .where(eq(machine.id, machineRow.id))
      .run();
    ctx.hub.publish(machineRow.teamId, () => ({
      type: 'machine_presence',
      machineId: machineRow.id,
      online: machineRow.online,
      facets: ['accounts'] satisfies MachinePresenceFacet[],
    }));
  }
  return true;
}

function sessionProjectId(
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

  // 1. Refuse if the session launches with a non-subscription static API key / auth token override.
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

  // 2. Refuse if conversation history is pinned to a custom external directory or cannot move.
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

async function appendAccountSwitchStreamRecord(
  store: OarStreamStore,
  sessionId: string,
  settledEpoch: number,
  record: AccountSwitchRecord,
): Promise<void> {
  const clean = accountSwitchRecordSchema.parse(record);
  const epochRecords = store.readAll(sessionId).filter((r) => r.runEpoch === settledEpoch);
  const lastSeq = epochRecords.reduce((max, r) => (r.oarSeq > max ? r.oarSeq : max), -1);
  await store.appendServerOwned({
    sessionId,
    runEpoch: settledEpoch,
    records: [
      {
        oarSeq: lastSeq + 1,
        at: nowMs(),
        kind: 'lifecycle',
        payload: clean,
      },
    ],
  });
}

function publishTeamAccountSwitchEvent(
  ctx: AppContext,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    fromAccountId: string;
    toAccountId?: string;
    state: AccountSwitchState;
    automatic: boolean;
    sessionIds: readonly string[];
    reason?: AccountSwitchReason;
  },
): void {
  ctx.hub.publish(input.teamId, () => ({
    type: 'account_switch',
    machineId: input.machineId,
    vendor: input.vendor,
    fromAccountId: input.fromAccountId,
    ...(input.toAccountId !== undefined ? { toAccountId: input.toAccountId } : {}),
    state: input.state,
    automatic: input.automatic,
    ...(input.sessionIds.length > 0 ? { sessionIds: [...input.sessionIds] } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  }));
}

export function writeCoordinatorAccountSwitchedNotice(
  ctx: Pick<AppContext, 'db' | 'hub' | 'user'>,
  input: {
    teamId: string;
    machineId: string;
    machineName: string;
    vendor: AccountVendor;
    fromLabel: string;
    toLabel: string;
    automatic: boolean;
    moved: number;
  },
): void {
  const content = accountSwitchedContentSchema.parse({
    kind: ACCOUNT_SWITCHED_KIND,
    machineId: input.machineId,
    machineName: input.machineName,
    vendor: input.vendor,
    fromLabel: input.fromLabel,
    toLabel: input.toLabel,
    automatic: input.automatic,
    moved: input.moved,
  });
  const chief = ensureChief({ db: ctx.db, user: ctx.user, hub: ctx.hub }, input.teamId);
  const thread = coordinatorThreadRow({ db: ctx.db, user: ctx.user, hub: ctx.hub }, chief);
  ctx.db
    .insert(chiefMessage)
    .values({
      id: `account-switched-${newRecordId()}`,
      threadId: thread.id,
      role: 'system',
      content: JSON.stringify(content),
      createdAt: nowMs(),
    })
    .run();
  ctx.hub.publish(input.teamId, () => ({ type: 'chief.updated' }));
}

function resolveSessionFromAccountId(
  store: OarStreamStore,
  sessionId: string,
  caps: MachineCapabilities | null | undefined,
  vendor: AccountVendor,
): string {
  const fromMeta = store.readSessionMetadata(sessionId)?.accountId?.trim();
  if (fromMeta) return fromMeta;
  const fromActive = caps?.accounts?.[vendor]?.activeAccountId?.trim();
  if (fromActive) return fromActive;
  return caps?.accounts?.[vendor]?.accounts[0]?.id ?? '';
}

/**
 * Called during `/api/machine/oar/sessions/:id/append` when an error record matches
 * `isQuotaOrRateLimitError`. When `automaticAccountSwitching` is enabled for the team,
 * queues the automatic switch until `/status` finishes the current turn.
 */
export function noteConfirmedQuotaLimitOnAppend(
  ctx: AppContext,
  input: {
    row: SessionRow;
    runEpoch: number;
    store: OarStreamStore;
    payload: Record<string, unknown>;
  },
): { handledByAutomaticSwitch: boolean } {
  if (input.row.kind !== 'worker' || input.row.machineId === null) {
    return { handledByAutomaticSwitch: false };
  }
  if (!isTeamAutomaticAccountSwitchingEnabled(ctx, input.row.teamId)) {
    return { handledByAutomaticSwitch: false };
  }
  const vendor = accountVendorOfHarnessRuntime(input.row.runtime);
  if (vendor === null) {
    return { handledByAutomaticSwitch: false };
  }
  const key = pendingSwitchKey(input.row.id, input.runEpoch);
  if (pendingAutomaticSwitches.has(key)) {
    return { handledByAutomaticSwitch: true };
  }
  const machineRow = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, input.row.machineId), eq(machine.teamId, input.row.teamId)))
    .get();
  const caps = parseStoredCapabilities(machineRow?.capabilities);
  const fromAccountId = resolveSessionFromAccountId(input.store, input.row.id, caps, vendor);
  pendingAutomaticSwitches.set(key, {
    sessionId: input.row.id,
    runEpoch: input.runEpoch,
    teamId: input.row.teamId,
    machineId: input.row.machineId,
    vendor,
    fromAccountId,
    baselineManualSelectionSeq: currentManualSelectionSeq(
      input.row.teamId,
      input.row.machineId,
      vendor,
    ),
    baselineSettingDisableSeq: currentSettingDisableSeq(input.row.teamId),
    resetsAt: quotaResetsAtOf(input.payload),
    errorPayload: input.payload,
  });

  publishTeamAccountSwitchEvent(ctx, {
    teamId: input.row.teamId,
    machineId: input.row.machineId,
    vendor,
    fromAccountId,
    state: 'switching',
    automatic: true,
    sessionIds: [input.row.id],
  });
  return { handledByAutomaticSwitch: true };
}

function parkSessionAsQuotaRateLimited(input: {
  ctx: AppContext;
  quotaDeps: QuotaWaitDeps;
  row: SessionRow;
  resetsAt: number | null;
  errorPayload: Record<string, unknown>;
  recordFailure: (row: SessionRow, payload: Record<string, unknown>) => void;
}): SessionRow {
  const { ctx, quotaDeps, row, resetsAt, errorPayload, recordFailure } = input;
  const applied = applyOarQuotaWait(quotaDeps, {
    sessionId: row.id,
    teamId: row.teamId,
    ...(resetsAt !== null ? { resetsAt } : {}),
    block: {
      kind: 'quota',
      providerId:
        typeof errorPayload.providerId === 'string' ? errorPayload.providerId : row.runtime,
      ...(typeof errorPayload.label === 'string' ? { label: errorPayload.label } : {}),
      reason: String(errorPayload.reason ?? errorPayload.failure ?? 'rate limited').slice(0, 500),
      ...(typeof errorPayload.retryAfterMs === 'number'
        ? { retryAfterMs: errorPayload.retryAfterMs }
        : {}),
    },
  });
  if (applied !== null) {
    recordFailure(row, errorPayload);
  }
  const refreshed = ctx.db.select().from(session).where(eq(session.id, row.id)).get();
  if (refreshed !== undefined && refreshed.status === 'rate_limited') {
    return refreshed;
  }
  const now = nowMs();
  ctx.db
    .update(session)
    .set({ status: 'rate_limited', closedAt: null, updatedAt: now })
    .where(eq(session.id, row.id))
    .run();
  return (
    ctx.db.select().from(session).where(eq(session.id, row.id)).get() ?? {
      ...row,
      status: 'rate_limited',
      closedAt: null,
    }
  );
}

/**
 * Settles a pending (or direct `status === 'rate_limited'`) automatic account switch at the
 * turn-end boundary (`/api/machine/oar/sessions/:id/status`). Returns `null` when no automatic
 * switch applies to this turn.
 */
export async function settleAutomaticAccountSwitchOnTurnEnd(
  ctx: AppContext,
  input: {
    row: SessionRow;
    runEpoch: number;
    reportedStatus: SessionRow['status'];
    runtimeSessionId?: string;
    store: OarStreamStore;
    dispatchDeps: OarWorkerDispatchDeps;
    quotaDeps: QuotaWaitDeps;
    recordFailure: (row: SessionRow, payload: Record<string, unknown>) => void;
  },
): Promise<{ kind: 'switched' | 'parked_rate_limited'; session: SessionRow } | null> {
  if (input.row.kind !== 'worker') return null;
  // Only act when the turn actually ends (not on initial 'active' / 'waiting_*' heartbeats).
  if (
    input.reportedStatus !== 'failed' &&
    input.reportedStatus !== 'rate_limited' &&
    input.reportedStatus !== 'completed' &&
    input.reportedStatus !== 'disposed'
  ) {
    return null;
  }

  const key = pendingSwitchKey(input.row.id, input.runEpoch);
  let pending = pendingAutomaticSwitches.get(key);
  pendingAutomaticSwitches.delete(key);

  if (pending === undefined) {
    if (
      input.reportedStatus !== 'rate_limited' ||
      input.row.machineId === null ||
      !isTeamAutomaticAccountSwitchingEnabled(ctx, input.row.teamId)
    ) {
      return null;
    }
    const vendor = accountVendorOfHarnessRuntime(input.row.runtime);
    if (vendor === null) return null;
    const machineRow = ctx.db
      .select()
      .from(machine)
      .where(and(eq(machine.id, input.row.machineId), eq(machine.teamId, input.row.teamId)))
      .get();
    const caps = parseStoredCapabilities(machineRow?.capabilities);
    const fromAccountId = resolveSessionFromAccountId(input.store, input.row.id, caps, vendor);
    pending = {
      sessionId: input.row.id,
      runEpoch: input.runEpoch,
      teamId: input.row.teamId,
      machineId: input.row.machineId,
      vendor,
      fromAccountId,
      baselineManualSelectionSeq: currentManualSelectionSeq(
        input.row.teamId,
        input.row.machineId,
        vendor,
      ),
      baselineSettingDisableSeq: currentSettingDisableSeq(input.row.teamId),
      resetsAt: null,
      errorPayload: { failure: 'rate_limited', reason: 'rate limited' },
    };
  }

  let currentRow = input.row;
  if (
    input.runtimeSessionId !== undefined &&
    input.runtimeSessionId !== currentRow.runtimeSessionId
  ) {
    ctx.db
      .update(session)
      .set({ runtimeSessionId: input.runtimeSessionId, updatedAt: nowMs() })
      .where(eq(session.id, currentRow.id))
      .run();
    currentRow = { ...currentRow, runtimeSessionId: input.runtimeSessionId };
  }

  const { vendor, fromAccountId, machineId, teamId } = pending;

  const abortOrBlock = async (
    state: 'aborted' | 'blocked',
    reason: AccountSwitchReason,
  ): Promise<{ kind: 'parked_rate_limited'; session: SessionRow }> => {
    try {
      await appendAccountSwitchStreamRecord(input.store, currentRow.id, input.runEpoch, {
        event: ACCOUNT_SWITCH_EVENT,
        state,
        vendor,
        fromAccountId,
        automatic: true,
        reason,
      });
    } catch (err) {
      ctx.logger?.warn({ err, sessionId: currentRow.id }, 'failed to append account_switch record');
    }
    publishTeamAccountSwitchEvent(ctx, {
      teamId,
      machineId,
      vendor,
      fromAccountId,
      state,
      automatic: true,
      sessionIds: [currentRow.id],
      reason,
    });
    const parked = parkSessionAsQuotaRateLimited({
      ctx,
      quotaDeps: input.quotaDeps,
      row: currentRow,
      resetsAt: pending.resetsAt,
      errorPayload: pending.errorPayload,
      recordFailure: input.recordFailure,
    });
    return { kind: 'parked_rate_limited', session: parked };
  };

  // 1. Abort if the owner disabled automatic switching meanwhile.
  if (
    !isTeamAutomaticAccountSwitchingEnabled(ctx, teamId) ||
    currentSettingDisableSeq(teamId) > pending.baselineSettingDisableSeq
  ) {
    return abortOrBlock('aborted', 'setting-disabled');
  }

  // 2. Abort if the owner manually changed the active account selection meanwhile.
  if (currentManualSelectionSeq(teamId, machineId, vendor) > pending.baselineManualSelectionSeq) {
    return abortOrBlock('aborted', 'owner-changed-selection');
  }

  const machineRow: MachineRow | undefined = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  const caps = parseStoredCapabilities(machineRow?.capabilities);
  const meta = input.store.readSessionMetadata(currentRow.id);
  const records = input.store.readAll(currentRow.id);

  // 3. Refuse when session uses a non-subscription credential or its history cannot move.
  const eligibility = evaluateSessionAccountSwitchEligibility(ctx, {
    row: currentRow,
    vendor,
    fromAccountId,
    capabilities: caps,
    meta,
    records,
  });
  if (!eligibility.ok) {
    return abortOrBlock('blocked', eligibility.reason);
  }

  if (!machineRow || !ctx.machineHub.isConnected(machineRow.id)) {
    return abortOrBlock('blocked', 'no-account');
  }

  // 4. Resolve next eligible account in owner's order (not paused, not in 5h cooldown, signed-in with quota).
  const now = nowMs();
  const vendorAccounts = caps?.accounts?.[vendor];
  const currentActiveEntry =
    vendorAccounts?.activeAccountId !== null &&
    vendorAccounts?.activeAccountId !== undefined &&
    vendorAccounts.activeAccountId !== fromAccountId
      ? vendorAccounts.accounts.find((a) => a.id === vendorAccounts.activeAccountId)
      : undefined;
  const nextAccount =
    currentActiveEntry !== undefined &&
    isRunnerVendorAccountEligible(currentActiveEntry, now, fromAccountId)
      ? currentActiveEntry
      : resolveNextRunnerVendorAccount(vendorAccounts, fromAccountId, now);

  if (nextAccount === null) {
    return abortOrBlock('blocked', 'no-account');
  }

  // 5. Put old account into 5h cooldown + limited, and activate the new account on runner and server.
  const retired = retireRunnerAccountOnQuota(ctx, {
    machineRow,
    caps,
    vendor,
    fromAccountId,
    nextAccount,
    resetsAt: pending.resetsAt,
    now,
  });
  if (!retired) {
    return abortOrBlock('blocked', 'no-account');
  }

  // 6. Restart and resume the rate-limited session (plus any idle/parked sibling sessions on fromAccountId).
  const restartSessionOnNewAccount = async (
    targetRow: SessionRow,
    settledEpoch: number,
  ): Promise<SessionRow> => {
    const priorMeta = input.store.readSessionMetadata(targetRow.id);
    const priorRecords = input.store.readAll(targetRow.id);
    const projectId = sessionProjectId(ctx, targetRow, priorMeta);
    const continuationPrompt = buildAccountSwitchContinuationPrompt(priorRecords, priorMeta);
    const nextEpoch = settledEpoch + 1;

    await appendAccountSwitchStreamRecord(input.store, targetRow.id, settledEpoch, {
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor,
      fromAccountId,
      toAccountId: nextAccount.id,
      automatic: true,
    });

    const updatedAt = nowMs();
    const committed = ctx.db.transaction(
      () => {
        ctx.db
          .update(session)
          .set({
            status: 'opening',
            runEpoch: nextEpoch,
            closedAt: null,
            updatedAt,
          })
          .where(eq(session.id, targetRow.id))
          .run();
        const epochRestart = resolveFollowupEpochRestartInTransaction(input.dispatchDeps, {
          sessionId: targetRow.id,
          fromEpoch: settledEpoch,
          nextEpoch,
        });
        const workerEventPlan = buildOarWorkerEventPlan(input.dispatchDeps, {
          sessionId: targetRow.id,
          runtime: targetRow.runtime,
          runEpoch: nextEpoch,
          clientMessageId:
            epochRestart?.clientMessageId ?? `oar-autoswitch-${targetRow.id}-${nextEpoch}`,
          prompt: epochRestart?.prompt ?? continuationPrompt,
          projectId,
          ...(typeof priorMeta?.model === 'string' ? { model: priorMeta.model } : {}),
          accountId: nextAccount.id,
          ...(epochRestart?.ship !== undefined ? { ship: epochRestart.ship } : {}),
        });
        return { epochRestart, workerEventPlan };
      },
      { behavior: 'immediate' },
    );
    emitFollowupEpochRestartUserEcho(input.dispatchDeps, {
      sessionId: targetRow.id,
      runEpoch: settledEpoch,
      restart: committed.epochRestart,
    });
    committed.workerEventPlan.recordMetadata();

    // Preserve the original task goal prompt in session metadata while updating accountId.
    if (priorMeta?.prompt !== undefined) {
      const latestMeta = input.store.readSessionMetadata(targetRow.id) ?? {};
      input.store.writeSessionMetadata(targetRow.id, {
        ...latestMeta,
        prompt: priorMeta.prompt,
        accountId: nextAccount.id,
      });
    }

    ctx.machineHub.sendToMachine(machineRow.id, committed.workerEventPlan.event);
    return (
      ctx.db.select().from(session).where(eq(session.id, targetRow.id)).get() ?? {
        ...targetRow,
        status: 'opening',
        runEpoch: nextEpoch,
        closedAt: null,
        updatedAt,
      }
    );
  };

  const restartedPrimary = await restartSessionOnNewAccount(currentRow, input.runEpoch);
  const movedSessionIds: string[] = [restartedPrimary.id];

  // Also restart-and-resume other settled (`warm_idle` / `rate_limited`) sessions on this runner+vendor+fromAccountId.
  const siblingRows = ctx.db
    .select()
    .from(session)
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.machineId, machineRow.id),
        eq(session.kind, 'worker'),
        eq(session.runtime, vendor as SessionRow['runtime']),
        inArray(session.status, ['warm_idle', 'rate_limited']),
      ),
    )
    .all();

  for (const sibling of siblingRows) {
    if (sibling.id === currentRow.id) continue;
    const siblingFrom = resolveSessionFromAccountId(input.store, sibling.id, caps, vendor);
    if (siblingFrom !== fromAccountId) continue;
    const siblingMeta = input.store.readSessionMetadata(sibling.id);
    const siblingRecords = input.store.readAll(sibling.id);
    const siblingElig = evaluateSessionAccountSwitchEligibility(ctx, {
      row: sibling,
      vendor,
      fromAccountId,
      capabilities: caps,
      meta: siblingMeta,
      records: siblingRecords,
    });
    if (!siblingElig.ok) continue;
    if (sibling.status === 'warm_idle') {
      ctx.machineHub.sendToMachine(machineRow.id, {
        type: 'oar.worker.dispose',
        sessionId: sibling.id,
        runEpoch: sibling.runEpoch,
      });
    } else if (sibling.status === 'rate_limited') {
      try {
        releaseOarQuotaWaitForHandoff(input.quotaDeps, sibling.id);
      } catch {}
    }
    const movedSibling = await restartSessionOnNewAccount(sibling, sibling.runEpoch);
    movedSessionIds.push(movedSibling.id);
  }

  const fromLabel =
    vendorAccounts?.accounts.find((a) => a.id === fromAccountId)?.label ?? fromAccountId;
  const toLabel = nextAccount.label || nextAccount.id;

  publishTeamAccountSwitchEvent(ctx, {
    teamId,
    machineId: machineRow.id,
    vendor,
    fromAccountId,
    toAccountId: nextAccount.id,
    state: 'switched',
    automatic: true,
    sessionIds: movedSessionIds,
  });

  try {
    writeCoordinatorAccountSwitchedNotice(ctx, {
      teamId,
      machineId: machineRow.id,
      machineName: machineRowDisplayName(machineRow),
      vendor,
      fromLabel,
      toLabel,
      automatic: true,
      moved: movedSessionIds.length,
    });
  } catch (err) {
    ctx.logger?.warn({ err, machineId: machineRow.id }, 'failed to write account_switched notice');
  }

  return { kind: 'switched', session: restartedPrimary };
}
