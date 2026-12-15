import { AGENT_TOOL_DEFAULTS, POLICY_USES, type PolicyUse } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { team, workPolicy } from '../db/schema.js';
import { newRecordId, nowMs } from '../lib/ids.js';

export const DEFAULT_SESSION_PROVIDER = 'claude-code';
export const DEFAULT_SESSION_MODEL = 'claude-sonnet-5-5';

export interface DefaultRoutingReport {
  sessionRules: number;
  coordinatorRules: number;
  policies: number;
}

export type WorkPolicyValues = Pick<
  typeof workPolicy.$inferSelect,
  'tools' | 'secrets' | 'defaultSkill' | 'skillsAllowlist'
>;

export function defaultWorkPolicy(use: PolicyUse): WorkPolicyValues {
  return {
    tools: use === 'session' ? [...AGENT_TOOL_DEFAULTS] : [],
    secrets: [],
    defaultSkill: null,
    skillsAllowlist: null,
  };
}

export function storedWorkPolicy(
  db: Pick<Db, 'select'>,
  teamId: string,
  use: PolicyUse,
): typeof workPolicy.$inferSelect | null {
  return (
    db
      .select()
      .from(workPolicy)
      .where(and(eq(workPolicy.teamId, teamId), eq(workPolicy.use, use)))
      .get() ?? null
  );
}

function insertPolicy(db: Db, teamId: string, use: PolicyUse): number {
  const now = nowMs();
  return db
    .insert(workPolicy)
    .values({
      id: newRecordId(),
      teamId,
      use,
      ...defaultWorkPolicy(use),
      mcpServers: [],
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run().changes;
}

export function seedDefaultRouting(db: Db): DefaultRoutingReport {
  const report: DefaultRoutingReport = { sessionRules: 0, coordinatorRules: 0, policies: 0 };
  for (const { id: teamId } of db.select({ id: team.id }).from(team).all()) {
    for (const use of POLICY_USES) {
      if (storedWorkPolicy(db, teamId, use) === null) {
        report.policies += insertPolicy(db, teamId, use);
      }
    }
  }
  return report;
}
