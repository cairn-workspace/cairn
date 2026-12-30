import type { ModelCostRates } from '@cairn/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, chiefThread, provider, session, todo, tokenUsage } from '../../db/schema.js';
import { catalogModelCost } from './provider-catalog.js';

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ReportedTokenCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface UpsertTokenUsageInput {
  buildId: string;
  teamId: string | null;
  model: string;
  accountId?: string;
  delta: TokenCounts;
  reportedCost?: ReportedTokenCost;
}

export interface CostColumns {
  costInput: number;
  costOutput: number;
  costCacheRead: number;
  costCacheWrite: number;
  costTotal: number;
}

export function costFromRates(tokens: TokenCounts, rates: ModelCostRates): CostColumns {
  const costInput = (tokens.input * rates.input) / 1_000_000;
  const costOutput = (tokens.output * rates.output) / 1_000_000;
  const costCacheRead = (tokens.cacheRead * rates.cacheRead) / 1_000_000;
  const costCacheWrite = (tokens.cacheWrite * rates.cacheWrite) / 1_000_000;
  return {
    costInput,
    costOutput,
    costCacheRead,
    costCacheWrite,
    costTotal: costInput + costOutput + costCacheRead + costCacheWrite,
  };
}

export function ratesForModel(
  db: Db,
  teamId: string | null,
  modelKey: string,
): ModelCostRates | undefined {
  if (teamId === null) return undefined;
  const slash = modelKey.indexOf('/');
  if (slash <= 0) return undefined;
  const providerId = modelKey.slice(0, slash);
  const modelId = modelKey.slice(slash + 1);
  const row = db
    .select({ api: provider.api, models: provider.models })
    .from(provider)
    .where(and(eq(provider.teamId, teamId), eq(provider.providerId, providerId)))
    .get();
  if (row === undefined) return undefined;
  const declared = row.models.find((model) => model.id === modelId)?.cost;
  if (declared !== undefined) return declared;
  return catalogModelCost(providerId, modelId, row.api);
}

export function upsertTokenUsageWithCost(
  db: Db,
  input: UpsertTokenUsageInput,
  writer: Pick<Db, 'insert'> = db,
): void {
  const accountId = input.accountId?.trim() ?? '';
  const prior = db
    .select()
    .from(tokenUsage)
    .where(
      and(
        eq(tokenUsage.buildId, input.buildId),
        eq(tokenUsage.model, input.model),
        eq(tokenUsage.accountId, accountId),
      ),
    )
    .get();
  const tokens: TokenCounts = {
    input: (prior?.input ?? 0) + input.delta.input,
    output: (prior?.output ?? 0) + input.delta.output,
    cacheRead: (prior?.cacheRead ?? 0) + input.delta.cacheRead,
    cacheWrite: (prior?.cacheWrite ?? 0) + input.delta.cacheWrite,
  };
  const rates = ratesForModel(db, input.teamId, input.model);
  const reported = input.reportedCost;
  const cost = rates
    ? costFromRates(tokens, rates)
    : reported !== undefined &&
        (reported.input !== 0 ||
          reported.output !== 0 ||
          reported.cacheRead !== 0 ||
          reported.cacheWrite !== 0 ||
          reported.total !== 0)
      ? {
          costInput: (prior?.costInput ?? 0) + reported.input,
          costOutput: (prior?.costOutput ?? 0) + reported.output,
          costCacheRead: (prior?.costCacheRead ?? 0) + reported.cacheRead,
          costCacheWrite: (prior?.costCacheWrite ?? 0) + reported.cacheWrite,
          costTotal: (prior?.costTotal ?? 0) + reported.total,
        }
      : null;
  const counted =
    tokens.input !== 0 || tokens.output !== 0 || tokens.cacheRead !== 0 || tokens.cacheWrite !== 0;
  if (!counted && cost === null) return;
  writer
    .insert(tokenUsage)
    .values({
      buildId: input.buildId,
      model: input.model,
      accountId,
      ...tokens,
      costInput: cost?.costInput ?? null,
      costOutput: cost?.costOutput ?? null,
      costCacheRead: cost?.costCacheRead ?? null,
      costCacheWrite: cost?.costCacheWrite ?? null,
      costTotal: cost?.costTotal ?? null,
    })
    .onConflictDoUpdate({
      target: [tokenUsage.buildId, tokenUsage.model, tokenUsage.accountId],
      set: cost === null ? tokens : { ...tokens, ...cost },
    })
    .run();
}

export function backfillTokenUsageCost(db: Db): void {
  const rows = db
    .select({
      buildId: tokenUsage.buildId,
      model: tokenUsage.model,
      accountId: tokenUsage.accountId,
      input: tokenUsage.input,
      output: tokenUsage.output,
      cacheRead: tokenUsage.cacheRead,
      cacheWrite: tokenUsage.cacheWrite,
      teamId: sql<
        string | null
      >`coalesce(${todo.teamId}, ${chiefThread.teamId}, ${session.teamId})`,
    })
    .from(tokenUsage)
    .leftJoin(build, eq(build.id, tokenUsage.buildId))
    .leftJoin(todo, eq(todo.id, build.todoId))
    .leftJoin(chiefThread, eq(chiefThread.id, tokenUsage.buildId))
    .leftJoin(session, eq(session.id, tokenUsage.buildId))
    .where(
      and(
        isNull(tokenUsage.costInput),
        isNull(tokenUsage.costOutput),
        isNull(tokenUsage.costCacheRead),
        isNull(tokenUsage.costCacheWrite),
        isNull(tokenUsage.costTotal),
      ),
    )
    .all();
  const ratesCache = new Map<string, ModelCostRates | undefined>();
  for (const row of rows) {
    if (row.teamId === null) continue;
    const cacheKey = `${row.teamId}\0${row.model}`;
    let rates: ModelCostRates | undefined;
    if (ratesCache.has(cacheKey)) {
      rates = ratesCache.get(cacheKey);
    } else {
      rates = ratesForModel(db, row.teamId, row.model);
      ratesCache.set(cacheKey, rates);
    }
    if (rates === undefined) continue;
    db.update(tokenUsage)
      .set(costFromRates(row, rates))
      .where(
        and(
          eq(tokenUsage.buildId, row.buildId),
          eq(tokenUsage.model, row.model),
          eq(tokenUsage.accountId, row.accountId),
        ),
      )
      .run();
  }
}
