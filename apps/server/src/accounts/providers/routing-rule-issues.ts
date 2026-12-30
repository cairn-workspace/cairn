import {
  isRegisteredMachine,
  ROUTE_USES,
  type RuleFix,
  type RuleIssue,
  type RuleIssueReason,
} from '@cairn/shared';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, routingRule, team } from '../../db/schema.js';
import {
  type CoordinatorRouteRefusal,
  coordinatorRouteVerdict,
} from '../../services/coordinator/coordinator-route.js';
import {
  defaultCoordinatorChoice,
  resolveRuleProvider,
  type TeamRoutingSnapshot,
} from './routing-rules.js';

type RoutingRuleRow = typeof routingRule.$inferSelect;
type MachineRow = typeof machine.$inferSelect;
type RuleProblem = Omit<RuleIssue, 'use' | 'suggested'>;

const COORDINATOR_REFUSAL_REASON: Record<CoordinatorRouteRefusal, RuleIssueReason> = {
  'no-api-key-provider': 'provider-missing',
  'rule-provider-missing': 'provider-missing',
  'rule-provider-has-no-key': 'provider-no-key',
};

function isLiveOnlineDefault(
  machines: readonly MachineRow[],
  defaultMachineId: string | null,
  pinnedId: string,
): MachineRow | undefined {
  if (defaultMachineId === null || defaultMachineId === pinnedId) return undefined;
  const row = machines.find((m) => m.id === defaultMachineId);
  if (row === undefined || row.retiredAt !== null || !isRegisteredMachine(row) || !row.online) {
    return undefined;
  }
  return row;
}

function pinnedMachineProblem(
  rule: RoutingRuleRow,
  machines: readonly MachineRow[],
  defaultMachineId: string | null,
): RuleProblem | null {
  if (rule.machineId === null) return null;
  const pinned = machines.find((m) => m.id === rule.machineId);
  if (pinned === undefined || pinned.retiredAt !== null) {
    return { reason: 'machine-unusable', machineId: rule.machineId };
  }
  if (
    !pinned.online &&
    isLiveOnlineDefault(machines, defaultMachineId, rule.machineId) !== undefined
  ) {
    return { reason: 'machine-unusable', machineId: rule.machineId };
  }
  return null;
}

function ruleProblem(
  db: Db,
  rule: RoutingRuleRow,
  machines: readonly MachineRow[],
  defaultMachineId: string | null,
  snapshot?: TeamRoutingSnapshot,
): RuleProblem | null {
  const verdict = coordinatorRouteVerdict(db, rule.teamId, null, null, snapshot);
  if ('refusal' in verdict) {
    return { reason: COORDINATOR_REFUSAL_REASON[verdict.refusal], provider: rule.provider };
  }
  return pinnedMachineProblem(rule, machines, defaultMachineId);
}

function ruleFix(
  db: Pick<Db, 'select'>,
  rule: RoutingRuleRow,
  problem: RuleProblem,
  snapshot?: TeamRoutingSnapshot,
): RuleFix | null {
  if (problem.reason === 'machine-unusable') {
    return {
      provider: rule.provider,
      modelId: rule.modelId,
      ...(rule.machineId === null ? {} : { machineId: null }),
      expectedUpdatedAt: rule.updatedAt,
    };
  }
  const choice = defaultCoordinatorChoice(db, rule.teamId, () => true, snapshot);
  if (choice === null) return null;
  return {
    provider: choice.provider,
    modelId: choice.modelId,
    ...(rule.machineId === null ? {} : { machineId: null }),
    ...(rule.requiredCapabilities === null ? {} : { requiredCapabilities: null }),
    ...(rule.thinkingLevel === null ? {} : { thinkingLevel: null }),
    expectedUpdatedAt: rule.updatedAt,
  };
}

export function routingRuleIssues(
  db: Db,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): RuleIssue[] {
  const activeMachines =
    snapshot?.machines ??
    db
      .select()
      .from(machine)
      .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
      .all();
  const defaultMachineId =
    snapshot?.defaultMachineId !== undefined
      ? snapshot.defaultMachineId
      : (db.select({ id: team.defaultMachineId }).from(team).where(eq(team.id, teamId)).get()?.id ??
        null);
  const rawRules =
    snapshot?.routingRules !== undefined
      ? [...snapshot.routingRules].sort((a, b) => (a.use < b.use ? -1 : a.use > b.use ? 1 : 0))
      : db
          .select()
          .from(routingRule)
          .where(eq(routingRule.teamId, teamId))
          .orderBy(asc(routingRule.use))
          .all();
  const resolvedSnapshot: TeamRoutingSnapshot = {
    ...snapshot,
    machines: activeMachines,
    routingRules: rawRules,
    defaultMachineId,
  };
  return rawRules
    .filter((row) => ROUTE_USES.includes(row.use))
    .flatMap((row) => {
      const resolved = resolveRuleProvider(db, row, false, resolvedSnapshot);
      const problem = ruleProblem(db, resolved, activeMachines, defaultMachineId, resolvedSnapshot);
      return problem === null
        ? []
        : [
            {
              use: row.use,
              ...problem,
              suggested: ruleFix(db, resolved, problem, resolvedSnapshot),
            },
          ];
    });
}
