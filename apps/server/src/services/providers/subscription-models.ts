import {
  type AccountVendor,
  type MachineModelCheckResult,
  MODEL_CHECK_MIN_RUNNER_PROTOCOL,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type ProviderTestResult,
  parseStoredCapabilities,
  runnerProtocolOf,
  runnerRunsVendor,
  type SubscriptionModelsRecord,
  type UpstreamModelsResult,
} from '@cairn/shared';
import { machineDisplayName } from '@cairn/shared/machine-display-name';
import type { Db } from '../../db/client.js';
import { type RunnerReplyHub, requestRunnerReply } from '../machines/runner-replies.js';
import {
  listActiveTeamMachines,
  listVendorModelSources,
  readSubscriptionModels,
} from './providers.js';

const MODEL_CHECK_REPLY_MS = 120_000;

type CheckOutcome = MachineModelCheckResult | { status: 'offline' } | { status: 'unanswered' };

function runsOnRunners(vendor: AccountVendor): boolean {
  return (OAR_RUNNER_ACCOUNT_VENDORS as readonly string[]).includes(vendor);
}

function discoveredModels(db: Db, teamId: string, vendor: AccountVendor) {
  const catalog = new Map<string, { id: string; name: string }>();
  const hosts = new Set<string>();
  for (const listed of listVendorModelSources({ db }, teamId, { subscriptionModels: {} })) {
    if (listed.vendor !== vendor) continue;
    for (const model of listed.source.models) {
      if (!catalog.has(model.id)) catalog.set(model.id, { id: model.id, name: model.name });
    }
    if (listed.source.models.length > 0) hosts.add(listed.source.hostname);
  }
  return { catalog, hosts: [...hosts] };
}

export function subscriptionModelsRecord(
  db: Db,
  teamId: string,
  vendor: AccountVendor,
): SubscriptionModelsRecord {
  const { catalog, hosts } = discoveredModels(db, teamId, vendor);
  const stored = readSubscriptionModels(db, teamId)[vendor];
  const ids = stored?.models ?? [...catalog.keys()];
  return {
    vendor,
    models: ids.map((id) => catalog.get(id) ?? { id, name: id }),
    chosen: stored !== undefined,
    missing: ids.filter((id) => !catalog.has(id)),
    hosts,
    testable: runsOnRunners(vendor),
    updatedAt: stored?.updatedAt ?? 0,
  };
}

export function subscriptionUpstreamModels(
  db: Db,
  teamId: string,
  vendor: AccountVendor,
): UpstreamModelsResult {
  return { status: 'ok', models: [...discoveredModels(db, teamId, vendor).catalog.values()] };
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
    (entry.online ? 0 : 2) +
    (entry.current ? 0 : 1) +
    (entry.account.state === 'signed-in' ? 0 : 4);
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

export async function testSubscriptionModel(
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
