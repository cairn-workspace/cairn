import {
  ACCOUNT_VENDOR_NAMES,
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  capabilityMissingLabels,
  DISPATCH_REJECT_CODES,
  type HarnessRuntime,
  type MachineAccountEntry,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  machineStrain,
  type OarWorkerDispatchRequest,
  parseAcpWireModel,
  quotaGroupOfModel,
  quotaWindowMetersModel,
  type RequiredCapabilities,
  RUNNER_OUT_OF_WINDOW,
  runnerOutOfWindow,
  runnerProtocolOf,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, project, providerCredentialState, session, team } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { WORKER_RESERVE_THRESHOLD_PERCENT } from '../../machines/account-pool-routing.js';
import { machineRowDisplayName } from '../../machines/machine-display.js';
import {
  chooseRunnerVendorAccount,
  isRunnerVendorAccountUsable,
} from '../../machines/runner-account-eligibility.js';
import { earliestResumeAt } from '../coordinator/coordinator-account.js';
import { isTeamAutomaticAccountSwitchingEnabled } from '../providers/account-switch-effects.js';
import { missingCapabilityItems, workerToolsRefusal } from '../tasks/dispatch-eligibility.js';
import type { OarWorkerDispatchDeps, OarWorkerReconcileScope } from './oar-worker-dispatch-deps.js';
import { writeSessionStatus } from './session-writers.js';

export type SessionRow = typeof session.$inferSelect;
type RunnerRow = Pick<typeof machine.$inferSelect, 'name' | 'capabilities'>;

function runnerOutOfWindowError(runners: readonly RunnerRow[]): HttpError {
  const reported = runners
    .map(
      (row) =>
        `"${machineRowDisplayName(row)}" (runner protocol ${runnerProtocolOf(row.capabilities)})`,
    )
    .join(', ');
  return new HttpError(
    409,
    `${reported} ${runners.length === 1 ? 'is' : 'are'} too old for this server, which needs runner protocol ${MIN_SUPPORTED_RUNNER_PROTOCOL} or newer. Update Cairn on that computer, then retry.`,
    RUNNER_OUT_OF_WINDOW,
  );
}

export function runnersInProtocolWindow<T extends RunnerRow>(connected: readonly T[]): T[] {
  const inWindow = connected.filter(
    (row) => !runnerOutOfWindow(row.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL),
  );
  if (connected.length > 0 && inWindow.length === 0) throw runnerOutOfWindowError(connected);
  return inWindow;
}

export type OarWorkerDispatchInput = OarWorkerDispatchRequest & {
  projectId?: string;
  parentChiefThreadId?: string | null;
  /** Task title used to disambiguate active-window dedup when several tasks share the same forwarded owner prompt. */
  title?: string;
  runtime?: HarnessRuntime;
  requiredCapabilities?: RequiredCapabilities | null;

  grantAttachmentTexts?: string[];
  grantAttachmentIds?: readonly string[];

  routeOverrideModel?: { provider: string; modelId: string; thinkingLevel?: string | null } | null;
  overrideEffort?: string | null;

  grantPromptAttachments?: boolean;
};

export function sessionRow(db: Db, sessionId: string): SessionRow | undefined {
  return db.select().from(session).where(eq(session.id, sessionId)).all()[0];
}

function ownerMachine(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId' | 'machineHub'>,
  requestedRef: string,
) {
  const needle = requestedRef.trim();
  const byId = deps.db.select().from(machine).where(eq(machine.id, needle)).all()[0];
  if (byId && byId.teamId === deps.teamId && byId.retiredAt === null) {
    return byId;
  }
  const teamMachines = deps.db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, deps.teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.id))
    .all();
  const lower = needle.toLowerCase();
  const byName = teamMachines.filter((m) => m.name.trim().toLowerCase() === lower);
  if (byName.length === 1 && byName[0] !== undefined) return byName[0];
  if (byName.length > 1) {
    const onlineMatches = byName.filter((m) => m.online && deps.machineHub.isConnected(m.id));
    if (onlineMatches.length === 1 && onlineMatches[0] !== undefined) return onlineMatches[0];
    throw new HttpError(
      409,
      `Multiple runners named "${needle}" exist (${byName.map((m) => m.id).join(', ')}); pass the machineId instead.`,
    );
  }
  const onlineNames = teamMachines
    .filter((m) => m.online && deps.machineHub.isConnected(m.id))
    .map((m) => m.name);
  throw notFound(
    onlineNames.length > 0
      ? `machine ${requestedRef} (available online: ${onlineNames.join(', ')})`
      : `machine ${requestedRef}`,
  );
}

export interface WorkerRunnerSelectionOptions {
  runtime?: HarnessRuntime | undefined;
  explicitAccountId?: string | undefined;
  model?: string | undefined;
  requiredCapabilities?: RequiredCapabilities | null | undefined;
  projectId?: string | null | undefined;
  tieBreakMachineId?: string | undefined;
  placesWorkspace?: ((runner: FullMachineRow) => boolean) | undefined;
  now?: number | undefined;
}

export type FullMachineRow = typeof machine.$inferSelect;

function vendorDisplayName(vendor: AccountVendor): string {
  return ACCOUNT_VENDOR_NAMES[vendor];
}

type RunnerAccountEligibility =
  | { readonly kind: 'eligible'; readonly accountId?: string }
  | {
      readonly kind: 'limited';
      readonly vendor: AccountVendor;
      readonly limitedUntil: number | null;
    }
  | { readonly kind: 'not_signed_in'; readonly vendor: AccountVendor };

function runnerAccountEligibility(
  runner: FullMachineRow,
  runtime: HarnessRuntime | undefined,
  switchesAccounts: boolean,
  explicitAccountId?: string,
  model?: string,
  now: number = nowMs(),
  inFlightByAccountId?: ReadonlyMap<string, number> | undefined,
): RunnerAccountEligibility {
  if (runtime === undefined) return { kind: 'eligible' };
  const vendor = accountVendorOfHarnessRuntime(runtime);
  if (vendor === null) return { kind: 'eligible' };
  const accountsMap = runner.capabilities?.accounts;

  if (accountsMap === undefined) return { kind: 'eligible' };
  const vendorState = accountsMap[vendor];
  if (vendorState === undefined) {
    if (vendor === 'antigravity') {
      return { kind: 'not_signed_in', vendor };
    }
    const reported = runner.capabilities?.runtimes?.find((entry) => entry.runtime === runtime);
    if (reported?.installState === 'available' && reported.authState === 'logged_in') {
      return { kind: 'eligible' };
    }
    return { kind: 'not_signed_in', vendor };
  }
  const targetId =
    explicitAccountId ??
    (switchesAccounts
      ? chooseRunnerVendorAccount(vendorState, {
          now,
          scope: { vendor, model },
          role: 'worker',
          machineId: runner.id,
          inFlightByAccountId,
        })?.id
      : undefined) ??
    vendorState.activeAccountId;
  const active = vendorState.accounts.find((entry) => entry.id === targetId);
  if (active === undefined) {
    return { kind: 'not_signed_in', vendor };
  }
  const scope = { vendor, model };
  if (active.state !== 'signed-in' && active.state !== 'limited' && active.state !== 'suspended') {
    return { kind: 'not_signed_in', vendor };
  }
  if (isRunnerVendorAccountUsable(active, now, scope)) {
    return { kind: 'eligible', accountId: active.id };
  }
  if (active.state === 'suspended') return { kind: 'not_signed_in', vendor };
  return {
    kind: 'limited',
    vendor,
    limitedUntil: earliestResumeAt(
      switchesAccounts && explicitAccountId === undefined ? vendorState.accounts : [active],
      now,
      scope,
      active.id,
    ),
  };
}

export function providerKeyOf(runtime: HarnessRuntime, model: string | undefined): string {
  return runtime === 'pi' && model !== undefined && model.indexOf('/') > 0
    ? model.slice(0, model.indexOf('/'))
    : runtime;
}

function runnerProviderQuotaCooldownUntil(
  db: Db,
  teamId: string,
  runnerId: string,
  runtime: HarnessRuntime,
  model: string | undefined,
  selectedAccountId: string | undefined,
  now: number,
): number | undefined {
  const providerKey = providerKeyOf(runtime, model);
  const row = db
    .select()
    .from(providerCredentialState)
    .where(
      and(
        eq(providerCredentialState.provider, providerKey),
        eq(providerCredentialState.credentialFingerprint, `${teamId}:${providerKey}:${runnerId}`),
      ),
    )
    .get();
  if (row === undefined || row.state !== 'usage_limit') return undefined;
  const until =
    typeof row.resetAt === 'number' && Number.isFinite(row.resetAt)
      ? row.resetAt
      : row.updatedAt + DEFAULT_QUOTA_COOLDOWN_MS;
  if (until <= now) return undefined;
  const vendor = accountVendorOfHarnessRuntime(runtime);
  const modelGroup = vendor !== null ? quotaGroupOfModel(vendor, model) : null;
  const heldGroup = row.detail?.quotaGroup ?? null;
  if (heldGroup === 'free' && modelGroup !== 'free') return undefined;
  if (heldGroup !== null && modelGroup !== null && heldGroup !== modelGroup) return undefined;
  const heldAccountId = row.detail?.accountId ?? null;
  if (
    heldAccountId !== null &&
    selectedAccountId !== undefined &&
    heldAccountId !== selectedAccountId
  ) {
    return undefined;
  }
  return until;
}

export function runnerDispatchAccountEligibility(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId'>,
  runner: FullMachineRow,
  options?: Pick<WorkerRunnerSelectionOptions, 'runtime' | 'explicitAccountId' | 'model' | 'now'>,
): RunnerAccountEligibility {
  const now = options?.now ?? nowMs();
  const switchesAccounts = isTeamAutomaticAccountSwitchingEnabled(deps, deps.teamId);
  const account = runnerAccountEligibility(
    runner,
    options?.runtime,
    switchesAccounts,
    options?.explicitAccountId,
    options?.model,
    now,
  );
  if (account.kind !== 'eligible' || options?.runtime === undefined) return account;
  const vendor = accountVendorOfHarnessRuntime(options.runtime);
  if (vendor === null) return account;
  const hasVendorAccounts = runner.capabilities?.accounts?.[vendor] !== undefined;
  if (hasVendorAccounts) return account;
  const cooldown = runnerProviderQuotaCooldownUntil(
    deps.db,
    deps.teamId,
    runner.id,
    options.runtime,
    options.model,
    account.accountId,
    now,
  );
  if (cooldown !== undefined) {
    return { kind: 'limited', vendor, limitedUntil: cooldown };
  }
  return account;
}

export function workerAccountOnRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId'> &
    Partial<Pick<OarWorkerDispatchDeps, 'store'>>,
  runner: FullMachineRow,
  runtime: HarnessRuntime,
  model: string | undefined,
): string | undefined {
  const inFlightByAccountId = new Map<string, number>();
  if (deps.store !== undefined) {
    const activeRows = deps.db
      .select({ id: session.id })
      .from(session)
      .where(
        and(
          eq(session.teamId, deps.teamId),
          eq(session.machineId, runner.id),
          eq(session.kind, 'worker'),
          eq(session.runtime, runtime),
          inArray(session.status, ['opening', 'active']),
        ),
      )
      .all();
    for (const activeRow of activeRows) {
      const acctId = deps.store.readSessionMetadata(activeRow.id)?.accountId?.trim();
      if (acctId) inFlightByAccountId.set(acctId, (inFlightByAccountId.get(acctId) ?? 0) + 1);
    }
  }
  const account = runnerAccountEligibility(
    runner,
    runtime,
    isTeamAutomaticAccountSwitchingEnabled(deps, deps.teamId),
    undefined,
    model,
    nowMs(),
    inFlightByAccountId,
  );
  if (account.kind === 'eligible' && account.accountId !== undefined) return account.accountId;
  const vendor = accountVendorOfHarnessRuntime(runtime);
  return vendor === null
    ? undefined
    : (runner.capabilities?.accounts?.[vendor]?.activeAccountId ?? undefined);
}

export type WorkerRunnerSelectionResult =
  | { readonly kind: 'selected'; readonly runner: FullMachineRow }
  | { readonly kind: 'offline' }
  | {
      readonly kind: 'rate_limited';
      readonly vendor: AccountVendor;
      readonly limitedUntil: number | null;
    };

const RUNNER_MEMORY_FLOOR_MB = 1024;

function runnerLowDiskMessage(
  runner: Pick<FullMachineRow, 'name' | 'capabilities'>,
): string | null {
  const disk = runner.capabilities?.workspaceDisk;
  if (disk === undefined) return null;
  const belowFloor =
    disk.blocked === true ||
    (typeof disk.floorMb === 'number' && disk.floorMb > 0 && disk.freeMb < disk.floorMb);
  if (!belowFloor) return null;
  const freeGb = (Math.max(0, disk.freeMb) / 1024).toFixed(1);
  const name = machineRowDisplayName(runner);
  return disk.location === undefined
    ? `${name} 磁盘只剩 ${freeGb} GB`
    : `${name} 的 ${disk.location.volume} 只剩 ${freeGb} GB`;
}

const RUNNER_CRITICAL_MEMORY_FLOOR_MB = 640;
const RUNNER_CRITICAL_MEMORY_RATIO = 0.04;
const RUNNER_CRITICAL_MEMORY_PRESSURE = 0.96;

function runnerCriticalMemoryMessage(
  runner: Pick<FullMachineRow, 'name' | 'capabilities'>,
): string | null {
  const hw = runner.capabilities?.hardware;
  if (hw === undefined) return null;
  const pressureCritical =
    typeof hw.memoryPressure === 'number' && hw.memoryPressure >= RUNNER_CRITICAL_MEMORY_PRESSURE;
  const belowCriticalFloor =
    hw.memoryTotalMb !== undefined &&
    hw.memoryTotalMb > 2048 &&
    (hw.memoryAvailableMb < RUNNER_CRITICAL_MEMORY_FLOOR_MB ||
      hw.memoryAvailableMb / hw.memoryTotalMb < RUNNER_CRITICAL_MEMORY_RATIO);
  if (!pressureCritical && !belowCriticalFloor) return null;
  const freeGb = (Math.max(0, hw.memoryAvailableMb) / 1024).toFixed(1);
  return `${machineRowDisplayName(runner)} 可用内存仅剩 ${freeGb} GB`;
}

function runnerLowMemoryMessage(
  runner: Pick<FullMachineRow, 'name' | 'capabilities'>,
): string | null {
  const hw = runner.capabilities?.hardware;
  if (hw === undefined) return null;
  const strained = machineStrain(hw).includes('memory');
  const belowFloor =
    hw.memoryTotalMb !== undefined &&
    hw.memoryTotalMb > 2048 &&
    hw.memoryAvailableMb < RUNNER_MEMORY_FLOOR_MB;
  if (!strained && !belowFloor) return null;
  const freeGb = (Math.max(0, hw.memoryAvailableMb) / 1024).toFixed(1);
  return `${machineRowDisplayName(runner)} 可用内存仅剩 ${freeGb} GB`;
}

export function runtimeUnsupportedReason(
  runner: FullMachineRow,
  runtime: HarnessRuntime,
  model?: string | null,
): string | null {
  const noWorkerTools = workerToolsRefusal(runtime);
  if (noWorkerTools !== null) {
    return `Runtime ${runtime} cannot run Cairn workers: ${noWorkerTools}.`;
  }
  const matrix = runner.capabilities?.harnesses?.find((entry) => entry.runtime === runtime);
  if (matrix !== undefined) {
    if (matrix.operations.abort === 'unsupported') {
      return `Runner "${machineRowDisplayName(runner)}" does not support abort for runtime ${runtime}.`;
    }
    if (
      matrix.operations.open === 'unsupported' ||
      matrix.operations.prompt === 'unsupported' ||
      matrix.operations.stream === 'unsupported'
    ) {
      return `Runner "${machineRowDisplayName(runner)}" does not support runtime ${runtime}.`;
    }
  }
  const invEntry = runner.capabilities?.runtimes?.find((entry) => entry.runtime === runtime);
  if (
    invEntry !== undefined &&
    (invEntry.installState === 'not_found' ||
      invEntry.installState === 'unsupported' ||
      invEntry.installState === 'failed')
  ) {
    return `Runner "${machineRowDisplayName(runner)}" does not have ${runtime} installed.`;
  }
  if (runtime === 'claude' && runner.claudeCodeReport?.installed === false) {
    return `Runner "${machineRowDisplayName(runner)}" does not have claude installed.`;
  }
  if (runtime === 'devin' && runner.capabilities?.devin?.installed === false) {
    return `Runner "${machineRowDisplayName(runner)}" does not have devin installed.`;
  }
  if (runtime === 'antigravity' && runner.capabilities?.antigravity?.installed === false) {
    return `Runner "${machineRowDisplayName(runner)}" does not have antigravity installed.`;
  }
  if (runtime === 'acp') {
    const acpAgents = runner.capabilities?.acp?.agents ?? [];
    const target = parseAcpWireModel(model);
    const targetAgentId = target?.agentId;
    if (targetAgentId !== undefined) {
      const matched = acpAgents.find((agent) => agent.id === targetAgentId);
      if (matched === undefined) {
        return `Runner "${machineRowDisplayName(runner)}" does not have ACP agent ${targetAgentId}.`;
      }
      if (matched.status !== 'available') {
        return `Runner "${machineRowDisplayName(runner)}" ACP agent ${targetAgentId} is unavailable${matched.error ? `: ${matched.error}` : ''}.`;
      }
      if (target?.modelId !== undefined && !matched.models?.some((m) => m.id === target.modelId)) {
        return `Runner "${machineRowDisplayName(runner)}" ACP agent ${targetAgentId} does not offer model ${target.modelId}.`;
      }
    } else if (acpAgents.length === 0 || acpAgents.every((agent) => agent.status !== 'available')) {
      return `Runner "${machineRowDisplayName(runner)}" has no available acp agent.`;
    }
  }
  return null;
}

function runnerReportsRuntime(
  runner: FullMachineRow,
  runtime: HarnessRuntime,
  model?: string | null,
): boolean {
  const matrix = runner.capabilities?.harnesses?.find((entry) => entry.runtime === runtime);
  if (matrix !== undefined) {
    return (
      matrix.operations.open !== 'unsupported' &&
      matrix.operations.prompt !== 'unsupported' &&
      matrix.operations.stream !== 'unsupported' &&
      matrix.operations.abort !== 'unsupported'
    );
  }
  const invEntry = runner.capabilities?.runtimes?.find((entry) => entry.runtime === runtime);
  if (invEntry !== undefined) {
    return invEntry.installState === 'available';
  }
  if (runtime === 'pi') return true;
  if (runtime === 'claude') return runner.claudeCodeReport?.installed === true;
  if (runtime === 'devin') return runner.capabilities?.devin?.installed === true;
  if (runtime === 'antigravity') return runner.capabilities?.antigravity?.installed === true;
  const vendor = accountVendorOfHarnessRuntime(runtime);
  if (vendor !== null && runner.capabilities?.accounts?.[vendor] !== undefined) {
    return true;
  }
  if (runtime === 'codex') {
    return runner.capabilities?.codexLogin?.state === 'ok';
  }
  if (runtime === 'acp') {
    const acpAgents = runner.capabilities?.acp?.agents ?? [];
    const targetAgentId = parseAcpWireModel(model)?.agentId;
    if (targetAgentId !== undefined) {
      return acpAgents.some((agent) => agent.id === targetAgentId && agent.status === 'available');
    }
    return acpAgents.some((agent) => agent.status === 'available');
  }
  return false;
}

function sessionRequiredCapabilities(_db: Db, _teamId: string): RequiredCapabilities | null {
  return null;
}

export function resolveOarWorkerRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub' | 'teamId'>,
  requestedMachineId: string | undefined,
  options?: WorkerRunnerSelectionOptions,
) {
  return workerDispatchRunner(deps, requestedMachineId, options);
}

export function tryWorkerDispatchRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub' | 'teamId'>,
  requestedMachineId: string | undefined,
  options?: WorkerRunnerSelectionOptions,
): WorkerRunnerSelectionResult {
  const required =
    options?.requiredCapabilities !== undefined
      ? options.requiredCapabilities
      : sessionRequiredCapabilities(deps.db, deps.teamId);
  const runtime = options?.runtime;

  if (requestedMachineId !== undefined) {
    const runner = ownerMachine(deps, requestedMachineId);
    if (!runner.online || !deps.machineHub.isConnected(runner.id)) {
      const alternatives = deps.db
        .select()
        .from(machine)
        .where(eq(machine.teamId, deps.teamId))
        .orderBy(asc(machine.id))
        .all()
        .filter(
          (m) =>
            m.id !== runner.id &&
            m.online &&
            deps.machineHub.isConnected(m.id) &&
            m.acceptsAutoDispatch !== false,
        )
        .map((m) => machineRowDisplayName(m));
      const altSuffix =
        alternatives.length > 0
          ? ` Online alternatives: ${alternatives.join(', ')}. Ask the owner via ask_user whether to run on an online machine or wait.`
          : ' No other online runner is connected. Ask the owner via ask_user whether to wait for reconnect or save for later.';
      throw new HttpError(409, `Runner "${machineRowDisplayName(runner)}" is offline.${altSuffix}`);
    }
    if (runnerOutOfWindow(runner.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL)) {
      throw runnerOutOfWindowError([runner]);
    }
    const lowDisk = runnerLowDiskMessage(runner);
    if (lowDisk !== null) {
      throw new HttpError(409, lowDisk, DISPATCH_REJECT_CODES.runnerDiskLow);
    }
    const criticalMemory = runnerCriticalMemoryMessage(runner);
    if (criticalMemory !== null) {
      throw new HttpError(409, criticalMemory, DISPATCH_REJECT_CODES.runnerMemoryLow);
    }
    if (runtime !== undefined) {
      const unsupported = runtimeUnsupportedReason(runner, runtime, options?.model);
      if (unsupported !== null) {
        throw new HttpError(409, unsupported, DISPATCH_REJECT_CODES.runtimeUnsupported);
      }
    }
    const missing = capabilityMissingLabels(missingCapabilityItems(runner, required));
    if (missing.length > 0) {
      throw new HttpError(
        409,
        `Runner "${machineRowDisplayName(runner)}" is missing required capabilities: ${missing.join(', ')}.`,
        DISPATCH_REJECT_CODES.capabilityMismatch,
      );
    }
    if (options?.placesWorkspace?.(runner) === false) {
      throw workspaceUnreachableError({ id: runner.id, name: machineRowDisplayName(runner) });
    }
    const account = runnerDispatchAccountEligibility(deps, runner, options);
    if (account.kind === 'limited') {
      return { kind: 'rate_limited', vendor: account.vendor, limitedUntil: account.limitedUntil };
    }
    if (account.kind === 'not_signed_in') {
      const label = vendorDisplayName(account.vendor);
      throw new HttpError(
        409,
        `Runner "${machineRowDisplayName(runner)}" is not signed in to ${label}. Ask the owner to sign in to ${label} on "${machineRowDisplayName(runner)}" before retrying.`,
        DISPATCH_REJECT_CODES.noSignedInRunner,
        { vendor: account.vendor },
      );
    }
    return { kind: 'selected', runner };
  }
  const connected = runnersInProtocolWindow(
    deps.db
      .select()
      .from(machine)
      .where(
        and(eq(machine.teamId, deps.teamId), eq(machine.online, true), isNull(machine.retiredAt)),
      )
      .orderBy(asc(machine.id))
      .all()
      .filter((row) => row.acceptsAutoDispatch && deps.machineHub.isConnected(row.id)),
  );
  if (connected.length === 0) return { kind: 'offline' };

  const runtimeReasons: string[] = [];
  const capabilityReasons: string[] = [];
  const diskReasons: string[] = [];
  const memoryReasons: string[] = [];
  const softMemoryCapable: FullMachineRow[] = [];
  const strictlyCapable = connected.filter((row) => {
    const lowDisk = runnerLowDiskMessage(row);
    if (lowDisk !== null) {
      diskReasons.push(lowDisk);
      return false;
    }
    const criticalMemory = runnerCriticalMemoryMessage(row);
    if (criticalMemory !== null) {
      memoryReasons.push(criticalMemory);
      return false;
    }
    if (runtime !== undefined) {
      const unsupported = runtimeUnsupportedReason(row, runtime, options?.model);
      if (unsupported !== null) {
        runtimeReasons.push(unsupported);
        return false;
      }
    }
    const missing = capabilityMissingLabels(missingCapabilityItems(row, required));
    if (missing.length > 0) {
      capabilityReasons.push(`"${row.name}" missing ${missing.join(', ')}`);
      return false;
    }
    if (runnerLowMemoryMessage(row) !== null) {
      softMemoryCapable.push(row);
      return false;
    }
    return true;
  });
  const capable = strictlyCapable.length > 0 ? strictlyCapable : softMemoryCapable;

  if (capable.length === 0) {
    if (
      memoryReasons.length > 0 &&
      diskReasons.length === 0 &&
      runtimeReasons.length === 0 &&
      capabilityReasons.length === 0
    ) {
      throw new HttpError(409, memoryReasons.join('；'), DISPATCH_REJECT_CODES.runnerMemoryLow);
    }
    if (
      diskReasons.length > 0 &&
      memoryReasons.length === 0 &&
      runtimeReasons.length === 0 &&
      capabilityReasons.length === 0
    ) {
      throw new HttpError(409, diskReasons.join('；'), DISPATCH_REJECT_CODES.runnerDiskLow);
    }
    if (runtimeReasons.length > 0 && capabilityReasons.length === 0) {
      throw new HttpError(409, runtimeReasons.join(' '), DISPATCH_REJECT_CODES.runtimeUnsupported);
    }
    if (runtimeReasons.length > 0) {
      throw new HttpError(
        409,
        runtimeReasons[0] ?? 'Runtime unsupported.',
        DISPATCH_REJECT_CODES.runtimeUnsupported,
      );
    }
    if (diskReasons.length > 0 && capabilityReasons.length === 0) {
      throw new HttpError(409, diskReasons.join('；'), DISPATCH_REJECT_CODES.runnerDiskLow);
    }
    if (memoryReasons.length > 0 && capabilityReasons.length === 0) {
      throw new HttpError(409, memoryReasons.join('；'), DISPATCH_REJECT_CODES.runnerMemoryLow);
    }
    throw new HttpError(
      409,
      `No online runner satisfies required capabilities (${capabilityReasons.join('; ')}).`,
      DISPATCH_REJECT_CODES.capabilityMismatch,
    );
  }

  const placeable = capable.filter((row) => options?.placesWorkspace?.(row) !== false);
  if (placeable.length === 0) throw workspaceUnreachableError(null);

  const eligible: FullMachineRow[] = [];
  const limited: Array<{ vendor: AccountVendor; limitedUntil: number | null }> = [];
  let unsignedVendor: AccountVendor | null = null;
  for (const row of placeable) {
    const account = runnerDispatchAccountEligibility(deps, row, {
      runtime,
      model: options?.model,
      now: options?.now,
    });
    if (account.kind === 'eligible') {
      eligible.push(row);
    } else if (account.kind === 'limited') {
      limited.push({ vendor: account.vendor, limitedUntil: account.limitedUntil });
    } else {
      unsignedVendor = account.vendor;
    }
  }

  if (eligible.length === 0) {
    const firstLimited = limited[0];
    if (firstLimited !== undefined) {
      const finite = limited
        .map((entry) => entry.limitedUntil)
        .filter((ts): ts is number => ts !== null && Number.isFinite(ts));
      const earliestLimitedUntil = finite.length > 0 ? Math.min(...finite) : null;
      return {
        kind: 'rate_limited',
        vendor: firstLimited.vendor,
        limitedUntil: earliestLimitedUntil,
      };
    }
    if (unsignedVendor !== null) {
      const label = vendorDisplayName(unsignedVendor);
      throw new HttpError(
        409,
        `No online runner is signed in to ${label}. Ask the owner to sign in to ${label} on a runner before retrying.`,
        DISPATCH_REJECT_CODES.noSignedInRunner,
        { vendor: unsignedVendor },
      );
    }
  }

  const preferred =
    runtime !== undefined
      ? (() => {
          const reporting = eligible.filter((row) =>
            runnerReportsRuntime(row, runtime, options?.model),
          );
          return reporting.length > 0 ? reporting : eligible;
        })()
      : eligible;

  const projectPreferredMachineId =
    options?.tieBreakMachineId === undefined &&
    options?.projectId != null &&
    options.projectId !== ''
      ? (deps.db
          .select({ preferredMachineId: project.preferredMachineId })
          .from(project)
          .where(and(eq(project.id, options.projectId), eq(project.teamId, deps.teamId)))
          .get()?.preferredMachineId ?? null)
      : null;
  const defaultMachineId =
    options?.tieBreakMachineId ??
    deps.db.select({ id: team.defaultMachineId }).from(team).where(eq(team.id, deps.teamId)).get()
      ?.id ??
    null;
  const switchesAccounts = isTeamAutomaticAccountSwitchingEnabled(deps, deps.teamId);
  const selectionNow = options?.now ?? nowMs();
  const healthBucket = (row: FullMachineRow) =>
    runnerBestAccountHealthBucket(row, runtime, options?.model, switchesAccounts, selectionNow);
  const runner = pickLeastBusyRunner(
    deps.db,
    deps.teamId,
    preferred,
    defaultMachineId,
    options?.projectId,
    healthBucket,
    projectPreferredMachineId,
  );
  if (runner === undefined) return { kind: 'offline' };
  return { kind: 'selected', runner };
}

export const MACHINE_HOLDING_SESSION_STATUSES: readonly (typeof session.$inferSelect)['status'][] =
  ['opening', 'active', 'stopping'];

export function runningWorkerCountsByMachine(db: Db, teamId: string): Map<string, number> {
  const counts = new Map<string, number>();
  const rows = db
    .select({ machineId: session.machineId })
    .from(session)
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.kind, 'worker'),
        inArray(session.status, [...MACHINE_HOLDING_SESSION_STATUSES]),
      ),
    )
    .all();
  for (const row of rows) {
    if (row.machineId !== null) counts.set(row.machineId, (counts.get(row.machineId) ?? 0) + 1);
  }
  return counts;
}

const WARM_AFFINITY_SPILL_DELTA = 2;
const WARM_RUNNER_SPILL_LOAD = 4;
const MODERATE_ACCOUNT_USED_PERCENT = 70;
const RESERVE_ZONE_HEALTH_BUCKET = 2;

function accountMaxActiveUsedPercent(
  entry: MachineAccountEntry,
  vendor: AccountVendor,
  model: string | undefined,
  now: number,
): number {
  let worst = 0;
  for (const w of entry.usage?.windows ?? []) {
    if (!quotaWindowMetersModel(vendor, w, model)) continue;
    if (w.resetsAt !== undefined) {
      const resetMs = Date.parse(w.resetsAt);
      if (Number.isFinite(resetMs) && resetMs <= now) continue;
    }
    if (w.usedPercent > worst) worst = w.usedPercent;
  }
  return worst;
}

function runnerBestAccountHealthBucket(
  runner: FullMachineRow,
  runtime: HarnessRuntime | undefined,
  model: string | undefined,
  switchesAccounts: boolean,
  now: number,
): number {
  if (runtime === undefined) return 0;
  const vendor = accountVendorOfHarnessRuntime(runtime);
  if (vendor === null) return 0;
  const vendorState = runner.capabilities?.accounts?.[vendor];
  if (vendorState === undefined || vendorState.accounts.length === 0) return 0;
  const scope = { vendor, model };
  const candidates = switchesAccounts
    ? vendorState.accounts.filter(
        (entry) => !entry.paused && isRunnerVendorAccountUsable(entry, now, scope),
      )
    : vendorState.accounts.filter(
        (entry) =>
          entry.id === vendorState.activeAccountId &&
          isRunnerVendorAccountUsable(entry, now, scope),
      );
  const usableCandidates =
    candidates.length > 0
      ? candidates
      : vendorState.accounts.filter(
          (entry) =>
            entry.id === vendorState.activeAccountId &&
            isRunnerVendorAccountUsable(entry, now, scope),
        );
  if (usableCandidates.length === 0) return RESERVE_ZONE_HEALTH_BUCKET;
  let bestUsed = Number.POSITIVE_INFINITY;
  for (const entry of usableCandidates) {
    const used = accountMaxActiveUsedPercent(entry, vendor, model, now);
    if (used < bestUsed) bestUsed = used;
  }
  if (bestUsed >= WORKER_RESERVE_THRESHOLD_PERCENT) return RESERVE_ZONE_HEALTH_BUCKET;
  if (bestUsed >= MODERATE_ACCOUNT_USED_PERCENT) return 1;
  return 0;
}

function runnerCachesProject(row: FullMachineRow, projectId: string | null | undefined): boolean {
  if (projectId == null || projectId === '') return false;
  return row.capabilities?.cachedProjectIds?.includes(projectId) === true;
}

function pickLeastBusyInPool(
  pool: readonly FullMachineRow[],
  load: (row: FullMachineRow) => number,
  healthBucket: (row: FullMachineRow) => number,
  defaultMachineId: string | null,
): FullMachineRow | undefined {
  let best: FullMachineRow | undefined;
  for (const row of pool) {
    if (best === undefined) {
      best = row;
      continue;
    }
    const healthDiff = healthBucket(row) - healthBucket(best);
    if (healthDiff < 0) {
      best = row;
      continue;
    }
    if (healthDiff > 0) continue;
    const diff = load(row) - load(best);
    if (diff < 0 || (diff === 0 && row.id === defaultMachineId)) best = row;
  }
  return best;
}

function pickLeastBusyRunner(
  db: Db,
  teamId: string,
  eligible: readonly FullMachineRow[],
  defaultMachineId: string | null,
  projectId: string | null | undefined,
  healthBucket: (row: FullMachineRow) => number,
  projectPreferredMachineId: string | null = null,
): FullMachineRow | undefined {
  const counts = runningWorkerCountsByMachine(db, teamId);
  const load = (row: FullMachineRow) => counts.get(row.id) ?? 0;
  if (projectPreferredMachineId !== null) {
    const preferredRunner = eligible.find((row) => row.id === projectPreferredMachineId);
    if (
      preferredRunner !== undefined &&
      healthBucket(preferredRunner) < RESERVE_ZONE_HEALTH_BUCKET &&
      load(preferredRunner) < WARM_RUNNER_SPILL_LOAD
    ) {
      return preferredRunner;
    }
  }
  const bestOverall = pickLeastBusyInPool(eligible, load, healthBucket, defaultMachineId);
  if (bestOverall === undefined || projectId == null || projectId === '') return bestOverall;
  const warmPool = eligible.filter((row) => runnerCachesProject(row, projectId));
  if (warmPool.length === 0) return bestOverall;
  const defaultRunner =
    defaultMachineId !== null ? eligible.find((row) => row.id === defaultMachineId) : undefined;
  if (
    defaultRunner !== undefined &&
    healthBucket(defaultRunner) < RESERVE_ZONE_HEALTH_BUCKET &&
    load(defaultRunner) < WARM_RUNNER_SPILL_LOAD
  ) {
    return defaultRunner;
  }
  const bestWarm = pickLeastBusyInPool(warmPool, load, healthBucket, defaultMachineId);
  if (bestWarm === undefined) return bestOverall;
  const warmBucket = healthBucket(bestWarm);
  const overallBucket = healthBucket(bestOverall);
  if (warmBucket >= RESERVE_ZONE_HEALTH_BUCKET && overallBucket < RESERVE_ZONE_HEALTH_BUCKET) {
    return bestOverall;
  }
  const warmLoad = load(bestWarm);
  const overallLoad = load(bestOverall);
  if (warmLoad < WARM_RUNNER_SPILL_LOAD && warmLoad - overallLoad < WARM_AFFINITY_SPILL_DELTA) {
    return bestWarm;
  }
  return bestOverall;
}

export function isRunnerEligibleForDispatch(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub' | 'teamId'>,
  runner: FullMachineRow,
  options?: WorkerRunnerSelectionOptions,
): boolean {
  if (!runner.online || !deps.machineHub.isConnected(runner.id)) return false;
  if (runnerOutOfWindow(runner.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL)) return false;
  if (runnerLowDiskMessage(runner) !== null) return false;
  if (runnerCriticalMemoryMessage(runner) !== null) return false;
  const runtime = options?.runtime;
  if (runtime !== undefined && runtimeUnsupportedReason(runner, runtime, options?.model) !== null) {
    return false;
  }
  if (runnerDispatchAccountEligibility(deps, runner, options).kind !== 'eligible') {
    return false;
  }
  const required =
    options?.requiredCapabilities !== undefined
      ? options.requiredCapabilities
      : sessionRequiredCapabilities(deps.db, deps.teamId);
  return capabilityMissingLabels(missingCapabilityItems(runner, required)).length === 0;
}

export function workerDispatchRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub' | 'teamId'>,
  requestedMachineId: string | undefined,
  options?: WorkerRunnerSelectionOptions,
) {
  const selection = tryWorkerDispatchRunner(deps, requestedMachineId, options);
  if (selection.kind === 'offline') throw new HttpError(409, 'No online runner is connected.');
  if (selection.kind === 'rate_limited') {
    const label = vendorDisplayName(selection.vendor);
    throw new HttpError(
      409,
      `All online runners signed in to ${label} are currently rate limited.`,
      'rate_limited',
      { vendor: selection.vendor },
    );
  }
  return selection.runner;
}

export function disposeWarmWorkersWithoutRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub'>,
  scope: OarWorkerReconcileScope = {},
): void {
  const filters = [eq(session.kind, 'worker'), eq(session.status, 'warm_idle')];
  if (scope.teamId !== undefined) filters.push(eq(session.teamId, scope.teamId));
  if (scope.machineId !== undefined) filters.push(eq(session.machineId, scope.machineId));
  const now = Date.now();
  for (const row of deps.db
    .select()
    .from(session)
    .where(and(...filters))
    .all()) {
    if (row.machineId !== null && deps.machineHub.isConnected(row.machineId)) continue;
    writeSessionStatus(deps.db, {
      sessionId: row.id,
      status: 'disposed',
      allowedFromStatuses: ['warm_idle'],
      closedAt: row.closedAt ?? now,
      updatedAt: now,
    });
  }
}

export function workspaceUnreachableError(runner: { id: string; name: string } | null): HttpError {
  return new HttpError(
    409,
    `This task's project folder is on another machine and has no git origin that "${runner?.name ?? 'this runner'}" could clone (reason: project-on-other-machine).`,
    DISPATCH_REJECT_CODES.projectOnOtherMachine,
    runner === null ? undefined : { machineId: runner.id },
  );
}

export const DEFAULT_QUOTA_COOLDOWN_MS = 60_000;

export function providerQuotaCooldownUntil(
  db: Db,
  teamId: string,
  providerKey: string,
  now = nowMs(),
): number | null {
  const row = db
    .select()
    .from(providerCredentialState)
    .where(
      and(
        eq(providerCredentialState.provider, providerKey),
        eq(providerCredentialState.credentialFingerprint, `${teamId}:${providerKey}`),
      ),
    )
    .get();
  if (row === undefined || row.state !== 'usage_limit') return null;
  const until =
    typeof row.resetAt === 'number' && Number.isFinite(row.resetAt)
      ? row.resetAt
      : row.updatedAt + DEFAULT_QUOTA_COOLDOWN_MS;
  return until > now ? until : null;
}

function runnerAccountScopedForTeamCooldown(
  db: Db,
  teamId: string,
  runtime: HarnessRuntime | undefined,
): boolean {
  if (runtime === undefined) return false;
  const vendor = accountVendorOfHarnessRuntime(runtime);
  if (vendor === null) return false;
  if (vendor !== 'claude') return true;
  return db
    .select({ capabilities: machine.capabilities })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.online, true), isNull(machine.retiredAt)))
    .all()
    .some((row) => row.capabilities?.accounts?.claude !== undefined);
}

export function teamWideProviderQuotaCooldownUntil(
  db: Db,
  teamId: string,
  providerKey: string,
  now = nowMs(),
  runtime?: HarnessRuntime,
): number | null {
  const row = db
    .select()
    .from(providerCredentialState)
    .where(
      and(
        eq(providerCredentialState.provider, providerKey),
        eq(providerCredentialState.credentialFingerprint, `${teamId}:${providerKey}`),
      ),
    )
    .get();
  if (row === undefined || row.state !== 'usage_limit') return null;
  if (row.detail?.machineId != null) return null;
  if (
    row.detail?.failure !== 'billing' &&
    runnerAccountScopedForTeamCooldown(db, teamId, runtime)
  ) {
    return null;
  }
  const until =
    typeof row.resetAt === 'number' && Number.isFinite(row.resetAt)
      ? row.resetAt
      : row.updatedAt + DEFAULT_QUOTA_COOLDOWN_MS;
  return until > now ? until : null;
}
