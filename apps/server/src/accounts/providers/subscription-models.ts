import {
  type AccountVendor,
  type MachineModelCheckResult,
  MODEL_CHECK_MIN_RUNNER_PROTOCOL,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type ProviderTestResult,
  parseStoredCapabilities,
  runnerProtocolOf,
  runnerRunsVendor,
  turnErrorKind,
} from '@cairn/shared';
import { machineDisplayName } from '@cairn/shared/machine-display-name';
import type { Db } from '../../db/client.js';
import { type RunnerReplyHub, requestRunnerReply } from '../../machines/runner-replies.js';
import { coordinatorHarnessForVendor } from '../../services/coordinator/host-runtime-block.js';
import { listActiveTeamMachines } from './providers.js';

const MODEL_CHECK_REPLY_MS = 120_000;

type CheckOutcome = MachineModelCheckResult | { status: 'offline' } | { status: 'unanswered' };

function runsOnRunners(vendor: AccountVendor): boolean {
  return (OAR_RUNNER_ACCOUNT_VENDORS as readonly string[]).includes(vendor);
}

function checkRunner(db: Db, teamId: string, vendor: AccountVendor, hub: RunnerReplyHub) {
  const candidates = listActiveTeamMachines(db, teamId).flatMap((row) => {
    const capabilities = parseStoredCapabilities(row.capabilities);
    if (capabilities == null || !runnerRunsVendor(capabilities, vendor)) return [];
    const slot = capabilities.accounts?.[vendor];
    const signedIn = (slot?.accounts ?? []).filter(
      (account) =>
        !account.paused && (account.state === 'signed-in' || account.state === 'limited'),
    );
    const account =
      signedIn.find((entry) => entry.id === slot?.activeAccountId && entry.state === 'signed-in') ??
      signedIn.find((entry) => entry.state === 'signed-in') ??
      signedIn[0];
    if (account === undefined) return [];
    return [
      {
        row,
        account,
        online: hub.connectionId(row.id) !== undefined,
        current: runnerProtocolOf(capabilities) >= MODEL_CHECK_MIN_RUNNER_PROTOCOL,
      },
    ];
  });
  const rank = (entry: (typeof candidates)[number]) =>
    (entry.online ? 0 : 4) +
    (entry.current ? 0 : 2) +
    (entry.account.state === 'signed-in' ? 0 : 1);
  return candidates.sort((a, b) => rank(a) - rank(b))[0];
}

function testResult(
  status: ProviderTestResult['status'],
  failure: ProviderTestResult['failure'],
  detail: string | null,
  latencyMs: number | null,
): ProviderTestResult {
  return { status, reason: detail, failure, httpStatus: null, detail, latencyMs };
}

export interface CoordinatorReadiness {
  checkReadiness(input: {
    readonly teamId: string;
    readonly runtime: NonNullable<ReturnType<typeof coordinatorHarnessForVendor>>['runtime'];
    readonly provider: string;
    readonly model: string;
  }): Promise<void>;
}

export async function testSubscriptionModel(
  ctx: { db: Db; machineHub: RunnerReplyHub; coordinator?: CoordinatorReadiness | undefined },
  teamId: string,
  vendor: AccountVendor,
  model: string,
): Promise<ProviderTestResult> {
  const answered = await testOnRunner(ctx, teamId, vendor, model);
  const harness = coordinatorHarnessForVendor(ctx.db, teamId, vendor);
  if (answered.status !== 'ok' || harness === null || ctx.coordinator === undefined) {
    return answered;
  }
  try {
    await ctx.coordinator.checkReadiness({ teamId, ...harness, model });
    return answered;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const failure = turnErrorKind(detail) === 'mcp-startup' ? 'tools' : 'upstream';
    return testResult('failed', failure, detail, answered.latencyMs);
  }
}

async function testOnRunner(
  ctx: { db: Db; machineHub: RunnerReplyHub },
  teamId: string,
  vendor: AccountVendor,
  model: string,
): Promise<ProviderTestResult> {
  if (!runsOnRunners(vendor)) {
    return testResult('failed', 'invalid', `${vendor} models run on the server`, null);
  }
  const runner = checkRunner(ctx.db, teamId, vendor, ctx.machineHub);
  if (runner === undefined) {
    return testResult('failed', 'auth', `no runner is signed in to ${vendor}`, null);
  }
  const name = machineDisplayName(runner.row);
  if (!runner.online) return testResult('failed', 'network', `${name} is offline`, null);
  if (!runner.current) {
    return testResult('failed', 'network', `update Cairn on ${name} to test models`, null);
  }
  const outcome = await requestRunnerReply<MachineModelCheckResult, { status: 'unanswered' }>(
    ctx.machineHub,
    runner.row.id,
    'model-check',
    { type: 'machine.model.check', vendor, model, accountId: runner.account.id },
    { ms: MODEL_CHECK_REPLY_MS, outcome: { status: 'unanswered' } },
  );
  return checkOutcomeResult(outcome, name);
}

function checkOutcomeResult(outcome: CheckOutcome, runnerName: string): ProviderTestResult {
  switch (outcome.status) {
    case 'ok':
      return testResult('ok', null, null, outcome.latencyMs);
    case 'failed':
      return testResult('failed', outcome.failure, outcome.detail, outcome.latencyMs);
    case 'offline':
      return testResult('failed', 'network', `${runnerName} went offline`, null);
    case 'unanswered':
      return testResult('failed', 'timeout', `${runnerName} did not answer`, null);
  }
}
