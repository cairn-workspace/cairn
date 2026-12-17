import {
  isRegisteredMachine,
  ROUTE_USES,
  type RuleFix,
  type RuleIssue,
  type RuleIssueReason,
} from '@cairn/shared';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { machine, provider, routingRule, team } from '../db/schema.js';
import { type CoordinatorRouteRefusal, coordinatorRouteVerdict } from './coordinator-route.js';
import {
  codexProviderKeyed,
  machineRuntimeAvailable,
  machineRuntimeClaimable,
  missingCapabilityItems,
  stepRuntimeFor,
} from './dispatch-eligibility.js';
import {
  defaultCoordinatorChoice,
  defaultSessionChoice,
  isAutoRoutedSessionRule,
  keylessEndpoint,
  resolveRuleProvider,
  type TeamRoutingSnapshot,
} from './routing-rules.js';

type RoutingRuleRow = typeof routingRule.$inferSelect;
type MachineRow = typeof machine.$inferSelect;
type RuleProblem = Omit<RuleIssue, 'use' | 'suggested'>;

function machineSatisfies(
  row: MachineRow,
  constraints: { machineId: string | null; required: Parameters<typeof missingCapabilityItems>[1] },
): boolean {
  if (constraints.machineId !== null && constraints.machineId !== row.id) return false;
  const missing = missingCapabilityItems(row, constraints.required);
  return missing.os === undefined && missing.mcpServers.length === 0 && missing.models.length === 0;
}

const COORDINATOR_REFUSAL_REASON: Record<CoordinatorRouteRefusal, RuleIssueReason> = {
  'no-api-key-provider': 'provider-missing',
  'rule-provider-missing': 'provider-missing',
  'rule-provider-has-no-key': 'provider-no-key',
};

function providerProblem(
  db: Pick<Db, 'select'>,
  rule: RoutingRuleRow,
  snapshot?: TeamRoutingSnapshot,
): RuleProblem | null {
  const row =
    snapshot?.providers !== undefined
      ? (() => {
          const found = snapshot.providers.find((entry) => entry.providerId === rule.provider);
          return found === undefined ? undefined : { keyed: found.apiKeyCipher !== null ? 1 : 0 };
        })()
      : db
          .select({ keyed: sql<number>`${provider.apiKeyCipher} is not null` })
          .from(provider)
          .where(and(eq(provider.teamId, rule.teamId), eq(provider.providerId, rule.provider)))
          .get();
  if (row === undefined) return { reason: 'provider-missing', provider: rule.provider };
  const runnable = row.keyed === 1 || keylessEndpoint(rule.provider);
  if (!runnable) return { reason: 'provider-no-key', provider: rule.provider };
  return null;
}

function capabilityRouted(rule: RoutingRuleRow): boolean {
  return isAutoRoutedSessionRule(rule);
}

function runsRule(m: MachineRow, rule: RoutingRuleRow, codexProvider: boolean): boolean {
  if (!capabilityRouted(rule)) return machineRuntimeClaimable(m, stepRuntimeFor(rule.provider));
  return machineRuntimeAvailable(m, 'claude-code') || codexProvider;
}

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
  codexProvider: boolean | null,
): RuleProblem | null {
  if (rule.machineId === null) return null;
  const pinned = machines.find((m) => m.id === rule.machineId);
  if (pinned === undefined || pinned.retiredAt !== null) {
    return { reason: 'machine-unusable', machineId: rule.machineId };
  }
  if (!pinned.online) {
    const fallback = isLiveOnlineDefault(machines, defaultMachineId, rule.machineId);
    if (
      fallback !== undefined &&
      (codexProvider === null ||
        (runsRule(fallback, rule, codexProvider) &&
          machineSatisfies(fallback, { machineId: null, required: rule.requiredCapabilities })))
    ) {
      return { reason: 'machine-unusable', machineId: rule.machineId };
    }
  }
  return null;
}

function ruleProblem(
  db: Db,
  rule: RoutingRuleRow,
  machines: readonly MachineRow[],
  defaultMachineId: string | null,
  codexProvider: boolean,
  snapshot?: TeamRoutingSnapshot,
): RuleProblem | null {
  const verdict =
    rule.use === 'coordinator'
      ? coordinatorRouteVerdict(db, rule.teamId, null, null, snapshot)
      : null;
  if (verdict !== null) {
    if ('refusal' in verdict) {
      return { reason: COORDINATOR_REFUSAL_REASON[verdict.refusal], provider: rule.provider };
    }
    return pinnedMachineProblem(rule, machines, defaultMachineId, null);
  }
  const runtime = stepRuntimeFor(rule.provider);
  if (machines.length > 0 && !machines.some((m) => runsRule(m, rule, codexProvider))) {
    return { reason: 'runtime-disabled', runtime };
  }
  if (rule.machineId !== null || rule.requiredCapabilities !== null) {
    const constraints = { machineId: rule.machineId, required: rule.requiredCapabilities };
    const usable = machines.some(
      (m) =>
        m.retiredAt === null &&
        machineSatisfies(m, constraints) &&
        runsRule(m, rule, codexProvider),
    );
    if (!usable) {
      return {
        reason: 'machine-unusable',
        ...(rule.machineId === null ? {} : { machineId: rule.machineId }),
      };
    }
    const stalePin = pinnedMachineProblem(rule, machines, defaultMachineId, codexProvider);
    if (stalePin !== null) return stalePin;
  }
  return runtime === 'pi' && !capabilityRouted(rule) ? providerProblem(db, rule, snapshot) : null;
}

function ruleFix(
  db: Pick<Db, 'select'>,
  rule: RoutingRuleRow,
  problem: RuleProblem,
  machines: readonly MachineRow[],
  codexProvider: boolean,
  snapshot?: TeamRoutingSnapshot,
): RuleFix | null {
  if (problem.reason === 'machine-unusable') {
    const runtime = stepRuntimeFor(rule.provider);
    const coordinatorPiOk = rule.use === 'coordinator';
    const providerBroken =
      !coordinatorPiOk &&
      runtime === 'pi' &&
      !capabilityRouted(rule) &&
      providerProblem(db, rule, snapshot) !== null;
    const runtimeUsable =
      coordinatorPiOk || runtime === 'pi' || machines.some((m) => runsRule(m, rule, codexProvider));
    if (!providerBroken && runtimeUsable) {
      const capabilitiesUsable =
        coordinatorPiOk ||
        rule.requiredCapabilities === null ||
        machines.some(
          (m) =>
            machineSatisfies(m, { machineId: null, required: rule.requiredCapabilities }) &&
            runsRule(m, rule, codexProvider),
        );
      return {
        provider: rule.provider,
        modelId: rule.modelId,
        ...(rule.machineId === null ? {} : { machineId: null }),
        ...(rule.requiredCapabilities !== null && !capabilitiesUsable
          ? { requiredCapabilities: null }
          : {}),
        expectedUpdatedAt: rule.updatedAt,
      };
    }
  }
  const choice =
    rule.use === 'session'
      ? defaultSessionChoice(db, rule.teamId, snapshot)
      : rule.use === 'coordinator'
        ? defaultCoordinatorChoice(db, rule.teamId, () => true, snapshot)
        : null;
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
      const codexProvider =
        capabilityRouted(resolved) &&
        codexProviderKeyed(db, resolved.teamId, resolvedSnapshot.providers);
      const problem = ruleProblem(
        db,
        resolved,
        activeMachines,
        defaultMachineId,
        codexProvider,
        resolvedSnapshot,
      );
      return problem === null
        ? []
        : [
            {
              use: row.use,
              ...problem,
              suggested: ruleFix(
                db,
                resolved,
                problem,
                activeMachines,
                codexProvider,
                resolvedSnapshot,
              ),
            },
          ];
    });
}
