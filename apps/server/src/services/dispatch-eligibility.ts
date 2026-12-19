import { isOarHarnessRuntimeId, resolveOarHarnessRuntime } from '@cairn/oar-runtime';
import {
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  type ClaudeCodeReport,
  type HarnessRuntime,
  isAcpProviderId,
  isBackendRuntimeId,
  isHarnessRuntime,
  MACHINE_RUNTIMES,
  type MachineCapabilities,
  type MachineRuntime,
  type RequiredCapabilities,
  type RunnerOs,
  runnerOsOf,
  runsLegacyMacSandbox,
  toHarnessRuntime,
} from '@cairn/shared';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { machine, provider, session } from '../db/schema.js';
import { type MachineRuntimeFacts, machineRuntimeAvailable } from './runtime-availability.js';

export function workerToolsRefusal(runtime: string): string | null {
  if (runtime === 'pi' || !isOarHarnessRuntimeId(runtime)) return null;
  return resolveOarHarnessRuntime(runtime).refusedSessionOptions?.mcpServers ?? null;
}

export function stepRuntimeFor(agentProvider: string | null | undefined): MachineRuntime {
  if (agentProvider === 'claude-code' || agentProvider === 'claude') return 'claude-code';
  if (agentProvider === 'acp' || isAcpProviderId(agentProvider)) return 'acp';
  if (isBackendRuntimeId(agentProvider)) return agentProvider;
  return 'pi';
}

export function harnessRuntimeForProvider(
  agentProvider: string | null | undefined,
): HarnessRuntime {
  if (agentProvider === 'opencode-go') return 'opencode';
  if (agentProvider === 'acp' || isAcpProviderId(agentProvider)) return 'acp';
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
        (entry) => entry.state === 'signed-in' || entry.state === 'limited',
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
  if (harness === 'acp') {
    return (
      machineRow.capabilities?.acp?.agents.some((entry) => entry.status === 'available') === true
    );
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
    ...(machineRow.capabilities?.acp?.agents ?? []).flatMap((agent) =>
      agent.status === 'available' ? (agent.models ?? []).map((m) => m.id) : [],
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
