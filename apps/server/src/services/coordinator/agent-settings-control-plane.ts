import type { HostToolDefinition } from '@cairn/oar-runtime';
import {
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  parseStoredCapabilities,
  TOOL_NAMES,
  type TopModel,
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
import type { Db } from '../../db/client.js';
import { chiefThread, machine, provider, session, team } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { proposeAction } from '../actions/proposal-store.js';
import { coordinatorProfile } from '../providers/routing-rules.js';
import { localeOfTeam } from '../system/user-locale.js';
import { harnessRuntimeForTeamProvider } from '../tasks/dispatch-eligibility.js';
import type { CoordinatorMcpDeps } from './oar-coordinator-mcp-validation.js';

export const SETTINGS_SNAPSHOT_TOOL_NAME = 'get_settings_snapshot';
const RUNTIME_INFO_TOOL_NAME = TOOL_NAMES.runtimeInfo;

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

interface CoordinatorRuntimeInfoAccount {
  readonly id: string;
  readonly label: string | null;
  readonly identity: string | null;
  readonly plan: string | null;
  readonly state: string;
  readonly paused: boolean;
  readonly hostLogin: boolean;
  readonly machineId: string;
  readonly machineName: string;
}

interface CoordinatorRuntimeInfo extends AgentSettingsSnapshot {
  readonly liveSession: {
    readonly sessionId: string;
    readonly threadId: string | null;
    readonly sessionRuntime: string | null;
    readonly modelChoice: TopModel | null;
    readonly harness: string | null;
    readonly vendor: AccountVendor | null;
    readonly accountId: string | null;
    readonly account: CoordinatorRuntimeInfoAccount | null;
  };
}

function buildCoordinatorRuntimeInfo(
  deps: Pick<CoordinatorMcpDeps, 'db' | 'store' | 'teamId' | 'sessionId' | 'threadId'>,
): CoordinatorRuntimeInfo {
  const snapshot = buildDesensitizedAgentSnapshot(deps.db, deps.teamId);
  const sessionRow = deps.db
    .select({ runtime: session.runtime })
    .from(session)
    .where(and(eq(session.id, deps.sessionId), eq(session.teamId, deps.teamId)))
    .get();
  const threadRow = deps.threadId
    ? deps.db
        .select({
          sessionRuntime: chiefThread.sessionRuntime,
          modelChoice: chiefThread.modelChoice,
        })
        .from(chiefThread)
        .where(and(eq(chiefThread.id, deps.threadId), eq(chiefThread.teamId, deps.teamId)))
        .get()
    : undefined;
  const sessionMeta = deps.store.readSessionMetadata(deps.sessionId);
  const boundAccountId = sessionMeta?.accountId?.trim() || null;
  const harness =
    sessionRow?.runtime ?? threadRow?.sessionRuntime ?? snapshot.coordinator.harness ?? null;
  const vendor = accountVendorOfHarnessRuntime(harness);

  let matchedAccount: CoordinatorRuntimeInfoAccount | null = null;
  if (vendor !== null) {
    const machineRows = deps.db
      .select({
        id: machine.id,
        name: machine.name,
        kind: machine.kind,
        capabilities: machine.capabilities,
      })
      .from(machine)
      .where(and(eq(machine.teamId, deps.teamId), isNull(machine.retiredAt)))
      .orderBy(asc(machine.name))
      .all();
    const orderedMachines = [
      ...machineRows.filter((m) => m.id === snapshot.coordinator.machineId),
      ...machineRows.filter((m) => m.kind === 'local' && m.id !== snapshot.coordinator.machineId),
      ...machineRows.filter((m) => m.kind !== 'local' && m.id !== snapshot.coordinator.machineId),
    ];
    for (const row of orderedMachines) {
      const pool = parseStoredCapabilities(row.capabilities)?.accounts?.[vendor];
      if (!pool || !Array.isArray(pool.accounts) || pool.accounts.length === 0) continue;
      const targetId = boundAccountId ?? pool.activeAccountId ?? null;
      if (targetId === null) continue;
      const found = pool.accounts.find((entry) => entry.id === targetId);
      if (found) {
        matchedAccount = {
          id: found.id,
          label: accountDisplayLabel(found),
          identity:
            typeof found.identity === 'string' && found.identity.trim() !== ''
              ? found.identity.trim()
              : null,
          plan:
            typeof found.plan === 'string' && found.plan.trim() !== '' ? found.plan.trim() : null,
          state: found.state,
          paused: found.paused === true,
          hostLogin: found.hostLogin === true,
          machineId: row.id,
          machineName: row.name,
        };
        break;
      }
    }
  }

  return {
    ...snapshot,
    liveSession: {
      sessionId: deps.sessionId,
      threadId: deps.threadId ?? null,
      sessionRuntime: sessionRow?.runtime ?? threadRow?.sessionRuntime ?? null,
      modelChoice: threadRow?.modelChoice ?? null,
      harness,
      vendor,
      accountId: boundAccountId ?? matchedAccount?.id ?? null,
      account: matchedAccount,
    },
  };
}

export function buildCoordinatorRuntimeInfoTool(deps: CoordinatorMcpDeps): HostToolDefinition {
  return {
    name: RUNTIME_INFO_TOOL_NAME,
    alwaysLoad: false,
    description:
      'Read-only desensitized runtime info for the current live Coordinator session (sessionId, thread sessionRuntime/modelChoice, bound accountId and matching account label/identity/plan/state for the current harness vendor) plus the desensitized team settings/quota snapshot. Never returns API keys, tokens, cookies, or secrets.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    invoke: async () => buildCoordinatorRuntimeInfo(deps),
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
      alwaysLoad: false,
      description:
        'Read-only desensitized snapshot of team agent tool permissions, active runtime/account, backup pool metadata, and quota summary. Never returns API keys, tokens, cookies, or secrets.',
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
