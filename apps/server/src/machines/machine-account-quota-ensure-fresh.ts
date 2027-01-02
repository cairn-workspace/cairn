import {
  type AccountVendor,
  type MachineStreamEvent,
  parseStoredCapabilities,
  quotaWindowMetersModel,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { machine } from '../db/schema.js';
import type { Db } from '../db/types.js';
import { isServerHostMachineId } from './server-host-accounts-types.js';

export type EnsureFreshQuotaTrigger =
  'panel_open' | 'workbench_visible' | 'tray_open' | 'manual_refresh';

export interface EnsureFreshAntigravityQuotaInput {
  readonly teamId: string;
  readonly machineIds?: readonly string[] | undefined;
  readonly accountIds?: readonly string[] | undefined;
  readonly vendor?: 'antigravity' | 'doubao' | undefined;
  readonly trigger?: EnsureFreshQuotaTrigger | undefined;
}

export interface EnsureFreshAntigravityQuotaResult {
  readonly ok: true;
  readonly dispatched: number;
  readonly machineIds: string[];
}

const MAX_ENSURE_FRESH_TARGETS = 32;
const MAX_ACCOUNT_IDS_PER_FRAME = 64;
const PRE_PARK_PROBE_MIN_INTERVAL_MS = 60_000;
const preParkProbeLastAtByKey = new Map<string, number>();

function hasVendorAccounts(
  capabilities: Parameters<typeof parseStoredCapabilities>[0],
  vendor: 'antigravity' | 'doubao',
): boolean {
  const accounts = parseStoredCapabilities(capabilities)?.accounts?.[vendor]?.accounts;
  return Array.isArray(accounts) && accounts.length > 0;
}

function hasTargetVendorAccounts(
  capabilities: Parameters<typeof parseStoredCapabilities>[0],
  vendor: 'antigravity' | 'doubao' | undefined,
): boolean {
  if (vendor !== undefined) return hasVendorAccounts(capabilities, vendor);
  return (
    hasVendorAccounts(capabilities, 'antigravity') || hasVendorAccounts(capabilities, 'doubao')
  );
}

/**
 * Fire-and-forget fan-out to connected runners asking them to refresh Antigravity or Doubao usage via
 * the runner's gated EventQuotaRefresher. Never waits for a probe and never forces periodic polling:
 * offline, retired and server-host machines are skipped, and cached rows keep rendering immediately.
 * An omitted `vendor` omits `vendor` on the wire frame so the runner fans out to both vendors; pre-park
 * callers pass `vendor: 'antigravity'` explicitly to stay Antigravity-only.
 */
/**
 * Narrow injected ports for quota ensure fan-out. Declared locally instead of referencing
 * `context.ts` (`AppContext`): `context.ts` is the server composition root that transitively
 * imports `worker-dispatch-core.ts`, which imports the pre-park probe at runtime. Even
 * `import type` adds a dependency-cruiser edge, so referencing `AppContext` closes a cycle.
 */
export interface QuotaEnsureHub {
  isConnected(machineId: string): boolean;
  sendToMachine(machineId: string, ev: MachineStreamEvent): boolean;
}

export interface QuotaEnsureContext {
  readonly db: Db;
  readonly machineHub: QuotaEnsureHub;
}

export function ensureFreshAntigravityQuota(
  ctx: QuotaEnsureContext,
  input: EnsureFreshAntigravityQuotaInput,
): EnsureFreshAntigravityQuotaResult {
  if (input.machineIds !== undefined && input.machineIds.length === 0) {
    return { ok: true, dispatched: 0, machineIds: [] };
  }
  if (input.accountIds !== undefined && input.accountIds.length === 0) {
    return { ok: true, dispatched: 0, machineIds: [] };
  }
  const accountIds =
    input.accountIds !== undefined
      ? [...new Set(input.accountIds)].slice(0, MAX_ACCOUNT_IDS_PER_FRAME)
      : undefined;

  const conditions = [eq(machine.teamId, input.teamId), isNull(machine.retiredAt)];
  if (input.machineIds !== undefined) {
    const uniqueIds = [...new Set(input.machineIds)].slice(0, MAX_ENSURE_FRESH_TARGETS);
    conditions.push(inArray(machine.id, uniqueIds));
  }

  const rows = ctx.db
    .select({ id: machine.id, capabilities: machine.capabilities })
    .from(machine)
    .where(and(...conditions))
    .all();

  const candidates: string[] = [];
  for (const row of rows) {
    if (candidates.length >= MAX_ENSURE_FRESH_TARGETS) break;
    if (isServerHostMachineId(row.id)) continue;
    if (!ctx.machineHub.isConnected(row.id)) continue;
    if (
      input.machineIds === undefined &&
      !hasTargetVendorAccounts(row.capabilities, input.vendor)
    ) {
      continue;
    }
    candidates.push(row.id);
  }

  const trigger = input.trigger ?? 'panel_open';
  const machineIds = candidates.filter((machineId) =>
    ctx.machineHub.sendToMachine(machineId, {
      type: 'machine.account.ensure_quota_fresh',
      ...(input.vendor !== undefined ? { vendor: input.vendor } : {}),
      trigger,
      ...(accountIds !== undefined ? { accountIds } : {}),
    }),
  );

  return { ok: true, dispatched: machineIds.length, machineIds };
}

const READING_MAX_AGE_MS = 60_000;
/** An Antigravity reading starts its CLI and takes about 15 seconds; the runner reads four at a time. */
const READING_TIMEOUT_MS = 45_000;
const READING_START_TIMEOUT_MS = 5_000;
const READING_POLL_MS = 200;

/**
 * Asks for new readings of the accounts whose stored one is older than a minute, all at once. The returned
 * function waits for one of them: until the runner stored it, reported that the read failed, or did not start.
 */
export function renewAccountReadings(
  ctx: QuotaEnsureContext,
  input: {
    readonly teamId: string;
    readonly machineId: string;
    readonly vendor: AccountVendor;
    readonly accountIds: readonly string[];
  },
): (accountId: string) => Promise<void> {
  const settled = async () => {};
  if (input.vendor !== 'antigravity') return settled;
  const stored = () => {
    const row = ctx.db
      .select({ capabilities: machine.capabilities })
      .from(machine)
      .where(and(eq(machine.id, input.machineId), eq(machine.teamId, input.teamId)))
      .get();
    const accounts = parseStoredCapabilities(row?.capabilities)?.accounts?.antigravity?.accounts;
    return new Map(accounts?.map((entry) => [entry.id, entry]));
  };
  const askedAt = Date.now();
  const before = stored();
  const stale = input.accountIds.filter(
    (id) => askedAt - (before.get(id)?.usage?.updatedAt ?? 0) >= READING_MAX_AGE_MS,
  );
  const sent = ensureFreshAntigravityQuota(ctx, {
    teamId: input.teamId,
    machineIds: [input.machineId],
    accountIds: stale,
    vendor: 'antigravity',
    trigger: 'manual_refresh',
  });
  if (sent.dispatched === 0) return settled;
  return async (accountId) => {
    if (!stale.includes(accountId)) return;
    const old = before.get(accountId);
    while (Date.now() - askedAt < READING_TIMEOUT_MS) {
      const entry = stored().get(accountId);
      if ((entry?.usage?.updatedAt ?? 0) > (old?.usage?.updatedAt ?? 0)) return;
      const sync = entry?.quotaSync;
      const tried = (sync?.lastAttemptAt ?? 0) > (old?.quotaSync?.lastAttemptAt ?? 0);
      if (tried && sync?.refreshing !== true) return;
      if (!tried && !sync?.refreshing && Date.now() - askedAt >= READING_START_TIMEOUT_MS) return;
      await new Promise((resolve) => setTimeout(resolve, READING_POLL_MS));
    }
  };
}

const WAITING_READING_MAX_AGE_MS = 10 * 60_000;
const WAITING_READ_GAP_MS = 60_000;
const waitingReadAtByTeam = new Map<string, number>();

/**
 * A provider may give quota back before the time it announced. Runners read Codex and Claude quota by
 * themselves and Antigravity quota only when asked, so work that waits for it asks here: one account
 * a minute, the one read longest ago, each at most every ten minutes.
 */
export function readQuotaWhileWaiting(
  ctx: QuotaEnsureContext,
  teamId: string,
  now: number = Date.now(),
): void {
  if (now - (waitingReadAtByTeam.get(teamId) ?? 0) < WAITING_READ_GAP_MS) return;
  const due = ctx.db
    .select({ id: machine.id, capabilities: machine.capabilities })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all()
    .filter((row) => !isServerHostMachineId(row.id) && ctx.machineHub.isConnected(row.id))
    .flatMap((row) =>
      (parseStoredCapabilities(row.capabilities)?.accounts?.antigravity?.accounts ?? [])
        .filter((entry) => entry.state === 'signed-in' || entry.state === 'limited')
        .map((entry) => ({
          machineId: row.id,
          accountId: entry.id,
          readAt: Math.max(entry.usage?.updatedAt ?? 0, entry.quotaSync?.lastAttemptAt ?? 0),
        })),
    )
    .filter(({ readAt }) => now - readAt >= WAITING_READING_MAX_AGE_MS)
    .sort((left, right) => left.readAt - right.readAt)[0];
  if (due === undefined) return;
  waitingReadAtByTeam.set(teamId, now);
  ensureFreshAntigravityQuota(ctx, {
    teamId,
    machineIds: [due.machineId],
    accountIds: [due.accountId],
    vendor: 'antigravity',
    trigger: 'manual_refresh',
  });
}

interface PreParkQuotaProbeResult {
  readonly dispatched: boolean;
  readonly reason?: 'coalesced' | 'no_candidate' | 'not_sent';
  readonly machineId?: string;
  readonly accountId?: string;
}

type QuotaWindowLike = NonNullable<
  NonNullable<
    NonNullable<NonNullable<ReturnType<typeof parseStoredCapabilities>>['accounts']>['antigravity']
  >['accounts']
>[number]['usage'] extends infer U
  ? U extends { windows: (infer W)[] }
    ? W
    : never
  : never;

function scopedResetScore(windows: readonly QuotaWindowLike[], model: string | undefined): number {
  let best = Number.POSITIVE_INFINITY;
  for (const w of windows) {
    if (!quotaWindowMetersModel('antigravity', w, model)) continue;
    if (w.resetsAt === undefined) continue;
    const ms = Date.parse(w.resetsAt);
    if (Number.isFinite(ms) && ms < best) best = ms;
  }
  return best;
}

/**
 * Pre-park narrow probe for initial task dispatch: only fires when a new task's initial target
 * selection already came back rate_limited. Picks the single signed-in/limited candidate whose
 * earliest scoped reset is closest or already past, coalesces per (teamId, model) for 60s, and sends
 * one account-scoped ensure frame without blocking dispatch. The runner's own 10m cooldown, 429
 * backoff and machine concurrency cap still apply on top.
 */
export function schedulePreParkAntigravityQuotaProbe(
  deps: QuotaEnsureContext,
  input: { readonly teamId: string; readonly model?: string | undefined; readonly now?: number },
): PreParkQuotaProbeResult {
  const now = input.now ?? Date.now();
  const key = `${input.teamId}\u0000${input.model ?? ''}`;
  if (preParkProbeLastAtByKey.size > 512) {
    for (const [k, at] of preParkProbeLastAtByKey) {
      if (now - at >= PRE_PARK_PROBE_MIN_INTERVAL_MS * 10) preParkProbeLastAtByKey.delete(k);
    }
  }
  const lastAt = preParkProbeLastAtByKey.get(key);
  if (lastAt !== undefined && now - lastAt < PRE_PARK_PROBE_MIN_INTERVAL_MS) {
    return { dispatched: false, reason: 'coalesced' };
  }
  preParkProbeLastAtByKey.set(key, now);

  const rows = deps.db
    .select({ id: machine.id, capabilities: machine.capabilities })
    .from(machine)
    .where(and(eq(machine.teamId, input.teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.id))
    .all();

  let best:
    | { machineId: string; accountId: string; resetScore: number; activeRank: number }
    | undefined;
  for (const row of rows) {
    if (isServerHostMachineId(row.id) || !deps.machineHub.isConnected(row.id)) continue;
    const vendorAccounts = parseStoredCapabilities(row.capabilities)?.accounts?.antigravity;
    for (const entry of vendorAccounts?.accounts ?? []) {
      if (entry.paused || (entry.state !== 'signed-in' && entry.state !== 'limited')) continue;
      const candidate = {
        machineId: row.id,
        accountId: entry.id,
        resetScore: scopedResetScore(entry.usage?.windows ?? [], input.model),
        activeRank: entry.id === vendorAccounts?.activeAccountId ? 0 : 1,
      };
      if (
        best === undefined ||
        candidate.resetScore < best.resetScore ||
        (candidate.resetScore === best.resetScore && candidate.activeRank < best.activeRank)
      ) {
        best = candidate;
      }
    }
  }

  if (best === undefined) return { dispatched: false, reason: 'no_candidate' };
  const sent = ensureFreshAntigravityQuota(deps, {
    teamId: input.teamId,
    machineIds: [best.machineId],
    accountIds: [best.accountId],
    vendor: 'antigravity',
    trigger: 'manual_refresh',
  });
  return sent.dispatched > 0
    ? { dispatched: true, machineId: best.machineId, accountId: best.accountId }
    : { dispatched: false, reason: 'not_sent' };
}
