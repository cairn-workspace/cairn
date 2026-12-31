import { accountNeedsSignIn, parseStoredCapabilities } from '@cairn/shared';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { defaultCoordinatorRule } from '../../accounts/providers/routing-rules.js';
import type { Db } from '../../db/client.js';
import { chiefThread, machine, routingRule, team } from '../../db/schema.js';
import type { CoordinatorLogger } from './index.js';

function teamHasLocalRunnableCoordinator(db: Db, teamId: string): boolean {
  const withChoice = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.teamId, teamId),
        isNull(chiefThread.archivedAt),
        isNotNull(chiefThread.modelChoice),
      ),
    )
    .limit(1)
    .get();
  if (withChoice !== undefined) return true;
  const localMachines = db
    .select({ capabilities: machine.capabilities })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.kind, 'local'), isNull(machine.retiredAt)))
    .all();
  for (const row of localMachines) {
    const caps = parseStoredCapabilities(row.capabilities) ?? null;
    if (!caps) continue;
    const hasAccount = Object.values(caps.accounts ?? {}).some((slot) =>
      (slot?.accounts ?? []).some((account) => !accountNeedsSignIn(account)),
    );
    if (hasAccount) return true;
    const hasConfigAcp = (caps.acp?.agents ?? []).some(
      (agent) => agent.status === 'available' && agent.source === 'config',
    );
    if (hasConfigAcp) return true;
  }
  return false;
}

export function warnTeamsWithoutCoordinatorRule(db: Db, logger: CoordinatorLogger): string[] {
  const missing: string[] = [];
  for (const { id } of db.select({ id: team.id }).from(team).all()) {
    const rule = db
      .select({ modelId: routingRule.modelId })
      .from(routingRule)
      .where(and(eq(routingRule.teamId, id), eq(routingRule.use, 'coordinator')))
      .get();
    if (
      rule?.modelId ||
      defaultCoordinatorRule(db, id) !== null ||
      teamHasLocalRunnableCoordinator(db, id)
    ) {
      continue;
    }
    missing.push(id);
    logger.warn(
      { teamId: id },
      'in-server Coordinator is on but this team has no coordinator routing rule with a model and no provider it can run on; chat is refused until one is set (PATCH /api/teams/:id/routing-rules/coordinator)',
    );
  }
  return missing;
}
