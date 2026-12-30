import {
  CONVERSATION_USAGE_LIMIT,
  type ConversationUsage,
  type ConversationUsageEntry,
  type ConversationUsageModel,
  isChiefSideThreadId,
  type ModelCostRates,
} from '@cairn/shared';
import { and, desc, eq, exists, inArray, sql } from 'drizzle-orm';
import {
  loadTeamModelCatalog,
  resolveTeamModelEntry,
  type TeamModelCatalog,
} from '../../accounts/providers/model-catalog.js';
import { costFromRates, ratesForModel } from '../../accounts/providers/token-usage-cost.js';
import type { Db } from '../../db/client.js';
import { chiefThread, todo, tokenUsage } from '../../db/schema.js';
import { activeThreadScope, activeTodoScope } from '../../services/tasks/active-records.js';
import { TASK_USAGE_OWNERS } from '../../services/tasks/task-usage-owners.js';

interface UsageSum {
  buildId: string;
  model: string;
  tokens: number;
  cost: number | null;
}

function byModel(catalog: TeamModelCatalog, sums: readonly UsageSum[]): ConversationUsageModel[] {
  const merged = new Map<string, ConversationUsageModel>();
  for (const sum of sums) {
    const entry = resolveTeamModelEntry(catalog, sum.model);
    const prior = merged.get(sum.model);
    merged.set(sum.model, {
      key: sum.model,
      name: entry.modelName,
      provider: entry.providerLabel ?? entry.provider,
      tokens: (prior?.tokens ?? 0) + sum.tokens,
      cost: sum.cost === null ? (prior?.cost ?? null) : (prior?.cost ?? 0) + sum.cost,
    });
  }
  return [...merged.values()].sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.tokens - a.tokens);
}

interface Conversation {
  id: string;
  kind: ConversationUsageEntry['kind'];
  title: string;
  lastActivityAt: number;
}

function recentConversations(db: Db, teamId: string): Conversation[] {
  const threads = db
    .select({
      id: chiefThread.id,
      title: chiefThread.title,
      lastActivityAt: sql<number>`coalesce(${chiefThread.lastTurnAt}, ${chiefThread.updatedAt})`,
    })
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.teamId, teamId),
        activeThreadScope(db),
        exists(
          db.select({ one: sql`1` }).from(tokenUsage).where(eq(tokenUsage.buildId, chiefThread.id)),
        ),
      ),
    )
    .all()
    .filter((row) => !isChiefSideThreadId(row.id))
    .map((row) => ({ ...row, kind: 'coordinator' as const }));
  const tasks = db
    .select({
      id: todo.id,
      title: todo.title,
      lastActivityAt: sql<number>`coalesce(${todo.lastRunAt}, ${todo.phaseAt})`,
    })
    .from(todo)
    .where(
      and(
        eq(todo.teamId, teamId),
        activeTodoScope(db),
        sql`EXISTS (SELECT 1 FROM ${TASK_USAGE_OWNERS} o JOIN token_usage tu ON tu.buildId = o.ownerId WHERE o.todoId = ${todo.id})`,
      ),
    )
    .orderBy(desc(sql`coalesce(${todo.lastRunAt}, ${todo.phaseAt})`))
    .limit(CONVERSATION_USAGE_LIMIT)
    .all()
    .map((row) => ({ ...row, kind: 'task' as const }));
  return [...threads, ...tasks]
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, CONVERSATION_USAGE_LIMIT);
}

function usageSums(db: Db, teamId: string, buildIds: readonly string[]): UsageSum[] {
  if (buildIds.length === 0) return [];
  const rows = db
    .select({
      buildId: tokenUsage.buildId,
      model: tokenUsage.model,
      input: sql<number>`sum(${tokenUsage.input})`,
      output: sql<number>`sum(${tokenUsage.output})`,
      cacheRead: sql<number>`sum(${tokenUsage.cacheRead})`,
      cacheWrite: sql<number>`sum(${tokenUsage.cacheWrite})`,
      cost: sql<number | null>`sum(${tokenUsage.costTotal})`,
    })
    .from(tokenUsage)
    .where(inArray(tokenUsage.buildId, [...buildIds]))
    .groupBy(tokenUsage.buildId, tokenUsage.model)
    .all();
  const ratesCache = new Map<string, ModelCostRates | undefined>();
  return rows.map((row) => {
    let cost = row.cost;
    if (cost === null) {
      let rates: ModelCostRates | undefined;
      if (ratesCache.has(row.model)) {
        rates = ratesCache.get(row.model);
      } else {
        rates = ratesForModel(db, teamId, row.model);
        ratesCache.set(row.model, rates);
      }
      if (rates !== undefined) {
        cost = costFromRates(row, rates).costTotal;
      }
    }
    return {
      buildId: row.buildId,
      model: row.model,
      tokens: row.input + row.output + row.cacheRead + row.cacheWrite,
      cost,
    };
  });
}

export function conversationUsage(db: Db, teamId: string): ConversationUsage {
  const catalog = loadTeamModelCatalog(db, teamId);
  const conversations = recentConversations(db, teamId);
  const taskIds = conversations.filter((c) => c.kind === 'task').map((c) => c.id);
  const buildsOf = new Map<string, string[]>();
  if (taskIds.length > 0) {
    for (const row of db.all<{ ownerId: string; todoId: string }>(
      sql`SELECT ownerId, todoId FROM ${TASK_USAGE_OWNERS} WHERE todoId IN (${sql.join(
        taskIds.map((id) => sql`${id}`),
        sql`, `,
      )})`,
    )) {
      buildsOf.set(row.todoId, [...(buildsOf.get(row.todoId) ?? []), row.ownerId]);
    }
  }
  const sourceIds = (c: Conversation) => (c.kind === 'task' ? (buildsOf.get(c.id) ?? []) : [c.id]);
  const sumsOf = new Map<string, UsageSum[]>();
  for (const sum of usageSums(db, teamId, conversations.flatMap(sourceIds))) {
    sumsOf.set(sum.buildId, [...(sumsOf.get(sum.buildId) ?? []), sum]);
  }
  return {
    conversations: conversations.flatMap((conversation) => {
      const models = byModel(
        catalog,
        sourceIds(conversation).flatMap((id) => sumsOf.get(id) ?? []),
      );
      if (models.length === 0) return [];
      const priced = models.filter((model) => model.cost !== null);
      return [
        {
          ...conversation,
          tokens: models.reduce((sum, model) => sum + model.tokens, 0),
          cost:
            priced.length === 0 ? null : priced.reduce((sum, model) => sum + (model.cost ?? 0), 0),
          models,
        },
      ];
    }),
  };
}
