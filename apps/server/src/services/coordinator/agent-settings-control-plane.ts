import type { HostToolDefinition } from '@cairn/oar-runtime';
import {
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  canonicalHarnessWireModel,
  type HarnessRuntime,
  isAccountVendor,
  isAcpProviderId,
  parseAcpWireModel,
  parseStoredCapabilities,
  projectMergeConfigSchema,
} from '@cairn/shared';
import {
  AGENT_TOOL_GROUP_IDS,
  type AgentToolGroupId,
  type AgentToolSettingsEnvelope,
  CAIRN_API_OP_BY_ID,
  CAIRN_API_OPS,
  type CairnApiOpDef,
  evaluateAgentOpAccess,
  listAgentVisibleOps,
  normalizeAgentToolGroups,
  summarizeAgentToolPolicies,
} from '@cairn/shared/client-api';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { coordinatorProfile } from '../../accounts/providers/routing-rules.js';
import type { Db } from '../../db/client.js';
import { machine, project, provider, session, team } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { proposeAction } from '../../runtime/actions/proposal-store.js';
import { harnessRuntimeForTeamProvider } from '../../runtime/tasks/dispatch-eligibility.js';
import { localeOfTeam } from '../../system/user-locale.js';
import type { CoordinatorMcpDeps } from './oar-coordinator-mcp-validation.js';

export const SETTINGS_SNAPSHOT_TOOL_NAME = 'get_settings_snapshot';

export const patchAgentToolGroupsBodySchema = z
  .object({
    groups: z
      .object({
        'read-settings': z.boolean().optional(),
        'switch-runtime': z.boolean().optional(),
        'workspace-ops': z.boolean().optional(),
        'confirm-actions': z.boolean().optional(),
      })
      .strict(),
  })
  .strict();

export type PatchAgentToolGroupsBody = z.infer<typeof patchAgentToolGroupsBodySchema>;

export interface DesensitizedQuotaWindow {
  readonly name: string;
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

export interface DesensitizedAccountSummary {
  readonly id: string;
  readonly label: string | null;
  readonly state: string;
  readonly paused: boolean;
  readonly plan: string | null;
  readonly active: boolean;
  readonly quotaWindows: DesensitizedQuotaWindow[];
}

export interface DesensitizedVendorPool {
  readonly vendor: string;
  readonly activeAccountId: string | null;
  readonly accountCount: number;
  readonly backupCount: number;
  readonly accounts: DesensitizedAccountSummary[];
}

export interface DesensitizedMachineSnapshot {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly online: boolean;
  readonly acceptsAutoDispatch: boolean;
  readonly accountPools: DesensitizedVendorPool[];
}

export interface DesensitizedProviderSummary {
  readonly id: string;
  readonly providerId: string;
  readonly label: string;
  readonly kind: string;
  readonly hasKey: boolean;
}

export interface DesensitizedProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly repoKind: string | null;
  readonly githubRepo: string | null;
  readonly baseBranch: string | null;
  readonly shipInstruction: string | null;
  readonly landingMode: string;
  readonly proactivity: string;
  readonly archived: boolean;
}

export interface AgentSettingsSnapshot {
  readonly agentTools: AgentToolSettingsEnvelope;
  readonly coordinator: {
    readonly harness: string | null;
    readonly provider: string | null;
    readonly modelId: string | null;
    readonly thinkingLevel: string | null;
    readonly machineId: string | null;
  };
  readonly activeAccount: {
    readonly vendor: string | null;
    readonly accountId: string | null;
    readonly label: string | null;
    readonly machineId: string | null;
    readonly machineName: string | null;
  } | null;
  readonly machines: DesensitizedMachineSnapshot[];
  readonly providers: DesensitizedProviderSummary[];
  readonly projects: DesensitizedProjectSummary[];
  readonly quotaSummary: {
    readonly machineCount: number;
    readonly onlineMachineCount: number;
    readonly totalAccounts: number;
    readonly activeAccounts: number;
    readonly limitedAccounts: number;
    readonly pausedAccounts: number;
    readonly vendors: Array<{
      readonly vendor: string;
      readonly totalAccounts: number;
      readonly usableAccounts: number;
      readonly limitedAccounts: number;
    }>;
  };
}

export function readAgentToolGroups(
  db: Pick<Db, 'select'>,
  teamId: string,
): Record<AgentToolGroupId, boolean> {
  const row = db
    .select({ agentToolGroups: team.agentToolGroups })
    .from(team)
    .where(eq(team.id, teamId))
    .get();
  return normalizeAgentToolGroups(row?.agentToolGroups ?? null);
}

export function readAgentToolSettings(
  db: Pick<Db, 'select'>,
  teamId: string,
  ops: readonly CairnApiOpDef[] = CAIRN_API_OPS,
): AgentToolSettingsEnvelope {
  const groups = readAgentToolGroups(db, teamId);
  return {
    groups,
    policySummary: summarizeAgentToolPolicies(groups, ops),
  };
}

export function updateAgentToolGroups(
  db: Pick<Db, 'select' | 'update'>,
  teamId: string,
  patch: Partial<Record<AgentToolGroupId, boolean>>,
  ops: readonly CairnApiOpDef[] = CAIRN_API_OPS,
): AgentToolSettingsEnvelope {
  const current = readAgentToolGroups(db, teamId);
  const next = normalizeAgentToolGroups({ ...current });
  for (const groupId of AGENT_TOOL_GROUP_IDS) {
    const value = patch[groupId];
    if (typeof value === 'boolean') {
      next[groupId] = value;
    }
  }
  db.update(team).set({ agentToolGroups: next }).where(eq(team.id, teamId)).run();
  return {
    groups: next,
    policySummary: summarizeAgentToolPolicies(next, ops),
  };
}

function accountDisplayLabel(entry: {
  readonly id: string;
  readonly identity?: string | null;
  readonly label?: string | null;
}): string {
  const identity = typeof entry.identity === 'string' ? entry.identity.trim() : '';
  if (identity.includes('@')) return identity;
  const label = typeof entry.label === 'string' ? entry.label.trim() : '';
  if (label !== '') return label;
  if (identity !== '') return identity;
  return entry.id;
}

export function buildDesensitizedAgentSnapshot(
  db: Pick<Db, 'select'>,
  teamId: string,
): AgentSettingsSnapshot {
  const agentTools = readAgentToolSettings(db, teamId);
  const profile = coordinatorProfile(db, teamId);
  const harness =
    profile?.provider != null
      ? (harnessRuntimeForTeamProvider(db, teamId, profile.provider) ?? null)
      : null;

  const machineRows = db
    .select({
      id: machine.id,
      name: machine.name,
      kind: machine.kind,
      online: machine.online,
      acceptsAutoDispatch: machine.acceptsAutoDispatch,
      capabilities: machine.capabilities,
    })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.name))
    .all();

  let totalAccounts = 0;
  let activeAccounts = 0;
  let limitedAccounts = 0;
  let pausedAccounts = 0;
  const vendorStats = new Map<
    string,
    { totalAccounts: number; usableAccounts: number; limitedAccounts: number }
  >();
  let activeAccount: AgentSettingsSnapshot['activeAccount'] = null;

  const machines: DesensitizedMachineSnapshot[] = machineRows.map((row) => {
    const caps = parseStoredCapabilities(row.capabilities);
    const accountPools: DesensitizedVendorPool[] = [];
    const accountsRecord = caps?.accounts ?? {};
    for (const [vendor, pool] of Object.entries(accountsRecord) as Array<
      [AccountVendor, NonNullable<(typeof accountsRecord)[AccountVendor]>]
    >) {
      if (!pool || !Array.isArray(pool.accounts)) continue;
      const stats = vendorStats.get(vendor) ?? {
        totalAccounts: 0,
        usableAccounts: 0,
        limitedAccounts: 0,
      };
      const summaries: DesensitizedAccountSummary[] = pool.accounts.map((entry) => {
        const isActive = pool.activeAccountId === entry.id;
        const isPaused = entry.paused === true;
        const isLimited = entry.state === 'limited';
        totalAccounts += 1;
        stats.totalAccounts += 1;
        if (isActive) activeAccounts += 1;
        if (isLimited) {
          limitedAccounts += 1;
          stats.limitedAccounts += 1;
        }
        if (isPaused) pausedAccounts += 1;
        if (!isPaused && !isLimited && entry.state !== 'signed-out' && entry.state !== 'expired') {
          stats.usableAccounts += 1;
        }
        if (activeAccount === null && isActive) {
          activeAccount = {
            vendor,
            accountId: entry.id,
            label: accountDisplayLabel(entry),
            machineId: row.id,
            machineName: row.name,
          };
        }
        const quotaWindows: DesensitizedQuotaWindow[] = (entry.usage?.windows ?? []).map((w) => ({
          name: w.name,
          usedPercent: w.usedPercent,
          ...(typeof w.resetsAt === 'string' && w.resetsAt !== '' ? { resetsAt: w.resetsAt } : {}),
        }));
        return {
          id: entry.id,
          label: accountDisplayLabel(entry),
          state: entry.state,
          paused: isPaused,
          plan: typeof entry.plan === 'string' && entry.plan.trim() !== '' ? entry.plan : null,
          active: isActive,
          quotaWindows,
        };
      });
      vendorStats.set(vendor, stats);
      accountPools.push({
        vendor,
        activeAccountId: pool.activeAccountId ?? null,
        accountCount: summaries.length,
        backupCount: Math.max(0, summaries.length - (pool.activeAccountId ? 1 : 0)),
        accounts: summaries,
      });
    }
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      online: row.online,
      acceptsAutoDispatch: row.acceptsAutoDispatch,
      accountPools,
    };
  });

  const providerRows = db
    .select({
      id: provider.id,
      providerId: provider.providerId,
      label: provider.label,
      kind: provider.kind,
      apiKeyCipher: provider.apiKeyCipher,
    })
    .from(provider)
    .where(eq(provider.teamId, teamId))
    .orderBy(asc(provider.providerId))
    .all();

  const providers: DesensitizedProviderSummary[] = providerRows.map((row) => ({
    id: row.id,
    providerId: row.providerId,
    label: row.label,
    kind: row.kind,
    hasKey: row.apiKeyCipher !== null,
  }));

  const projectRows = db
    .select({
      id: project.id,
      name: project.name,
      description: project.description,
      repoKind: project.repoKind,
      githubRepo: project.githubRepo,
      baseBranch: project.baseBranch,
      shipInstruction: project.shipInstruction,
      autonomy: project.autonomy,
      archivedAt: project.archivedAt,
    })
    .from(project)
    .where(eq(project.teamId, teamId))
    .orderBy(asc(project.name))
    .all();

  const projects: DesensitizedProjectSummary[] = projectRows.map((row) => {
    const mergeCfg = projectMergeConfigSchema.parse(row.autonomy ?? {});
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? null,
      repoKind: row.repoKind ?? null,
      githubRepo: row.githubRepo ?? null,
      baseBranch: row.baseBranch ?? null,
      shipInstruction: row.shipInstruction ?? null,
      landingMode: mergeCfg.landingMode,
      proactivity: mergeCfg.proactivity,
      archived: row.archivedAt !== null,
    };
  });

  return {
    agentTools,
    coordinator: {
      harness,
      provider: profile?.provider ?? null,
      modelId: profile?.modelId ?? null,
      thinkingLevel: profile?.thinkingLevel ?? null,
      machineId: profile?.machineId ?? null,
    },
    activeAccount,
    machines,
    providers,
    projects,
    quotaSummary: {
      machineCount: machines.length,
      onlineMachineCount: machines.filter((m) => m.online).length,
      totalAccounts,
      activeAccounts,
      limitedAccounts,
      pausedAccounts,
      vendors: [...vendorStats.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([vendor, stats]) => ({ vendor, ...stats })),
    },
  };
}

function sanitizeIdentityToken(raw: string | null | undefined, fallback: string): string {
  const cleaned = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  return cleaned === '' ? fallback : cleaned;
}

export interface CoordinatorRuntimeInfo {
  readonly runtime: string;
  readonly harness: string;
  readonly vendor: AccountVendor | null;
  readonly model: string | null;
  readonly machine: string;
  readonly accountId: string | null;
  readonly activeAccount: string;
}

export interface CoordinatorRuntimeMetadataStore {
  readonly readSessionMetadata: (sessionId: string) => {
    readonly model?: string | undefined;
    readonly accountId?: string | undefined;
    readonly nativeSessionAccountId?: string | undefined;
  } | null;
}

export interface ResolveCoordinatorRuntimeInfoOptions {
  readonly runtime?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly accountId?: string | null | undefined;
  readonly machineId?: string | null | undefined;
  readonly sessionId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly store?: CoordinatorRuntimeMetadataStore | undefined;
}

function nonEmptyTrimmed(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

function resolveRuntimeVendor(
  rawHarness: string | null,
  resolvedModel: string | null,
  profileProvider: string | null | undefined,
): AccountVendor | null {
  if (rawHarness !== null) {
    const direct = accountVendorOfHarnessRuntime(rawHarness as HarnessRuntime);
    if (direct !== null) return direct;
  }
  if (rawHarness === 'acp' || isAcpProviderId(profileProvider)) {
    const acpAgentId =
      parseAcpWireModel(resolvedModel)?.agentId ??
      (isAcpProviderId(profileProvider)
        ? parseAcpWireModel(profileProvider)?.agentId
        : undefined) ??
      null;
    if (acpAgentId !== null) {
      if (isAccountVendor(acpAgentId)) return acpAgentId;
      if (acpAgentId.endsWith('-acp')) {
        const stripped = acpAgentId.slice(0, -'-acp'.length);
        const mapped = accountVendorOfHarnessRuntime(stripped);
        if (mapped !== null) return mapped;
      }
    }
  }
  return null;
}

export function resolveCoordinatorRuntimeInfo(
  db: Pick<Db, 'select'>,
  teamId: string,
  opts: ResolveCoordinatorRuntimeInfoOptions = {},
): CoordinatorRuntimeInfo {
  const sessionId = nonEmptyTrimmed(opts.sessionId);
  const threadId = nonEmptyTrimmed(opts.threadId);
  const activeSession =
    sessionId !== null
      ? db
          .select({
            id: session.id,
            runtime: session.runtime,
            machineId: session.machineId,
          })
          .from(session)
          .where(and(eq(session.id, sessionId), eq(session.teamId, teamId)))
          .get()
      : threadId !== null
        ? db
            .select({
              id: session.id,
              runtime: session.runtime,
              machineId: session.machineId,
            })
            .from(session)
            .where(
              and(
                eq(session.teamId, teamId),
                eq(session.kind, 'coordinator'),
                eq(session.dispatchClientMessageId, threadId),
              ),
            )
            .get()
        : undefined;
  const sessionMeta =
    activeSession !== undefined && opts.store !== undefined
      ? opts.store.readSessionMetadata(activeSession.id)
      : null;

  const profile = coordinatorProfile(db, teamId);
  const rawHarness =
    nonEmptyTrimmed(opts.runtime) ??
    nonEmptyTrimmed(activeSession?.runtime) ??
    (profile?.provider != null
      ? (harnessRuntimeForTeamProvider(db, teamId, profile.provider) ?? null)
      : null);
  const harness = sanitizeIdentityToken(rawHarness, 'unknown');
  const explicitOrSessionModel = nonEmptyTrimmed(opts.model) ?? nonEmptyTrimmed(sessionMeta?.model);
  const profileModel =
    profile?.modelId != null
      ? rawHarness === 'acp' && isAcpProviderId(profile.provider)
        ? canonicalHarnessWireModel('acp', profile.modelId, profile.provider)
        : nonEmptyTrimmed(profile.modelId)
      : null;
  const hasExplicitOrActiveRuntime =
    nonEmptyTrimmed(opts.runtime) !== null || activeSession !== undefined;
  const profileMatchesActiveRuntime =
    profile?.provider != null &&
    rawHarness !== null &&
    harnessRuntimeForTeamProvider(db, teamId, profile.provider) === rawHarness;
  const model =
    explicitOrSessionModel ??
    (!hasExplicitOrActiveRuntime || profileMatchesActiveRuntime ? profileModel : null);

  const vendor = resolveRuntimeVendor(
    rawHarness,
    model,
    !hasExplicitOrActiveRuntime || profileMatchesActiveRuntime ? profile?.provider : null,
  );

  const boundAccountId =
    nonEmptyTrimmed(opts.accountId) ??
    nonEmptyTrimmed(sessionMeta?.nativeSessionAccountId) ??
    nonEmptyTrimmed(sessionMeta?.accountId);

  const machines = db
    .select({
      id: machine.id,
      name: machine.name,
      kind: machine.kind,
      capabilities: machine.capabilities,
    })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.name))
    .all();

  const requestedMachineId =
    nonEmptyTrimmed(opts.machineId) ??
    nonEmptyTrimmed(activeSession?.machineId) ??
    nonEmptyTrimmed(profile?.machineId);
  const preferredMachine =
    (requestedMachineId !== null ? machines.find((m) => m.id === requestedMachineId) : undefined) ??
    (vendor !== null
      ? machines.find(
          (m) =>
            m.kind === 'local' &&
            (parseStoredCapabilities(m.capabilities)?.accounts?.[vendor]?.accounts.length ?? 0) > 0,
        )
      : undefined) ??
    machines.find((m) => m.kind === 'local') ??
    machines[0];

  const orderedMachines =
    preferredMachine !== undefined
      ? [preferredMachine, ...machines.filter((m) => m.id !== preferredMachine.id)]
      : machines;

  let resolvedMachine = preferredMachine;
  let resolvedAccountId: string | null = boundAccountId;
  let activeLabel: string | null = null;

  if (boundAccountId !== null && vendor !== null) {
    for (const candidateMachine of orderedMachines) {
      const pool = parseStoredCapabilities(candidateMachine.capabilities)?.accounts?.[vendor];
      const found = pool?.accounts.find((entry) => entry.id === boundAccountId);
      if (found !== undefined) {
        resolvedMachine = candidateMachine;
        resolvedAccountId = found.id;
        activeLabel = sanitizeIdentityToken(accountDisplayLabel(found), found.id);
        break;
      }
    }
    if (activeLabel === null) {
      activeLabel = sanitizeIdentityToken(boundAccountId, 'none');
    }
  } else if (boundAccountId !== null) {
    activeLabel = sanitizeIdentityToken(boundAccountId, 'none');
  } else if (vendor !== null) {
    for (const candidateMachine of orderedMachines) {
      const pool = parseStoredCapabilities(candidateMachine.capabilities)?.accounts?.[vendor];
      if (!pool?.activeAccountId) continue;
      const found = pool.accounts.find((entry) => entry.id === pool.activeAccountId);
      if (found !== undefined) {
        resolvedMachine = candidateMachine;
        resolvedAccountId = found.id;
        activeLabel = sanitizeIdentityToken(accountDisplayLabel(found), found.id);
        break;
      }
    }
  }

  return {
    runtime: harness,
    harness,
    vendor,
    model,
    machine: sanitizeIdentityToken(resolvedMachine?.name ?? resolvedMachine?.id, 'local'),
    accountId: resolvedAccountId,
    activeAccount: activeLabel ?? 'none',
  };
}

export type AgentDispatchResult =
  | { readonly status: 'allowed'; readonly opId: string }
  | {
      readonly status: 'pending_confirmation';
      readonly opId: string;
      readonly proposalId: string;
      readonly created: boolean;
    };

export function dispatchAgentToolOp(
  deps: {
    readonly db: Db;
    readonly teamId: string;
    readonly threadId?: string | null;
    readonly scopeProjectId?: string | null;
  },
  input: {
    readonly opId: string;
    readonly args?: Record<string, unknown>;
    readonly ops?: readonly CairnApiOpDef[];
  },
): AgentDispatchResult {
  const op =
    input.ops !== undefined
      ? input.ops.find((candidate) => candidate.id === input.opId)
      : CAIRN_API_OP_BY_ID.get(input.opId);
  if (!op) {
    throw new HttpError(404, `Unknown agent tool operation: ${input.opId}`, 'unknown_op');
  }
  const groups = readAgentToolGroups(deps.db, deps.teamId);
  const access = evaluateAgentOpAccess(op, groups);
  if (!access.allowed) {
    if (access.reason === 'forbidden_op') {
      throw new HttpError(
        403,
        `Operation ${op.id} is permanently blocked for agents for safety`,
        'forbidden_op',
      );
    }
    if (access.reason === 'group_disabled') {
      throw new HttpError(
        403,
        `Operation ${op.id} is disabled by agent tool group "${access.group}"`,
        'group_disabled',
      );
    }
    if (!deps.threadId) {
      throw new HttpError(
        403,
        `Operation ${op.id} requires owner confirmation via action proposal`,
        'requires_confirmation',
      );
    }
    const targetId =
      typeof input.args?.targetId === 'string' && input.args.targetId.trim() !== ''
        ? input.args.targetId.trim()
        : op.id;
    const proposed = proposeAction(deps.db, {
      teamId: deps.teamId,
      actionId: op.id,
      targetId,
      input: input.args ?? {},
      threadId: deps.threadId,
      scopeProjectId: deps.scopeProjectId ?? null,
      locale: localeOfTeam(deps.db),
    });
    return {
      status: 'pending_confirmation',
      opId: op.id,
      proposalId: proposed.proposalId,
      created: proposed.created,
    };
  }
  return { status: 'allowed', opId: op.id };
}

export function buildAgentSettingsControlPlaneTools(
  deps: CoordinatorMcpDeps,
): HostToolDefinition[] {
  const groups = readAgentToolGroups(deps.db, deps.teamId);
  const visible = listAgentVisibleOps(groups);
  const canReadSnapshot = visible.some((op) => op.id === 'settings.agent-snapshot');
  if (!canReadSnapshot) {
    return [];
  }
  return [
    {
      name: SETTINGS_SNAPSHOT_TOOL_NAME,
      description:
        'Read-only desensitized snapshot of team agent tool permissions, active runtime/account, backup pool metadata, project configs (shipInstruction, landingMode, proactivity, baseBranch), and quota summary. Never returns API keys, tokens, cookies, localPath, or secrets.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      invoke: async () => {
        dispatchAgentToolOp(
          {
            db: deps.db,
            teamId: deps.teamId,
            threadId: deps.threadId ?? null,
            scopeProjectId: deps.projectId ?? null,
          },
          { opId: 'settings.agent-snapshot' },
        );
        return buildDesensitizedAgentSnapshot(deps.db, deps.teamId);
      },
    },
  ];
}

export const FORBIDDEN_COORDINATOR_TOOL_NAMES: ReadonlySet<string> = new Set(
  CAIRN_API_OPS.filter((op) => op.agentPolicy.risk === 'forbid').map((op) => op.id),
);
