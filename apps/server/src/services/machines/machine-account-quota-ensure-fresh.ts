import { parseStoredCapabilities } from '@cairn/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { machine } from '../../db/schema.js';
import { isServerHostMachineId } from './server-host-accounts-types.js';

export type EnsureFreshQuotaTrigger =
  'panel_open' | 'workbench_visible' | 'tray_open' | 'manual_refresh';

export interface EnsureFreshAntigravityQuotaInput {
  readonly teamId: string;
  readonly machineIds?: readonly string[] | undefined;
  readonly trigger?: EnsureFreshQuotaTrigger | undefined;
}

export interface EnsureFreshAntigravityQuotaResult {
  readonly ok: true;
  readonly dispatched: number;
  readonly machineIds: string[];
}

const MAX_ENSURE_FRESH_TARGETS = 32;

function hasAntigravityAccounts(
  capabilities: Parameters<typeof parseStoredCapabilities>[0],
): boolean {
  const accounts = parseStoredCapabilities(capabilities)?.accounts?.antigravity?.accounts;
  return Array.isArray(accounts) && accounts.length > 0;
}

/**
 * Fire-and-forget fan-out to connected runners asking them to refresh Antigravity usage via the
 * runner's gated EventQuotaRefresher. Never waits for a probe and never forces periodic polling:
 * offline, retired and server-host machines are skipped, and cached rows keep rendering immediately.
 */
export function ensureFreshAntigravityQuota(
  ctx: AppContext,
  input: EnsureFreshAntigravityQuotaInput,
): EnsureFreshAntigravityQuotaResult {
  if (input.machineIds !== undefined && input.machineIds.length === 0) {
    return { ok: true, dispatched: 0, machineIds: [] };
  }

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
    if (input.machineIds === undefined && !hasAntigravityAccounts(row.capabilities)) {
      continue;
    }
    candidates.push(row.id);
  }

  const trigger = input.trigger ?? 'panel_open';
  const machineIds = candidates.filter((machineId) =>
    ctx.machineHub.sendToMachine(machineId, {
      type: 'machine.account.ensure_quota_fresh',
      vendor: 'antigravity',
      trigger,
    }),
  );

  return { ok: true, dispatched: machineIds.length, machineIds };
}
