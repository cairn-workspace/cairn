import {
  devinSweVariant,
  devinWireModelAtEffort,
  filterAgentTools,
  type PatchRoutingRuleBody,
  type PatchWorkPolicyBody,
  type PolicyUse,
  ROUTE_USES,
  type RouteUse,
  type RoutingRuleRecord,
  type TeamRoutingSettings,
  type WorkPolicyRecord,
} from '@cairn/shared';
import { and, eq, isNotNull, isNull, ne } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, routingRule, workPolicy } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  defaultCoordinatorChoice,
  type RoutingRuleRow,
  type TeamRoutingSnapshot,
} from './routing-defaults.js';
import { defaultWorkPolicy, storedWorkPolicy } from './routing-migration.js';

type WorkPolicyRow = typeof workPolicy.$inferSelect;

function toRoutingRuleRecord(row: RoutingRuleRow): RoutingRuleRecord {
  const variant = row.provider === 'devin' ? devinSweVariant(row.modelId) : null;
  return {
    id: row.id,
    teamId: row.teamId,
    use: row.use,
    provider: row.provider,
    modelId: variant?.baseId ?? row.modelId,
    thinkingLevel: row.thinkingLevel ?? variant?.level ?? null,
    serviceTier: row.serviceTier ?? null,
    machineId: row.machineId,
    requiredCapabilities: row.requiredCapabilities,
    seededFromAgentId: row.seededFromAgentId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toWorkPolicyRecord(row: WorkPolicyRow): WorkPolicyRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    use: row.use,
    tools: row.tools,
    skillsAllowlist: row.skillsAllowlist,
    defaultSkill: row.defaultSkill,
    secrets: row.secrets,
    seededFromAgentId: row.seededFromAgentId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function requireRoutingRule(db: Db, id: string): RoutingRuleRecord {
  const row = db.select().from(routingRule).where(eq(routingRule.id, id)).get();
  if (row === undefined) throw notFound(`routing_rule ${id}`);
  return toRoutingRuleRecord(row);
}

function requireWorkPolicy(db: Db, id: string): WorkPolicyRecord {
  const row = db.select().from(workPolicy).where(eq(workPolicy.id, id)).get();
  if (row === undefined) throw notFound(`work_policy ${id}`);
  return toWorkPolicyRecord(row);
}

export function listRoutingSettings(
  db: Db,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): TeamRoutingSettings {
  const rawRules =
    snapshot?.routingRules ??
    db.select().from(routingRule).where(eq(routingRule.teamId, teamId)).all();
  const resolvedSnapshot: TeamRoutingSnapshot = { ...snapshot, routingRules: rawRules };
  const rules = rawRules
    .filter((row) => ROUTE_USES.includes(row.use))
    .map(toRoutingRuleRecord)
    .sort((a, b) => a.use.localeCompare(b.use));
  const policies = db
    .select()
    .from(workPolicy)
    .where(eq(workPolicy.teamId, teamId))
    .all()
    .map(toWorkPolicyRecord)
    .sort((a, b) => a.use.localeCompare(b.use));
  const none = { reason: 'none' as const, provider: null, modelId: null };
  return {
    rules,
    policies,
    ...(rules.some((rule) => rule.use === 'coordinator')
      ? {}
      : {
          coordinatorDefault:
            defaultCoordinatorChoice(db, teamId, () => true, resolvedSnapshot) ?? none,
        }),
  };
}

function requireTeamMachine(db: Db, teamId: string, machineId: string): void {
  const row = db
    .select({ id: machine.id })
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (row === undefined) throw notFound(`machine ${machineId}`);
}

export function upsertRoutingRule(
  db: Db,
  teamId: string,
  use: RouteUse,
  body: PatchRoutingRuleBody,
): RoutingRuleRecord {
  return db.transaction(() => writeRoutingRule(db, teamId, use, body));
}

function latestCoordinatorStepAt(_db: Pick<Db, 'select'>, _teamId: string): number {
  return -1;
}

function writeRoutingRule(
  db: Db,
  teamId: string,
  use: RouteUse,
  body: PatchRoutingRuleBody,
): RoutingRuleRecord {
  const existing = db
    .select()
    .from(routingRule)
    .where(and(eq(routingRule.teamId, teamId), eq(routingRule.use, use)))
    .get();
  if (body.expectedUpdatedAt !== undefined && existing?.updatedAt !== body.expectedUpdatedAt) {
    throw new HttpError(409, 'routing rule changed since it was read');
  }
  if (body.machineId != null) requireTeamMachine(db, teamId, body.machineId);
  const rawNow = nowMs();
  const now =
    use === 'coordinator' && body.machineId !== undefined && body.machineId !== existing?.machineId
      ? Math.max(rawNow, latestCoordinatorStepAt(db, teamId) + 1)
      : rawNow;
  if (existing === undefined) {
    const created = { provider: body.provider, modelId: body.modelId };
    if (created.provider === undefined || created.modelId === undefined) {
      throw new HttpError(400, 'provider and modelId are required to create a routing rule');
    }
    const id = newRecordId();
    db.insert(routingRule)
      .values({
        id,
        teamId,
        use,
        provider: created.provider,
        modelId:
          devinWireModelAtEffort(created.provider, created.modelId, body.thinkingLevel) ??
          created.modelId,
        thinkingLevel: body.thinkingLevel ?? null,
        serviceTier: body.serviceTier ?? null,
        machineId: body.machineId ?? null,
        requiredCapabilities: body.requiredCapabilities ?? null,
        seededFromAgentId: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return requireRoutingRule(db, id);
  }
  const sets: Partial<RoutingRuleRow> = { updatedAt: now };
  if (body.provider !== undefined) sets.provider = body.provider;
  if (
    body.modelId !== undefined ||
    (existing.provider === 'devin' && body.thinkingLevel !== undefined)
  ) {
    const prior = toRoutingRuleRecord(existing);
    const provider = body.provider ?? existing.provider;
    const modelId =
      body.modelId ?? (body.provider === undefined ? prior.modelId : existing.modelId);
    const effort =
      body.thinkingLevel === undefined && modelId === prior.modelId
        ? prior.thinkingLevel
        : body.thinkingLevel;
    const unchangedView =
      provider === existing.provider &&
      modelId === prior.modelId &&
      (body.thinkingLevel === undefined || prior.thinkingLevel === body.thinkingLevel);
    sets.modelId = unchangedView
      ? existing.modelId
      : (devinWireModelAtEffort(provider, modelId, effort) ?? modelId);
  }
  if (body.thinkingLevel !== undefined) sets.thinkingLevel = body.thinkingLevel;
  if (body.serviceTier !== undefined) sets.serviceTier = body.serviceTier;
  if (body.machineId !== undefined) sets.machineId = body.machineId;
  if (body.requiredCapabilities !== undefined) {
    sets.requiredCapabilities = body.requiredCapabilities;
  }
  db.update(routingRule).set(sets).where(eq(routingRule.id, existing.id)).run();
  return requireRoutingRule(db, existing.id);
}

export function clearTeamRuleMachinePins(db: Db, teamId: string): void {
  const rawNow = nowMs();
  const coord = db
    .select({ id: routingRule.id, machineId: routingRule.machineId })
    .from(routingRule)
    .where(and(eq(routingRule.teamId, teamId), eq(routingRule.use, 'coordinator')))
    .get();
  if (coord !== undefined && coord.machineId !== null) {
    const nextUpdatedAt = Math.max(rawNow, latestCoordinatorStepAt(db, teamId) + 1);
    db.update(routingRule)
      .set({ machineId: null, updatedAt: nextUpdatedAt })
      .where(eq(routingRule.id, coord.id))
      .run();
  }
  db.update(routingRule)
    .set({ machineId: null, updatedAt: rawNow })
    .where(
      and(
        eq(routingRule.teamId, teamId),
        ne(routingRule.use, 'coordinator'),
        isNotNull(routingRule.machineId),
      ),
    )
    .run();
}

export function upsertWorkPolicy(
  db: Db,
  teamId: string,
  use: PolicyUse,
  body: PatchWorkPolicyBody,
): WorkPolicyRecord {
  const existing = storedWorkPolicy(db, teamId, use);
  const now = nowMs();
  if (existing === null) {
    const id = newRecordId();
    const defaults = defaultWorkPolicy(use);
    db.insert(workPolicy)
      .values({
        id,
        teamId,
        use,
        tools: filterAgentTools(body.tools ?? defaults.tools),
        mcpServers: [],
        skillsAllowlist:
          body.skillsAllowlist === undefined ? defaults.skillsAllowlist : body.skillsAllowlist,
        defaultSkill: body.defaultSkill === undefined ? defaults.defaultSkill : body.defaultSkill,
        secrets: body.secrets ?? defaults.secrets,
        seededFromAgentId: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return requireWorkPolicy(db, id);
  }
  const sets: Partial<WorkPolicyRow> = { updatedAt: now };
  if (body.tools !== undefined) sets.tools = filterAgentTools(body.tools);
  if (body.skillsAllowlist !== undefined) sets.skillsAllowlist = body.skillsAllowlist;
  if (body.defaultSkill !== undefined) sets.defaultSkill = body.defaultSkill;
  if (body.secrets !== undefined) sets.secrets = body.secrets;
  db.update(workPolicy).set(sets).where(eq(workPolicy.id, existing.id)).run();
  return requireWorkPolicy(db, existing.id);
}
