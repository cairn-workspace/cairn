import {
  type MachineRunningThread,
  machineStrain,
  prPanelListSchema,
  type SkillSourceStatus,
  skillRecordSchema,
  tasksQuerySchema,
} from '@cairn/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import type { Db } from '../db/client.js';
import { machine, project, session, team, todo } from '../db/schema.js';
import { toTeamRecord } from '../db/seed.js';
import { nowMs } from '../lib/ids.js';
import { svcOf } from '../routes-helpers.js';
import { includingArchived } from './active-records.js';
import { listAntigravitySubscriptions } from './antigravity-subscriptions.js';
import { readBackupHealth } from './backup-status.js';
import { getChiefEnvelope, listChiefThreads } from './chief.js';
import { listClaudeSubscriptions } from './claude-subscriptions.js';
import { coordinatorRunsOnPi } from './coordinator-context.js';
import { listDevinSubscriptions } from './devin-subscriptions.js';
import { toProjectRecord } from './git.js';
import { machineRunningCount, toMachineRecord } from './machines.js';
import { getModelRouting } from './model-routing.js';
import { listUnreadEntityIds } from './notifications.js';
import { listedProjects } from './project-scope.js';
import { getModelSources, getProvidersEnvelope } from './providers.js';
import { routingRuleIssues } from './routing-rule-issues.js';
import { listRoutingSettings } from './routing-rules.js';
import { skillSourceStatus } from './skill-import.js';
import { skillLifecycles } from './skill-lifecycle.js';
import { scanTeamSkills } from './skills.js';
import { queuedThreadsByMachine } from './step-queue.js';
import { listTasks } from './tasks.js';
import { listThreadPrs } from './thread-pr.js';
import { listTodos } from './todos.js';
import { readTopModels } from './top-models.js';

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
  return rows.map((r) => toProjectRecord(r, origin));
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
        inArray(session.status, ['opening', 'active', 'stopping', 'failed']),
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

export function listTeamMachines(ctx: AppContext, teamId: string) {
  const rows = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all();
  const running = runningThreadsByMachine(ctx.db, teamId);
  const queued = queuedThreadsByMachine(ctx.db, teamId);
  const now = nowMs();
  return rows.map((r) => {
    const record = toMachineRecord(r, machineRunningCount(ctx.db, r.id));
    return {
      ...record,
      starting: !r.online && ctx.machineHub.isStarting(r.id, now),
      running: running.get(r.id) ?? [],
      queued: queued.get(r.id) ?? [],
      strain: machineStrain(record.capabilities?.hardware),
    };
  });
}

export function listTeamSkills(ctx: AppContext, teamId: string) {
  const skills = scanTeamSkills(ctx);
  const lifecycles = skillLifecycles(
    ctx.db,
    skills.filter((s) => s.computerName === undefined),
    nowMs(),
  );
  return skills.map((s) => {
    const lifecycle = s.computerName === undefined ? lifecycles.get(s.id) : undefined;
    return skillRecordSchema.parse({
      id: s.id,
      teamId,
      name: s.name,
      description: s.description,
      ...(s.computerName !== undefined ? { computerName: s.computerName } : {}),
      ...withSkillSource(ctx, teamId, s),
      ...(lifecycle !== undefined ? { lifecycle } : {}),
    });
  });
}

export function withSkillSource(
  ctx: AppContext,
  teamId: string,
  skill: { id: string; dir: string; computerName?: string },
): { source?: SkillSourceStatus } {
  if (skill.computerName !== undefined) return {};
  const source = skillSourceStatus(ctx.skillSourcesPath, teamId, skill.id, skill.dir);
  return source === undefined ? {} : { source };
}

export function readTeamRoutingSettings(ctx: AppContext, teamId: string) {
  return {
    ...listRoutingSettings(ctx.db, teamId, coordinatorRunsOnPi()),
    ruleIssues: routingRuleIssues(ctx.db, teamId),
  };
}

export async function buildBootstrapPayload(
  ctx: AppContext,
  opts: { teamId: string; origin: string },
) {
  const svc = {
    ...svcOf(ctx),
    homeDir: ctx.homeDir,
  };
  const keysvc = { db: ctx.db, box: ctx.secretBox };
  const teamRow = ctx.db.select().from(team).where(eq(team.id, ctx.team.id)).get();
  const teams = teamRow === undefined ? [] : [toTeamRecord(teamRow)];
  const backupHealth =
    ctx.backupService !== undefined
      ? await ctx.backupService.health()
      : readBackupHealth(ctx.backupStatusPath);
  const notificationDeps = {
    db: ctx.db,
    hub: ctx.hub,
    user: ctx.user,
    vapidKeys: ctx.vapidKeys,
  };
  const { teamId } = opts;
  return {
    user: ctx.user,
    teams,
    teamId,
    projects: listTeamProjects(ctx, teamId, opts.origin, {
      includeArchived: true,
    }),
    todos: listTodos(svc, { teamId, archived: false }),
    archivedTodos: listTodos(svc, { teamId, archived: true }),
    tasks: tasksQuerySchema.parse(listTasks(svc, teamId, { sectionedOnly: true })),
    chief: {
      ...getChiefEnvelope(svc, teamId),
      conversationModel: null,
    },
    chiefThreads: listChiefThreads(svc, teamId),
    machines: listTeamMachines(ctx, teamId),
    providers: {
      ...getProvidersEnvelope(keysvc, teamId),
      canTestConnection: true as boolean,
    },
    modelSources: getModelSources(keysvc, teamId),
    modelRouting: getModelRouting(ctx.db, teamId),
    routingSettings: readTeamRoutingSettings(ctx, teamId),
    topModels: readTopModels(ctx.db, teamId, ctx.logger),
    skills: listTeamSkills(ctx, teamId),
    claudeSubscriptions: listClaudeSubscriptions(keysvc, teamId),
    devinSubscriptions: listDevinSubscriptions(keysvc, teamId),
    antigravitySubscriptions: listAntigravitySubscriptions(keysvc, teamId),
    prs: prPanelListSchema.parse(listThreadPrs(ctx.db, { teamId })),
    notifications: { unreadThreadIds: listUnreadEntityIds(notificationDeps, teamId) },
    imPairingRequests: ctx.im === undefined ? [] : ctx.im.listPairingRequests(teamId),
    backupHealth,
  };
}
