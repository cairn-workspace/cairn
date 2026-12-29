import {
  type MachineStreamEvent,
  parseStoredCapabilities,
  quotaWindowMetersModel,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { machine } from '../../db/schema.js';
import type { Db } from '../../db/types.js';
import { isServerHostMachineId } from './server-host-accounts-types.js';

export type EnsureFreshQuotaTrigger =
  'panel_open' | 'workbench_visible' | 'tray_open' | 'manual_refresh';

export type EnsureFreshQuotaVendor = 'antigravity' | 'doubao';

export interface EnsureFreshAntigravityQuotaInput {
  readonly teamId: string;
  readonly vendor?: EnsureFreshQuotaVendor | undefined;
  readonly machineIds?: readonly string[] | undefined;
  readonly accountIds?: readonly string[] | undefined;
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
  vendor: EnsureFreshQuotaVendor,
): boolean {
  const accounts = parseStoredCapabilities(capabilities)?.accounts?.[vendor]?.accounts;
  return Array.isArray(accounts) && accounts.length > 0;
}

/**
 * Fire-and-forget fan-out to connected runners asking them to refresh Antigravity usage via the
 * runner's gated EventQuotaRefresher. Never waits for a probe and never forces periodic polling:
 * offline, retired and server-host machines are skipped, and cached rows keep rendering immediately.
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

  const trigger = input.trigger ?? 'panel_open';
  const machineIds: string[] = [];
  for (const row of rows) {
    if (machineIds.length >= MAX_ENSURE_FRESH_TARGETS) break;
    if (isServerHostMachineId(row.id)) continue;
    if (!ctx.machineHub.isConnected(row.id)) continue;
    const vendorsToSend: EnsureFreshQuotaVendor[] = [];
    if (input.vendor !== undefined) {
      if (input.machineIds !== undefined || hasVendorAccounts(row.capabilities, input.vendor)) {
        vendorsToSend.push(input.vendor);
      }
    } else {
      const hasAgy = hasVendorAccounts(row.capabilities, 'antigravity');
      const hasDoubao = hasVendorAccounts(row.capabilities, 'doubao');
      if (hasAgy) vendorsToSend.push('antigravity');
      if (hasDoubao) vendorsToSend.push('doubao');
      if (input.machineIds !== undefined && vendorsToSend.length === 0) {
        vendorsToSend.push('antigravity');
      }
    }
    if (vendorsToSend.length === 0) continue;
    let sentAny = false;
    for (const vendor of vendorsToSend) {
      const sent = ctx.machineHub.sendToMachine(row.id, {
        type: 'machine.account.ensure_quota_fresh',
        vendor,
        trigger,
        ...(accountIds !== undefined ? { accountIds } : {}),
      });
      if (sent) sentAny = true;
    }
    if (sentAny) machineIds.push(row.id);
  }

  return { ok: true, dispatched: machineIds.length, machineIds };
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
    trigger: 'manual_refresh',
  });
  return sent.dispatched > 0
    ? { dispatched: true, machineId: best.machineId, accountId: best.accountId }
    : { dispatched: false, reason: 'not_sent' };
}
