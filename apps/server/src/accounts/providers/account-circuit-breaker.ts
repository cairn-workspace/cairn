import {
  type AccountVendor,
  type MachineAccountEntry,
  parseStoredCapabilities,
  storesQuotaHoldsForVendor,
} from '@cairn/shared';
import { and, eq, notInArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, session } from '../../db/schema.js';
import { clearAccountModelIneligibility } from '../../machines/account-model-ineligibility.js';
import {
  pruneAccountRoutingCursors,
  resolveRoutingQuotaGroup,
} from '../../machines/account-pool-routing.js';
import {
  type AccountQuotaScope,
  isRunnerVendorAccountUsable,
} from '../../machines/runner-account-eligibility.js';
import type { OarStreamStore } from '../../runtime/oar/oar-stream-store.js';

export const MAX_ACCOUNT_SWITCHES_PER_TURN = 2;
export const VENDOR_CIRCUIT_BREAKER_WINDOW_MS = 30_000;
export const VENDOR_CIRCUIT_BREAKER_DISTINCT_ACCOUNTS = 2;

interface TurnAttemptState {
  readonly triedAccountIds: Set<string>;
  switchCount: number;
}

interface RateLimitHit {
  readonly accountId: string;
  readonly signature: string;
  readonly at: number;
}

interface BreakerBucket {
  hits: RateLimitHit[];
  openUntil: number;
}

const turnAttempts = new Map<string, TurnAttemptState>();
const vendorBreakers = new Map<string, BreakerBucket>();

function breakerKey(teamId: string, vendor: AccountVendor, quotaGroup: string): string {
  return `${teamId}:${vendor}:${quotaGroup}`;
}

const PERSONAL_ACCOUNT_QUOTA_TEXT_RE =
  /(?:individual|third[- ]party|personal|account|plan|weekly|daily|5h)\s+quota|quota\s+(?:reached|exhausted|exceeded|limit)|usage\s+limit|out\s+of\s+quota|hit\s+(?:your|the)\s+(?:usage\s+)?limit|upgrade\s+your\s+subscription/i;

function firstNonEmptyString(...values: readonly unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

export function isPersonalAccountQuotaPayload(errorPayload: unknown): boolean {
  if (typeof errorPayload === 'string') {
    return PERSONAL_ACCOUNT_QUOTA_TEXT_RE.test(errorPayload);
  }
  if (errorPayload === null || typeof errorPayload !== 'object' || Array.isArray(errorPayload)) {
    return false;
  }
  const rec = errorPayload as Record<string, unknown>;
  const outcome =
    rec.outcome !== null && typeof rec.outcome === 'object' && !Array.isArray(rec.outcome)
      ? (rec.outcome as Record<string, unknown>)
      : null;
  if (
    rec.failure === 'quota' ||
    rec.code === 'quota' ||
    outcome?.failure === 'quota' ||
    outcome?.code === 'quota'
  ) {
    return true;
  }
  const text = [rec.reason, rec.message, rec.error]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .join('\n');
  return text !== '' && PERSONAL_ACCOUNT_QUOTA_TEXT_RE.test(text);
}

export function normalizeRateLimitSignature(errorPayload: unknown): string {
  if (typeof errorPayload === 'string') {
    return errorPayload.trim().toLowerCase().slice(0, 120) || 'rate_limit';
  }
  if (errorPayload !== null && typeof errorPayload === 'object' && !Array.isArray(errorPayload)) {
    const rec = errorPayload as Record<string, unknown>;
    const outcome =
      rec.outcome !== null && typeof rec.outcome === 'object' && !Array.isArray(rec.outcome)
        ? (rec.outcome as Record<string, unknown>)
        : null;
    const code = firstNonEmptyString(
      rec.code,
      rec.failure,
      outcome?.code,
      outcome?.failure,
      typeof rec.outcome === 'string' ? rec.outcome : undefined,
    );
    const message = firstNonEmptyString(rec.message, rec.reason, rec.error);
    const combined = `${code}:${message}`.trim().toLowerCase().slice(0, 120);
    if (combined !== ':') return combined;
  }
  return 'rate_limit';
}

export function recordTurnAccountFailure(
  turnKey: string,
  accountId: string,
): {
  readonly triedAccountIds: ReadonlySet<string>;
  readonly switchCount: number;
  readonly capReached: boolean;
} {
  let state = turnAttempts.get(turnKey);
  if (state === undefined) {
    state = { triedAccountIds: new Set<string>(), switchCount: 0 };
    turnAttempts.set(turnKey, state);
  }
  state.triedAccountIds.add(accountId);
  return {
    triedAccountIds: new Set(state.triedAccountIds),
    switchCount: state.switchCount,
    capReached: state.switchCount >= MAX_ACCOUNT_SWITCHES_PER_TURN,
  };
}

export function recordTurnAccountSwitchCommit(turnKey: string, toAccountId: string): number {
  let state = turnAttempts.get(turnKey);
  if (state === undefined) {
    state = { triedAccountIds: new Set<string>(), switchCount: 0 };
    turnAttempts.set(turnKey, state);
  }
  state.switchCount += 1;
  state.triedAccountIds.add(toAccountId);
  return state.switchCount;
}

export function recordVendorRateLimitFailure(input: {
  readonly teamId: string;
  readonly vendor: AccountVendor;
  readonly model?: string | undefined;
  readonly accountId: string;
  readonly errorPayload: unknown;
  readonly now: number;
}): { readonly tripped: boolean; readonly openUntil: number | null } {
  if (
    !storesQuotaHoldsForVendor(input.vendor) ||
    isPersonalAccountQuotaPayload(input.errorPayload)
  ) {
    return { tripped: false, openUntil: null };
  }
  const quotaGroup = resolveRoutingQuotaGroup(input.vendor, input.model);
  const key = breakerKey(input.teamId, input.vendor, quotaGroup);
  const signature = normalizeRateLimitSignature(input.errorPayload);
  const cutoff = input.now - VENDOR_CIRCUIT_BREAKER_WINDOW_MS;
  let bucket = vendorBreakers.get(key);
  if (bucket === undefined) {
    bucket = { hits: [], openUntil: 0 };
    vendorBreakers.set(key, bucket);
  }
  bucket.hits = bucket.hits.filter((h) => h.at > cutoff);
  bucket.hits.push({ accountId: input.accountId, signature, at: input.now });

  const distinctAccounts = new Set<string>();
  for (const hit of bucket.hits) {
    if (hit.signature === signature) {
      distinctAccounts.add(hit.accountId);
    }
  }
  if (distinctAccounts.size >= VENDOR_CIRCUIT_BREAKER_DISTINCT_ACCOUNTS) {
    bucket.openUntil = Math.max(bucket.openUntil, input.now + VENDOR_CIRCUIT_BREAKER_WINDOW_MS);
    return { tripped: true, openUntil: bucket.openUntil };
  }
  if (bucket.openUntil > input.now) {
    return { tripped: true, openUntil: bucket.openUntil };
  }
  return { tripped: false, openUntil: null };
}

export function vendorCircuitBreakerOpenUntil(input: {
  readonly teamId: string;
  readonly vendor: AccountVendor;
  readonly model?: string | undefined;
  readonly now: number;
}): number | null {
  if (!storesQuotaHoldsForVendor(input.vendor)) return null;
  const quotaGroup = resolveRoutingQuotaGroup(input.vendor, input.model);
  const bucket = vendorBreakers.get(breakerKey(input.teamId, input.vendor, quotaGroup));
  if (bucket === undefined || bucket.openUntil <= input.now) return null;
  return bucket.openUntil;
}

export type SwitchCasValidationResult =
  | { readonly ok: true; readonly account: MachineAccountEntry }
  | {
      readonly ok: false;
      readonly reason:
        | 'setting-disabled'
        | 'owner-changed-selection'
        | 'account-removed'
        | 'account-paused'
        | 'account-unavailable'
        | 'account-unusable';
    };

export function revalidateSwitchDestination(input: {
  readonly db: Db;
  readonly machineId: string;
  readonly vendor: AccountVendor;
  readonly accountId: string;
  readonly now: number;
  readonly scope: AccountQuotaScope;
  readonly isAutomaticSwitchingEnabled: boolean;
  readonly baselineSettingDisableSeq: number;
  readonly currentSettingDisableSeq: number;
  readonly baselineManualSelectionSeq: number;
  readonly currentManualSelectionSeq: number;
}): SwitchCasValidationResult {
  if (
    !input.isAutomaticSwitchingEnabled ||
    input.currentSettingDisableSeq > input.baselineSettingDisableSeq
  ) {
    return { ok: false, reason: 'setting-disabled' };
  }
  if (input.currentManualSelectionSeq > input.baselineManualSelectionSeq) {
    return { ok: false, reason: 'owner-changed-selection' };
  }
  const latestRow = input.db
    .select({ capabilities: machine.capabilities })
    .from(machine)
    .where(eq(machine.id, input.machineId))
    .get();
  const latestPool = parseStoredCapabilities(latestRow?.capabilities)?.accounts?.[input.vendor];
  const latestEntry = latestPool?.accounts.find((entry) => entry.id === input.accountId);
  if (latestEntry === undefined) {
    return { ok: false, reason: 'account-removed' };
  }
  if (latestEntry.paused) {
    return { ok: false, reason: 'account-paused' };
  }
  if (
    latestEntry.state === 'suspended' ||
    latestEntry.state === 'expired' ||
    latestEntry.state === 'signed-out'
  ) {
    return { ok: false, reason: 'account-unavailable' };
  }
  if (!isRunnerVendorAccountUsable(latestEntry, input.now, input.scope)) {
    return { ok: false, reason: 'account-unusable' };
  }
  return { ok: true, account: latestEntry };
}

export function cleanupRemovedAccountRoutingState(input: {
  readonly db: Db;
  readonly store?: Pick<OarStreamStore, 'readSessionMetadata' | 'writeSessionMetadata'> | undefined;
  readonly teamId: string;
  readonly machineId: string;
  readonly vendor: AccountVendor;
  readonly accountId: string;
}): number {
  pruneAccountRoutingCursors(input.machineId, input.vendor, input.accountId);
  clearAccountModelIneligibility({
    machineId: input.machineId,
    vendor: input.vendor,
    accountId: input.accountId,
  });
  if (input.store === undefined) return 0;
  const rows = input.db
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.teamId, input.teamId),
        eq(session.machineId, input.machineId),
        notInArray(session.status, ['disposed']),
      ),
    )
    .all();
  let cleared = 0;
  for (const row of rows) {
    const meta = input.store.readSessionMetadata(row.id);
    if (meta === null || meta.accountId !== input.accountId) continue;
    const { accountId: _stale, ...rest } = meta;
    input.store.writeSessionMetadata(row.id, rest);
    cleared += 1;
  }
  return cleared;
}

const manualSelectionSeqByScope = new Map<string, number>();
const settingDisableSeqByTeam = new Map<string, number>();

function selectionScopeKey(teamId: string, machineId: string, vendor: AccountVendor): string {
  return `${teamId}:${machineId}:${vendor}`;
}

export function currentManualSelectionSeq(
  teamId: string,
  machineId: string,
  vendor: AccountVendor,
): number {
  return manualSelectionSeqByScope.get(selectionScopeKey(teamId, machineId, vendor)) ?? 0;
}

export function currentSettingDisableSeq(teamId: string): number {
  return settingDisableSeqByTeam.get(teamId) ?? 0;
}

export function noteManualAccountSelection(
  teamId: string,
  machineId: string,
  vendor: AccountVendor,
): void {
  const key = selectionScopeKey(teamId, machineId, vendor);
  manualSelectionSeqByScope.set(key, (manualSelectionSeqByScope.get(key) ?? 0) + 1);
}

export function noteAutomaticSwitchingDisabled(teamId: string): void {
  settingDisableSeqByTeam.set(teamId, (settingDisableSeqByTeam.get(teamId) ?? 0) + 1);
}
