import { isAcpProviderId, isHarnessRuntime } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import {
  defaultCoordinatorRule,
  providerRefusal,
  resolveRuleProvider,
  type TeamRoutingSnapshot,
  withProjectCoordinatorModel,
} from '../../accounts/providers/routing-rules.js';
import type { Db } from '../../db/client.js';
import { routingRule } from '../../db/schema.js';
import { harnessRuntimeForTeamProvider } from '../../runtime/tasks/dispatch-eligibility.js';

export type CoordinatorRouteRefusal =
  'no-api-key-provider' | 'rule-provider-missing' | 'rule-provider-has-no-key';

function coordinatorRule(db: Db, teamId: string, snapshot?: TeamRoutingSnapshot) {
  const row =
    snapshot?.routingRules !== undefined
      ? snapshot.routingRules.find((entry) => entry.use === 'coordinator')
      : db
          .select()
          .from(routingRule)
          .where(and(eq(routingRule.teamId, teamId), eq(routingRule.use, 'coordinator')))
          .get();
  return row === undefined ? undefined : resolveRuleProvider(db, row, true, snapshot);
}

type CoordinatorRule = NonNullable<ReturnType<typeof coordinatorRule>>;

export function coordinatorRouteVerdict(
  db: Db,
  teamId: string,
  projectId: string | null = null,
  threadId: string | null = null,
  snapshot?: TeamRoutingSnapshot,
): { rule: CoordinatorRule } | { refusal: CoordinatorRouteRefusal; rule?: CoordinatorRule } {
  const base =
    coordinatorRule(db, teamId, snapshot) ??
    defaultCoordinatorRule(db, teamId, snapshot) ??
    undefined;
  if (base === undefined) return { refusal: 'no-api-key-provider' };
  const rule = withProjectCoordinatorModel(db, base, projectId, threadId, snapshot);
  const runtime = harnessRuntimeForTeamProvider(db, teamId, rule.provider, snapshot?.providers);
  if (runtime !== 'pi') {
    if (runtime === 'acp') {
      return isAcpProviderId(rule.provider) ? { rule } : { refusal: 'rule-provider-missing', rule };
    }
    return isHarnessRuntime(runtime) ? { rule } : { refusal: 'rule-provider-missing', rule };
  }
  const refusal = providerRefusal(db, teamId, rule.provider, snapshot);
  return refusal === null ? { rule } : { refusal, rule };
}

export function coordinatorRoute(
  db: Db,
  teamId: string,
  projectId: string | null = null,
  threadId: string | null = null,
): CoordinatorRule | null {
  const verdict = coordinatorRouteVerdict(db, teamId, projectId, threadId);
  if ('refusal' in verdict) return null;
  return verdict.rule;
}
