import {
  DEFAULT_GIT_AUTO_ARCHIVE_MERGED,
  DEFAULT_GIT_AUTO_FIX_NEW_PRS,
  DEFAULT_GIT_BRANCH_PREFIX,
  globalCoordinatorThread,
  type MachineRecord,
  type MachineRunningThread,
  machineStrain,
  prPanelListSchema,
  type SkillSourceStatus,
  skillRecordSchema,
  type TasksQuery,
  type TodoRecord,
  type TodoSection,
  tasksQuerySchema,
} from '@cairn/shared';
import { sortArchivedTodosDesc, sortByTimestampDesc } from '@cairn/shared/recency-order';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getModelRouting } from '../accounts/providers/model-routing.js';
import { getModelSources, getProvidersEnvelope } from '../accounts/providers/providers.js';
import { routingRuleIssues } from '../accounts/providers/routing-rule-issues.js';
import {
  listRoutingSettings,
  type TeamRoutingSnapshot,
} from '../accounts/providers/routing-rules.js';
import { readTopModels } from '../accounts/providers/top-models.js';
import { getActiveTopModelsOrganizeJob } from '../accounts/providers/top-models-organize-jobs.js';
import type { Db } from '../db/client.js';
import {
  machine,
  project,
  provider,
  routingRule,
  session,
  skillState,
  team,
  todo,
} from '../db/schema.js';
import { toTeamRecord } from '../db/seed.js';
import { githubLoginOf } from '../integrations/github-connection.js';
import { listUnreadEntityIds } from '../integrations/notifications/notifications.js';
import { skillSourceStatus } from '../integrations/skill-import.js';
import { skillLifecycles } from '../integrations/skill-lifecycle.js';
import { readAllSkillSources, type SkillSourceRecord } from '../integrations/skill-source-store.js';
import { scanTeamSkillsWithMeta } from '../integrations/skills.js';
import { nowMs } from '../lib/ids.js';
import { getTeamDesiredHarnessVersions } from '../machines/desired-harness-versions.js';
import { selectActiveTeamMachines } from '../machines/machine-display.js';
import { machineRunningCounts, toMachineRecord } from '../machines/machines.js';
import { svcOf } from '../routes/helpers.js';
import { bootstrapChiefEnvelopes } from '../runtime/coordinator/coordinator-envelope.js';
import { listChiefThreads } from '../runtime/coordinator/service.js';
import { includingArchived } from '../runtime/tasks/active-records.js';
import { listTasks } from '../runtime/tasks/tasks.js';
import { listThreadPrs } from '../runtime/tasks/thread-pr.js';
import { toTodoRecords } from '../runtime/tasks/todos.js';
import { toProjectRecord } from '../state/projects/git.js';
import { listedProjects } from '../state/projects/project-scope.js';
import type { AppContext } from './context.js';

export function listTeamProjects(
  ctx: AppContext,
  teamId: string,
  origin: string,
  opts: { includeArchived: boolean },
) {
  const rows = ctx.db
    .select()
    .from(project)
    .where(
      and(
        listedProjects(teamId),
        opts.includeArchived ? includingArchived() : isNull(project.archivedAt),
      ),
    )
    .all();
  const records = rows.map((r) => toProjectRecord(r, origin));
  if (!opts.includeArchived) return records;
  const active = records.filter((r) => r.archivedAt == null);
  const archived = sortByTimestampDesc(
    records.filter((r) => r.archivedAt != null),
    (r) => r.archivedAt,
    (r) => r.id,
  );
  return [...active, ...archived];
}

function runningThreadsByMachine(db: Db, teamId: string): Map<string, MachineRunningThread[]> {
  const rows = db
    .select({
      machineId: session.machineId,
      threadId: todo.id,
      title: todo.title,
      projectId: todo.projectId,
      startedAt: session.createdAt,
      lastProgressAt: session.updatedAt,
    })
    .from(session)
    .innerJoin(todo, eq(todo.latestBuildId, session.id))
    .innerJoin(machine, eq(session.machineId, machine.id))
    .where(
      and(
        eq(session.kind, 'worker'),
        inArray(session.status, ['opening', 'active', 'stopping']),
        eq(machine.teamId, teamId),
        eq(todo.teamId, teamId),
        isNull(todo.archivedAt),
      ),
    )
    .all();
  const grouped = new Map<string, Map<string, MachineRunningThread>>();
  for (const row of rows) {
    if (row.machineId === null) continue;
    const perMachine = grouped.get(row.machineId) ?? new Map<string, MachineRunningThread>();
    const existing = perMachine.get(row.threadId);
    if (existing === undefined) {
      perMachine.set(row.threadId, {
        threadId: row.threadId,
        title: row.title,
        projectId: row.projectId,
        startedAt: row.startedAt,
        lastProgressAt: row.lastProgressAt,
      });
    } else {
      existing.startedAt = Math.min(existing.startedAt, row.startedAt);
      existing.lastProgressAt = Math.max(existing.lastProgressAt ?? 0, row.lastProgressAt);
    }
    grouped.set(row.machineId, perMachine);
  }
  return new Map(
    [...grouped.entries()].map(([machineId, threads]) => [
      machineId,
      [...threads.values()].sort((a, b) => a.startedAt - b.startedAt),
    ]),
  );
}

export function listTeamMachines(
  ctx: AppContext,
  teamId: string,
  preloadedMachines?: readonly (typeof machine.$inferSelect)[],
) {
  const rows = preloadedMachines ?? selectActiveTeamMachines(ctx.db, teamId);
  const running = runningThreadsByMachine(ctx.db, teamId);
  const runningCounts = machineRunningCounts(
    ctx.db,
    rows.map((r) => r.id),
  );
  const desiredHarnessVersions = getTeamDesiredHarnessVersions(ctx.db, teamId);
  const now = nowMs();
  return rows.map((r) => {
    const record = toMachineRecord(r, runningCounts.get(r.id) ?? 0, desiredHarnessVersions);
    return {
      ...record,
      starting: !r.online && ctx.machineHub.isStarting(r.id, now),
      running: running.get(r.id) ?? [],
      queued: [] as NonNullable<MachineRecord['queued']>,
      strain: machineStrain(record.capabilities?.hardware),
    };
  });
}

export function listTeamSkills(ctx: AppContext, teamId: string) {
  const skills = scanTeamSkillsWithMeta(ctx);
  const stateRows = ctx.db.select().from(skillState).all();
  const stateById = new Map(stateRows.map((r) => [r.skillId, r]));
  const lifecycles = skillLifecycles(
    ctx.db,
    skills.filter((s) => s.computerName === undefined),
    nowMs(),
    stateById,
  );
  const skillSources = readAllSkillSources(ctx.skillSourcesPath);
  return skills.map((s) => {
    const lifecycle = s.computerName === undefined ? lifecycles.get(s.id) : undefined;
    const st = stateById.get(s.id);
    return skillRecordSchema.parse({
      id: s.id,
      teamId,
      name: s.name,
      description: s.description,
      enabled: st?.enabled ?? true,
      origin: st?.origin ?? 'cairn',
      sourceHarness: st?.sourceHarness ?? null,
      sourceMachineId: st?.sourceMachineId ?? null,
      machineIds: st?.machineIds ?? null,
      ...(s.computerName !== undefined ? { computerName: s.computerName } : {}),
      ...withSkillSource(ctx, teamId, s, skillSources),
      ...(lifecycle !== undefined ? { lifecycle } : {}),
    });
  });
}

export function withSkillSource(
  ctx: AppContext,
  teamId: string,
  skill: { id: string; dir: string; computerName?: string },
  preloadedSources?: Readonly<Record<string, SkillSourceRecord>>,
): { source?: SkillSourceStatus } {
  if (skill.computerName !== undefined) return {};
  const source = skillSourceStatus(
    ctx.skillSourcesPath,
    teamId,
    skill.id,
    skill.dir,
    preloadedSources,
  );
  return source === undefined ? {} : { source };
}

export function readTeamRoutingSettings(
  ctx: AppContext,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
) {
  const resolvedSnapshot: TeamRoutingSnapshot =
    snapshot?.routingRules !== undefined
      ? snapshot
      : {
          ...snapshot,
          routingRules: ctx.db
            .select()
            .from(routingRule)
            .where(eq(routingRule.teamId, teamId))
            .orderBy(asc(routingRule.use))
            .all(),
        };
  return {
    ...listRoutingSettings(ctx.db, teamId, resolvedSnapshot),
    ruleIssues: routingRuleIssues(ctx.db, teamId, resolvedSnapshot),
  };
}

function normalizeProviderOrder(stored: unknown): string[] | null {
  return Array.isArray(stored) && stored.every((key) => typeof key === 'string') ? stored : null;
}

export type BootstrapMode = 'full' | 'skeleton';

type TodoTaskEntry = Extract<TasksQuery['entries'][number], { kind: 'todo' }>;

function trimTodoForSkeleton(record: TodoRecord): TodoRecord {
  const { request: _request, decisions: _decisions, ...rest } = record;
  return {
    ...rest,
    spec: '',
    buildHistory: [],
  };
}

function trimTodoTaskEntryForSkeleton(entry: TodoTaskEntry): TodoTaskEntry {
  const { request: _request, decisions: _decisions, ...rest } = entry;
  return {
    ...rest,
    spec: '',
    buildHistory: [],
  };
}

function summarizeMachineCapabilities(
  capabilities: MachineRecord['capabilities'],
): MachineRecord['capabilities'] {
  if (capabilities == null) return capabilities;
  return {
    ...(capabilities.osPlatform !== undefined ? { osPlatform: capabilities.osPlatform } : {}),
    ...(capabilities.osDistribution !== undefined
      ? { osDistribution: capabilities.osDistribution }
      : {}),
    ...(capabilities.osVersion !== undefined ? { osVersion: capabilities.osVersion } : {}),
    ...(capabilities.arch !== undefined ? { arch: capabilities.arch } : {}),
    ...(capabilities.computerName !== undefined ? { computerName: capabilities.computerName } : {}),
    ...(capabilities.hostname !== undefined ? { hostname: capabilities.hostname } : {}),
    ...(capabilities.hardware !== undefined ? { hardware: capabilities.hardware } : {}),
    ...(capabilities.executor !== undefined ? { executor: capabilities.executor } : {}),
    ...(capabilities.ownBrowser !== undefined ? { ownBrowser: capabilities.ownBrowser } : {}),
    ...(capabilities.computerKind !== undefined ? { computerKind: capabilities.computerKind } : {}),
    ...(capabilities.runnerProtocolVersion !== undefined
      ? { runnerProtocolVersion: capabilities.runnerProtocolVersion }
      : {}),
    ...(capabilities.runnerReleaseVersion !== undefined
      ? { runnerReleaseVersion: capabilities.runnerReleaseVersion }
      : {}),
    ...(capabilities.runnerAutoUpdate !== undefined
      ? { runnerAutoUpdate: capabilities.runnerAutoUpdate }
      : {}),
    ...(capabilities.workspaceDisk !== undefined
      ? { workspaceDisk: capabilities.workspaceDisk }
      : {}),
    ...(capabilities.cleanup !== undefined ? { cleanup: capabilities.cleanup } : {}),
    ...(capabilities.desktop !== undefined ? { desktop: capabilities.desktop } : {}),
    ...(capabilities.transcribe !== undefined ? { transcribe: capabilities.transcribe } : {}),
    ...(capabilities.tts !== undefined ? { tts: capabilities.tts } : {}),
    ...(capabilities.devin !== undefined
      ? { devin: (({ models: _models, ...rest }) => rest)(capabilities.devin) }
      : {}),
    ...(capabilities.runtimes !== undefined
      ? {
          runtimes: capabilities.runtimes.map(({ models: _models, ...rest }) => rest),
        }
      : {}),
    ...(capabilities.acp !== undefined
      ? {
          acp: {
            agents: capabilities.acp.agents.map((agent) =>
              agent.status === 'available'
                ? (({ models: _models, ...rest }) => rest)(agent)
                : agent,
            ),
          },
        }
      : {}),
    ...(capabilities.accounts !== undefined ? { accounts: capabilities.accounts } : {}),
    mcpServers: [],
    skills: [],
  };
}

export async function buildBootstrapPayload(
  ctx: AppContext,
  opts: { teamId: string; origin: string; mode?: BootstrapMode },
) {
  const skeleton = opts.mode === 'skeleton';
  const now = nowMs();
  const svc = {
    ...svcOf(ctx),
    homeDir: ctx.homeDir,
  };
  const keysvc = { db: ctx.db, box: ctx.secretBox };
  const teamRow = ctx.db.select().from(team).where(eq(team.id, ctx.team.id)).get();
  const teams = teamRow === undefined ? [] : [toTeamRecord(teamRow)];
  const notificationDeps = {
    db: ctx.db,
    hub: ctx.hub,
    user: ctx.user,
    vapidKeys: ctx.vapidKeys,
  };
  const { teamId } = opts;
  const targetTeamRow =
    teamId === ctx.team.id ? teamRow : ctx.db.select().from(team).where(eq(team.id, teamId)).get();
  const providerOrder = normalizeProviderOrder(targetTeamRow?.providerOrder);
  const defaultMachineId = targetTeamRow?.defaultMachineId ?? null;
  const allProjectRows = ctx.db
    .select()
    .from(project)
    .where(and(eq(project.teamId, teamId), includingArchived()))
    .all();
  const projects = allProjectRows
    .filter((row) => row.personalOwnerId === null)
    .map((row) => toProjectRecord(row, opts.origin));
  const archivedProjectIds = new Set(
    allProjectRows.filter((row) => row.archivedAt !== null).map((row) => row.id),
  );
  const activeMachines = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all();
  const activeMachinesByName = [...activeMachines].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const machinesById = new Map(activeMachines.map((row) => [row.id, row]));
  const teamProviders = ctx.db
    .select()
    .from(provider)
    .where(eq(provider.teamId, teamId))
    .orderBy(asc(provider.createdAt), sql`rowid`)
    .all();
  const teamProvidersForRouting = [...teamProviders].sort(
    (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const teamRoutingRules = ctx.db
    .select()
    .from(routingRule)
    .where(eq(routingRule.teamId, teamId))
    .orderBy(asc(routingRule.use))
    .all();
  const routingSnapshot: TeamRoutingSnapshot = {
    machines: activeMachines,
    providers: teamProvidersForRouting,
    routingRules: teamRoutingRules,
    defaultMachineId,
  };
  const allTodoRows = ctx.db
    .select()
    .from(todo)
    .where(and(eq(todo.teamId, teamId), includingArchived()))
    .orderBy(asc(todo.seqNum))
    .all();
  const allTodoRecords = toTodoRecords(svc, allTodoRows, now, { machinesById });
  const todos: TodoRecord[] = [];
  const archivedTodos: TodoRecord[] = [];
  const recordsById = new Map<string, TodoRecord & { section: TodoSection | null }>();
  for (let index = 0; index < allTodoRows.length; index += 1) {
    const row = allTodoRows[index];
    const record = allTodoRecords[index];
    if (row === undefined || record === undefined) continue;
    recordsById.set(row.id, record);
    if (row.archivedAt === null) todos.push(record);
    else archivedTodos.push(record);
  }
  const chiefThreads = listChiefThreads(svc, teamId);
  const coordinatorThread = globalCoordinatorThread(chiefThreads);
  const rawTasks = tasksQuerySchema.parse(
    listTasks(svc, teamId, {
      sectionedOnly: true,
      now,
      precomputed: { rows: allTodoRows, recordsById, archivedProjectIds, routingSnapshot },
    }),
  );
  const responseTodos = skeleton ? todos.map(trimTodoForSkeleton) : todos;
  const sortedArchivedTodos = sortArchivedTodosDesc(archivedTodos);
  const responseArchivedTodos = skeleton
    ? sortedArchivedTodos.map(trimTodoForSkeleton)
    : sortedArchivedTodos;
  const responseTasks: TasksQuery = skeleton
    ? {
        entries: rawTasks.entries.map<TasksQuery['entries'][number]>((entry) =>
          entry.kind === 'question' ? entry : trimTodoTaskEntryForSkeleton(entry),
        ),
      }
    : rawTasks;
  const rawMachines = listTeamMachines(ctx, teamId, activeMachines);
  const responseMachines = skeleton
    ? rawMachines.map((record) => ({
        ...record,
        capabilities: summarizeMachineCapabilities(record.capabilities),
      }))
    : rawMachines;
  const gitSettings = {
    branchPrefix: targetTeamRow?.gitBranchPrefix ?? DEFAULT_GIT_BRANCH_PREFIX,
    autoFixNewPrs: targetTeamRow?.gitAutoFixNewPrs ?? DEFAULT_GIT_AUTO_FIX_NEW_PRS,
    autoArchiveMerged: targetTeamRow?.gitAutoArchiveMerged ?? DEFAULT_GIT_AUTO_ARCHIVE_MERGED,
  };
  const { chief, coordinatorChief } = bootstrapChiefEnvelopes(
    svc,
    teamId,
    coordinatorThread?.id ?? null,
    routingSnapshot,
  );
  return {
    user: ctx.user,
    githubLogin: githubLoginOf(ctx.db, teamId),
    teams,
    teamId,
    gitSettings,
    projects,
    todos: responseTodos,
    archivedTodos: responseArchivedTodos,
    tasks: responseTasks,
    chief,
    chiefThreads,
    coordinatorChief,
    machines: responseMachines,
    providers: {
      ...getProvidersEnvelope(keysvc, teamId, { providers: teamProviders, providerOrder }),
      canTestConnection: true as boolean,
    },
    modelSources: getModelSources(keysvc, teamId, {
      machines: activeMachinesByName,
      providers: teamProviders,
      providerOrder,
    }),
    modelRouting: getModelRouting(ctx.db, teamId, {
      machines: activeMachines,
      providers: teamProviders,
    }),
    routingSettings: readTeamRoutingSettings(ctx, teamId, routingSnapshot),
    topModels: {
      ...readTopModels(ctx.db, teamId, ctx.logger),
      activeOrganizeJob: getActiveTopModelsOrganizeJob(ctx.db, teamId),
    },
    skills: listTeamSkills(ctx, teamId),
    claudeSubscriptions: [],
    devinSubscriptions: [],
    antigravitySubscriptions: [],
    prs: prPanelListSchema.parse(listThreadPrs(ctx.db, { teamId })),
    notifications: { unreadThreadIds: listUnreadEntityIds(notificationDeps, teamId) },
    imPairingRequests: ctx.im === undefined ? [] : ctx.im.listPairingRequests(teamId),
  };
}
