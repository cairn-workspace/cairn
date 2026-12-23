import type {
  MachineCleanupGroupId,
  MachineDiskCleanupResponse,
  MachineDiskCleanupResult,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { type RunnerReplyHub, requestRunnerReply } from './runner-replies.js';

const DISK_CLEANUP_TIMEOUT_MS = 120_000;

export async function requestMachineDiskCleanup(
  deps: { db: Db; machineHub: RunnerReplyHub },
  teamId: string,
  machineId: string,
  groups: readonly MachineCleanupGroupId[],
  timeoutMs = DISK_CLEANUP_TIMEOUT_MS,
): Promise<MachineDiskCleanupResponse> {
  const row = deps.db
    .select({ id: machine.id, teamId: machine.teamId, retiredAt: machine.retiredAt })
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (!row) throw notFound(`machine ${machineId}`);

  const uniqueGroups = [...new Set(groups)];
  const outcome = await requestRunnerReply<MachineDiskCleanupResult, { status: 'timeout' }>(
    deps.machineHub,
    row.id,
    'disk-cleanup',
    { type: 'machine.disk.cleanup', groups: uniqueGroups },
    { ms: timeoutMs, outcome: { status: 'timeout' } },
  );

  if (outcome.status === 'cleaned') {
    return { freedMb: outcome.freedMb };
  }
  if (outcome.status === 'offline') {
    throw new HttpError(409, 'Machine is offline');
  }
  if (outcome.status === 'timeout') {
    throw new HttpError(504, 'Timed out waiting for machine to run disk cleanup');
  }
  throw new HttpError(500, outcome.error);
}
