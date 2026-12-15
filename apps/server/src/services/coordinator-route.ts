import { isHarnessRuntime } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { routingRule } from '../db/schema.js';
import { coordinatorRunsOnPi } from './coordinator-mode.js';
import { harnessRuntimeForTeamProvider } from './dispatch-eligibility.js';
import {
  defaultCoordinatorRule,
  providerRefusal,
  resolveRuleProvider,
  withProjectCoordinatorModel,
} from './routing-rules.js';

export type CoordinatorRouteRefusal =
  | 'no-api-key-provider'
  | 'rule-provider-missing'
  | 'rule-provider-has-no-key';

function coordinatorRule(db: Db, teamId: string) {
  const row = db
    .select()
    .from(routingRule)
    .where(and(eq(routingRule.teamId, teamId), eq(routingRule.use, 'coordinator')))
    .get();
  return row === undefined ? undefined : resolveRuleProvider(db, row, true);
}

type CoordinatorRule = NonNullable<ReturnType<typeof coordinatorRule>>;

export function coordinatorRouteVerdict(
  db: Db,
  teamId: string,
  projectId: string | null = null,
  threadId: string | null = null,
): { rule: CoordinatorRule } | { refusal: CoordinatorRouteRefusal; rule?: CoordinatorRule } | null {
  if (!coordinatorRunsOnPi()) return null;
  const base = coordinatorRule(db, teamId) ?? defaultCoordinatorRule(db, teamId) ?? undefined;
  if (base === undefined) return { refusal: 'no-api-key-provider' };
  const rule = withProjectCoordinatorModel(db, base, projectId, threadId);
  const runtime = harnessRuntimeForTeamProvider(db, teamId, rule.provider);
  if (runtime !== 'pi') {
    return isHarnessRuntime(runtime) && runtime !== 'acp'
      ? { rule }
      : { refusal: 'rule-provider-missing', rule };
  }
  const refusal = providerRefusal(db, teamId, rule.provider);
  return refusal === null ? { rule } : { refusal, rule };
}

export function coordinatorRoute(
  db: Db,
  teamId: string,
  projectId: string | null = null,
  threadId: string | null = null,
): CoordinatorRule | null {
  const verdict = coordinatorRouteVerdict(db, teamId, projectId, threadId);
  if (verdict === null || 'refusal' in verdict) return null;
  return verdict.rule;
}
