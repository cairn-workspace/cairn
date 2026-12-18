import { isOarHarnessRuntimeId, resolveOarHarnessRuntime } from '@cairn/oar-runtime';
import {
  type AccountVendor,
  AGENT_TOOL_PUSH,
  accountVendorOfHarnessRuntime,
  type ClaudeCodeReport,
  capabilityMissingLabels,
  computeMachineHarnessDrift,
  type DesiredHarnessVersions,
  GITHUB_PUSH_REPORT_MAX_AGE_MS,
  type HarnessDriftStatus,
  type HarnessRuntime,
  harnessDriftForRuntime,
  isBackendRuntimeId,
  isBuildStepKind,
  isHarnessRuntime,
  isInfoOutput,
  MACHINE_RUNTIMES,
  type MachineCapabilities,
  type MachineRuntime,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  MODEL_SOURCE_RUNTIME_LABELS,
  parseLocalMergeInstruction,
  parseVerifyPromptMeta,
  type RequiredCapabilities,
  type RunnerOs,
  runnerOsOf,
  runnerOutOfWindow,
  runsLegacyMacSandbox,
  type StepKind,
  toHarnessRuntime,
} from '@cairn/shared';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { CODEX_PROVIDER_ID } from '../coordinator/codex-login.js';
import type { Db } from '../db/client.js';
import { machine, type project, provider, session, type todo } from '../db/schema.js';
import { t } from '../lib/ui.js';
import { githubRepoOfProject } from './git.js';
import { machineRowDisplayName } from './machine-display.js';
import { type MachineRuntimeFacts, machineRuntimeAvailable } from './runtime-availability.js';

export { type MachineRuntimeFacts, machineRuntimeAvailable } from './runtime-availability.js';

export function workerToolsRefusal(runtime: string): string | null {
  if (runtime === 'pi' || !isOarHarnessRuntimeId(runtime)) return null;
  return resolveOarHarnessRuntime(runtime).refusedSessionOptions?.mcpServers ?? null;
}

export function stepRuntimeFor(agentProvider: string | null | undefined): MachineRuntime {
  if (agentProvider === 'claude-code' || agentProvider === 'claude') return 'claude-code';
  if (isBackendRuntimeId(agentProvider)) return agentProvider;
  return 'pi';
}

export function harnessRuntimeForProvider(
  agentProvider: string | null | undefined,
): HarnessRuntime {
  if (agentProvider === 'opencode-go') return 'opencode';
  if (isHarnessRuntime(agentProvider)) return agentProvider;
  const runtime = stepRuntimeFor(agentProvider);
  return runtime === 'claude-code' ? 'claude' : runtime;
}

export type MachineEligibilityRow = Pick<
  typeof machine.$inferSelect,
  'online' | 'retiredAt' | 'claudeCodeReport' | 'capabilities'
>;

export type ProviderEligibilityRow = Pick<
  typeof provider.$inferSelect,
  'providerId' | 'apiKeyCipher'
>;

export function providerHasServerApiKey(
  db: Pick<Db, 'select'>,
  teamId: string,
  agentProvider: string | null | undefined,
  providers?: readonly ProviderEligibilityRow[],
): boolean {
  if (!agentProvider) return false;
  if (providers !== undefined) {
    return providers.some((row) => row.providerId === agentProvider && row.apiKeyCipher !== null);
  }
  return (
    db
      .select({ id: provider.id })
      .from(provider)
      .where(
        and(
          eq(provider.teamId, teamId),
          eq(provider.providerId, agentProvider),
          isNotNull(provider.apiKeyCipher),
        ),
      )
      .get() !== undefined
  );
}

export function harnessRuntimeForTeamProvider(
  db: Pick<Db, 'select'>,
  teamId: string,
  agentProvider: string | null | undefined,
  providers?: readonly ProviderEligibilityRow[],
): HarnessRuntime {
  if (
    agentProvider === 'opencode-go' &&
    providerHasServerApiKey(db, teamId, agentProvider, providers)
  ) {
    return 'pi';
  }
  return harnessRuntimeForProvider(agentProvider);
}

export function machineRuntimeClaimable(
  machineRow: MachineRuntimeFacts,
  runtime: MachineRuntime,
): boolean {
  return machineRuntimeAvailable(machineRow, runtime);
}

export function availableRuntimes(machineRow: MachineRuntimeFacts): MachineRuntime[] {
  const rest = MACHINE_RUNTIMES.filter(
    (runtime) => runtime !== 'pi' && runtime !== 'claude-code' && runtime !== 'claude',
  );
  const ordered: MachineRuntime[] = ['pi', 'claude-code', ...rest];
  return ordered.filter((runtime) => machineRuntimeAvailable(machineRow, runtime));
}

export function runnerCannotConnect(
  capabilities: MachineRuntimeFacts['capabilities'],
  runtime: ReturnType<typeof stepRuntimeFor>,
  antigravityHostLogin: boolean,
): boolean {
  const sandboxBlocksTls =
    runtime === 'devin' || (runtime === 'antigravity' && !antigravityHostLogin);
  return sandboxBlocksTls && runsLegacyMacSandbox(capabilities);
}

export function hasDevinStaticProvider(
  db: Pick<Db, 'select'>,
  teamId: string,
  providers?: readonly ProviderEligibilityRow[],
): boolean {
  if (providers !== undefined) {
    return providers.some((row) => row.providerId === 'devin' && row.apiKeyCipher !== null);
  }
  return (
    db
      .select({ id: provider.id })
      .from(provider)
      .where(
        and(
          eq(provider.teamId, teamId),
          eq(provider.providerId, 'devin'),
          isNotNull(provider.apiKeyCipher),
        ),
      )
      .get() !== undefined
  );
}

export function runnerVendorSignedIn(
  machineRow: {
    claudeCodeReport?: ClaudeCodeReport | null;
    capabilities?: MachineCapabilities | null;
  },
  vendor: HarnessRuntime | AccountVendor | MachineRuntime,
  opts?: { devinStaticKeyed?: boolean },
): boolean {
  const harness = toHarnessRuntime(vendor);
  const accountVendor = accountVendorOfHarnessRuntime(vendor);
  if (accountVendor !== null) {
    const vendorAccounts = machineRow.capabilities?.accounts?.[accountVendor];
    if (vendorAccounts !== undefined) {
      const signedIn = vendorAccounts.accounts.some(
        (entry) => !entry.paused && (entry.state === 'signed-in' || entry.state === 'limited'),
      );
      if (signedIn) return true;
      return accountVendor === 'devin' && opts?.devinStaticKeyed === true;
    }
  }
  if (harness !== null) {
    const invEntry = machineRow.capabilities?.runtimes?.find((entry) => entry.runtime === harness);
    if (invEntry !== undefined) {
      if (invEntry.installState === 'available' && invEntry.authState === 'logged_in') return true;
      if (invEntry.authState === 'logged_out') {
        return harness === 'devin' && opts?.devinStaticKeyed === true;
      }
    }
  }
  if (harness === 'claude') {
    if (machineRow.claudeCodeReport?.login !== undefined) {
      return (
        machineRow.claudeCodeReport.login.state === 'ok' ||
        machineRow.claudeCodeReport.login.state === 'expiring'
      );
    }
    if (machineRow.claudeCodeReport?.auth !== undefined) {
      return machineRow.claudeCodeReport.auth.state === 'logged-in';
    }
    return false;
  }
  if (harness === 'antigravity') {
    return machineRow.capabilities?.antigravity?.authenticated === true;
  }
  if (harness === 'devin') {
    return opts?.devinStaticKeyed === true || machineRow.capabilities?.devin?.installed === true;
  }
  return false;
}

export function antigravityUsesHostLogin(
  db: Pick<Db, 'select'>,
  teamId: string,
  machines?: readonly MachineEligibilityRow[],
): boolean {
  return antigravityUsable(db, teamId, machines);
}

export function runtimeGatePasses(
  machineRow: MachineRuntimeFacts,
  agentProvider: string | null | undefined,
  antigravityHostLogin = false,
): boolean {
  const runtime = stepRuntimeFor(agentProvider);
  return (
    machineRuntimeClaimable(machineRow, runtime) &&
    !runnerCannotConnect(machineRow.capabilities, runtime, antigravityHostLogin)
  );
}

export function claudeCodeUsable(
  db: Pick<Db, 'select'>,
  teamId: string,
  machines?: readonly MachineEligibilityRow[],
): boolean {
  const rows =
    machines !== undefined
      ? machines.filter((row) => row.retiredAt === null)
      : db
          .select({
            claudeCodeReport: machine.claudeCodeReport,
            capabilities: machine.capabilities,
          })
          .from(machine)
          .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
          .all();
  return rows.some(
    (row) => machineRuntimeAvailable(row, 'claude-code') && runnerVendorSignedIn(row, 'claude'),
  );
}

export function devinUsable(
  db: Pick<Db, 'select'>,
  teamId: string,
  snapshot?: {
    readonly machines?: readonly MachineEligibilityRow[];
    readonly providers?: readonly ProviderEligibilityRow[];
  },
): boolean {
  const devinStaticKeyed = hasDevinStaticProvider(db, teamId, snapshot?.providers);
  const rows =
    snapshot?.machines !== undefined
      ? snapshot.machines.filter((row) => row.online === true && row.retiredAt === null)
      : db
          .select({
            claudeCodeReport: machine.claudeCodeReport,
            capabilities: machine.capabilities,
          })
          .from(machine)
          .where(
            and(eq(machine.teamId, teamId), eq(machine.online, true), isNull(machine.retiredAt)),
          )
          .all();
  return rows.some(
    (row) =>
      (machineRuntimeAvailable(row, 'devin') ||
        (devinStaticKeyed && row.capabilities?.devin !== undefined)) &&
      runnerVendorSignedIn(row, 'devin', { devinStaticKeyed }),
  );
}

export function antigravityUsable(
  db: Pick<Db, 'select'>,
  teamId: string,
  machines?: readonly MachineEligibilityRow[],
): boolean {
  const rows =
    machines !== undefined
      ? machines.filter((row) => row.online === true && row.retiredAt === null)
      : db
          .select({
            claudeCodeReport: machine.claudeCodeReport,
            capabilities: machine.capabilities,
          })
          .from(machine)
          .where(
            and(eq(machine.teamId, teamId), eq(machine.online, true), isNull(machine.retiredAt)),
          )
          .all();
  return rows.some(
    (row) =>
      machineRuntimeAvailable(row, 'antigravity') && runnerVendorSignedIn(row, 'antigravity'),
  );
}

export function codexProviderKeyed(
  db: Pick<Db, 'select'>,
  teamId: string,
  providers?: readonly ProviderEligibilityRow[],
): boolean {
  if (providers !== undefined) {
    return providers.some(
      (row) => row.providerId === CODEX_PROVIDER_ID && row.apiKeyCipher !== null,
    );
  }
  return (
    db
      .select({ id: provider.id })
      .from(provider)
      .where(
        and(
          eq(provider.teamId, teamId),
          eq(provider.providerId, CODEX_PROVIDER_ID),
          isNotNull(provider.apiKeyCipher),
        ),
      )
      .get() !== undefined
  );
}

function runtimeMissingReason(name: string, runtime: MachineRuntime): string {
  if (runtime === 'devin') {
    return t('http.dispatch.missing_devin', { name });
  }
  if (runtime === 'antigravity') {
    return t('http.dispatch.missing_antigravity', { name });
  }
  return t('http.dispatch.missing_runtime', {
    name,
    runtime: MODEL_SOURCE_RUNTIME_LABELS[runtime],
  });
}

export interface MachineCapabilityFacts {
  capabilities: MachineCapabilities | null;
  claudeCodeReport: { models: { id: string }[] } | null;
}

export function missingCapabilityItems(
  machineRow: MachineCapabilityFacts,
  required: RequiredCapabilities | null | undefined,
): { mcpServers: string[]; models: string[]; os?: RunnerOs } {
  if (required == null) return { mcpServers: [], models: [] };
  const reportedMcp = machineRow.capabilities?.mcpServers;
  const reportedModelIds = new Set<string>([
    ...(machineRow.claudeCodeReport?.models ?? []).map((m) => m.id),
    ...(machineRow.capabilities?.runtimes ?? []).flatMap((rt) =>
      (rt.models ?? []).map((m) => m.id),
    ),
  ]);
  const osMissing =
    required.os !== undefined && runnerOsOf(machineRow.capabilities) !== required.os;
  return {
    ...(osMissing ? { os: required.os } : {}),
    mcpServers: (required.mcpServers ?? [])
      .map((slug) => slug.toLowerCase())
      .filter((slug) => !(reportedMcp ?? []).includes(slug)),
    models: (required.models ?? []).filter((id) => !reportedModelIds.has(id)),
  };
}

const ACTIVE_WORKER_SESSION_STATUSES = [
  'opening',
  'active',
  'stopping',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
] as const;

export function machineRunningCount(db: Db, machineId: string): number {
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(session)
    .where(
      and(
        eq(session.machineId, machineId),
        eq(session.kind, 'worker'),
        inArray(session.status, [...ACTIVE_WORKER_SESSION_STATUSES]),
      ),
    )
    .get();
  return Number(row?.count ?? 0);
}

const RUNNING_COUNTS_CHUNK = 500;

export function machineRunningCounts(db: Db, machineIds: readonly string[]): Map<string, number> {
  const unique = [...new Set(machineIds)];
  const out = new Map<string, number>();
  for (let offset = 0; offset < unique.length; offset += RUNNING_COUNTS_CHUNK) {
    const chunk = unique.slice(offset, offset + RUNNING_COUNTS_CHUNK);
    const rows = db
      .select({
        machineId: session.machineId,
        count: sql<number>`count(*)`,
      })
      .from(session)
      .where(
        and(
          inArray(session.machineId, chunk),
          eq(session.kind, 'worker'),
          inArray(session.status, [...ACTIVE_WORKER_SESSION_STATUSES]),
        ),
      )
      .groupBy(session.machineId)
      .all();
    for (const row of rows) {
      if (row.machineId !== null) out.set(row.machineId, Number(row.count));
    }
  }
  return out;
}

export function homeMachineRejectReason(
  machineRow: {
    name: string;
    claudeCodeReport: ClaudeCodeReport | null;
    capabilities: MachineCapabilities | null;
  },
  agentRow: { provider: string | null | undefined; modelId: string | null | undefined },
  catalog?: ReadonlyArray<{ id: string; liveness?: 'alive' | 'dead' | 'unknown' }>,
): string | null {
  const runtime = stepRuntimeFor(agentRow.provider);
  if (!machineRuntimeClaimable(machineRow, runtime)) {
    return runtimeMissingReason(machineRowDisplayName(machineRow), runtime);
  }
  if (runtime === 'claude-code' && agentRow.modelId != null && agentRow.modelId !== '') {
    const report = machineRow.claudeCodeReport;
    const catalogEntry = catalog?.find((m) => m.id === agentRow.modelId);
    if (catalogEntry !== undefined && catalogEntry.liveness === 'dead') {
      return t('http.dispatch.model_delisted', {
        name: machineRowDisplayName(machineRow),
        model: agentRow.modelId,
      });
    }
    if (catalogEntry !== undefined) {
      return null;
    }
    if (report == null) {
      return t('http.dispatch.models_unreported', {
        name: machineRowDisplayName(machineRow),
        model: agentRow.modelId,
      });
    }
    if (!report.installed || !report.models.some((m) => m.id === agentRow.modelId)) {
      return t('http.dispatch.model_not_configured', {
        name: machineRowDisplayName(machineRow),
        model: agentRow.modelId,
      });
    }
  }
  return null;
}

export interface EligibilityInput {
  machine: {
    id: string;
    name: string;
    claudeCodeReport: ClaudeCodeReport | null;
    capabilities: MachineCapabilities | null;
  };
  agent: {
    machineId: string | null;
    requiredCapabilities: RequiredCapabilities | null | undefined;
  };
  model: { provider: string | null | undefined; modelId: string | null | undefined };
  catalog: ReadonlyArray<{ id: string; liveness?: 'alive' | 'dead' | 'unknown' }>;
  localProject: boolean;
  claudeRateBlocked: boolean;
  claudeSubscriptionMissing: boolean;
  devinSubscriptionMissing: boolean;
  antigravitySubscriptionMissing?: boolean;
  antigravityHostLogin?: boolean;
  githubPushMissing?: boolean;
  desiredHarnessVersions?: DesiredHarnessVersions | null;
}

export function githubPushCapable(
  capabilities: Pick<MachineCapabilities, 'githubPush'> | null | undefined,
  repo: string,
  now: number,
): boolean {
  const report = capabilities?.githubPush;
  if (report === undefined) return true;
  if (now - report.checkedAt > GITHUB_PUSH_REPORT_MAX_AGE_MS) return true;
  if (report.login === 'unauthenticated') return false;
  if (report.login !== 'ok') return true;
  const target = repo.toLowerCase();
  const entry = report.repos.find((item) => item.repo.toLowerCase() === target);
  if (entry === undefined) return true;
  if (now - entry.checkedAt > GITHUB_PUSH_REPORT_MAX_AGE_MS) return true;
  return entry.state !== 'no-write' && entry.state !== 'unauthenticated';
}

export function requiredGithubPushRepoForStep(input: {
  project: Pick<typeof project.$inferSelect, 'repoKind' | 'githubRepo'> | undefined;
  step: { kind: StepKind; prompt: string | null };
  todo: Pick<typeof todo.$inferSelect, 'output'>;
  agentTools: readonly string[];
}): string | null {
  if (isBuildStepKind(input.step.kind) && isInfoOutput(input.todo.output)) return null;
  const repoRef = githubRepoOfProject(input.project);
  if (repoRef === null) return null;
  if (!input.agentTools.includes(AGENT_TOOL_PUSH)) return null;
  const slug = `${repoRef.owner}/${repoRef.repo}`;
  if (
    input.step.kind === 'build' ||
    input.step.kind === 'session' ||
    (input.step.kind === 'merge' && parseLocalMergeInstruction(input.step.prompt) === null)
  ) {
    return slug;
  }
  if (
    input.step.kind === 'verify' &&
    parseVerifyPromptMeta(input.step.prompt)?.evidence !== 'attachments'
  ) {
    return slug;
  }
  return null;
}

export type MachineIneligibility =
  | {
      kind:
        | 'runner-outdated'
        | 'runtime'
        | 'local-path'
        | 'claude-blocked'
        | 'claude-login'
        | 'devin-subscription'
        | 'antigravity-subscription'
        | 'github-push';
    }
  | { kind: 'model'; reason: string }
  | { kind: 'capability'; missing: string[] }
  | {
      kind: 'harness-drift';
      runtime: HarnessRuntime;
      desiredVersion: string;
      reportedVersion?: string;
      status: HarnessDriftStatus;
    };

export function machineEligibility(input: EligibilityInput): MachineIneligibility | null {
  const { machine: machineRow, agent: agentRow, model } = input;
  const runtime = stepRuntimeFor(model.provider);
  if (
    runnerOutOfWindow(machineRow.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL) ||
    runnerCannotConnect(machineRow.capabilities, runtime, input.antigravityHostLogin === true)
  ) {
    return { kind: 'runner-outdated' };
  }
  if (input.desiredHarnessVersions != null) {
    const harnessRuntime = harnessRuntimeForProvider(model.provider);
    const drift = harnessDriftForRuntime(
      computeMachineHarnessDrift(machineRow, input.desiredHarnessVersions),
      harnessRuntime,
    );
    if (drift !== null) {
      return {
        kind: 'harness-drift',
        runtime: drift.runtime,
        desiredVersion: drift.desiredVersion,
        ...(drift.reportedVersion !== undefined ? { reportedVersion: drift.reportedVersion } : {}),
        status: drift.status,
      };
    }
  }
  if (!machineRuntimeClaimable(machineRow, runtime)) return { kind: 'runtime' };
  const modelReject =
    agentRow.machineId === machineRow.id
      ? null
      : homeMachineRejectReason(machineRow, model, input.catalog);
  if (modelReject !== null) return { kind: 'model', reason: modelReject };
  const missing = capabilityMissingLabels(
    missingCapabilityItems(machineRow, agentRow.requiredCapabilities),
  );
  if (missing.length > 0) return { kind: 'capability', missing };
  if (input.localProject && agentRow.machineId !== null && agentRow.machineId !== machineRow.id) {
    return { kind: 'local-path' };
  }
  if (runtime === 'claude-code' && input.claudeRateBlocked) return { kind: 'claude-blocked' };
  if (runtime === 'claude-code' && input.claudeSubscriptionMissing) return { kind: 'claude-login' };
  if (runtime === 'devin' && input.devinSubscriptionMissing) {
    return { kind: 'devin-subscription' };
  }
  if (runtime === 'antigravity' && input.antigravitySubscriptionMissing === true) {
    return { kind: 'antigravity-subscription' };
  }
  if (input.githubPushMissing === true) {
    return { kind: 'github-push' };
  }
  return null;
}
