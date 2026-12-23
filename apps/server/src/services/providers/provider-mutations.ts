import { type ProviderRecord, topModelsSchema } from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  build,
  chiefThread,
  chiefTurnUsage,
  project,
  provider,
  routingRule,
  session,
  teamTopModels,
  todo,
  tokenUsage,
} from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { safeParseJson } from '../../lib/safe-json.js';
import { invalidateRelayCatalogCache } from './model-liveness.js';
import {
  nextProviderVersion,
  providerCredentialId,
  replaceProviderCredential,
  withProviderCredentialId,
} from './provider-configuration.js';
import { readProviderOrder, writeProviderOrder } from './provider-harness-sources.js';
import { providerHealth } from './provider-health.js';
import {
  assertProviderIdFree,
  getProviderRow,
  normalizeProviderModels,
  type ProviderBody,
  type ProviderDeps,
  toProviderRecord,
} from './provider-store.js';
import { clearProviderUsageCache } from './provider-usage.js';

function renamedModelKey(model: string, from: string, to: string): string | null {
  const prefix = `${from}/`;
  return model.startsWith(prefix) ? `${to}/${model.slice(prefix.length)}` : null;
}

function sumCost(a: number | null, b: number | null): number | null {
  return a === null && b === null ? null : (a ?? 0) + (b ?? 0);
}

function renameTokenUsageKeys(db: Db, scopeIds: readonly string[], from: string, to: string): void {
  if (scopeIds.length === 0) return;
  const rows = db
    .select()
    .from(tokenUsage)
    .where(inArray(tokenUsage.buildId, [...scopeIds]))
    .all()
    .filter((row) => renamedModelKey(row.model, from, to) !== null);
  for (const row of rows) {
    const model = renamedModelKey(row.model, from, to);
    if (model === null) continue;
    const existing = db
      .select()
      .from(tokenUsage)
      .where(
        and(
          eq(tokenUsage.buildId, row.buildId),
          eq(tokenUsage.model, model),
          eq(tokenUsage.accountId, row.accountId),
        ),
      )
      .get();
    if (existing === undefined) {
      db.update(tokenUsage)
        .set({ model })
        .where(
          and(
            eq(tokenUsage.buildId, row.buildId),
            eq(tokenUsage.model, row.model),
            eq(tokenUsage.accountId, row.accountId),
          ),
        )
        .run();
      continue;
    }
    db.update(tokenUsage)
      .set({
        input: existing.input + row.input,
        output: existing.output + row.output,
        cacheRead: existing.cacheRead + row.cacheRead,
        cacheWrite: existing.cacheWrite + row.cacheWrite,
        costInput: sumCost(existing.costInput, row.costInput),
        costOutput: sumCost(existing.costOutput, row.costOutput),
        costCacheRead: sumCost(existing.costCacheRead, row.costCacheRead),
        costCacheWrite: sumCost(existing.costCacheWrite, row.costCacheWrite),
        costTotal: sumCost(existing.costTotal, row.costTotal),
      })
      .where(
        and(
          eq(tokenUsage.buildId, row.buildId),
          eq(tokenUsage.model, model),
          eq(tokenUsage.accountId, row.accountId),
        ),
      )
      .run();
    db.delete(tokenUsage)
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

function renameChiefTurnUsageKeys(
  db: Db,
  threadIds: readonly string[],
  from: string,
  to: string,
): void {
  if (threadIds.length === 0) return;
  const rows = db
    .select()
    .from(chiefTurnUsage)
    .where(inArray(chiefTurnUsage.threadId, [...threadIds]))
    .all()
    .filter((row) => renamedModelKey(row.model, from, to) !== null);
  for (const row of rows) {
    const model = renamedModelKey(row.model, from, to);
    if (model === null) continue;
    const existing = db
      .select()
      .from(chiefTurnUsage)
      .where(
        and(
          eq(chiefTurnUsage.stepId, row.stepId),
          eq(chiefTurnUsage.model, model),
          eq(chiefTurnUsage.accountId, row.accountId),
        ),
      )
      .get();
    if (existing === undefined) {
      db.update(chiefTurnUsage)
        .set({ model })
        .where(
          and(
            eq(chiefTurnUsage.stepId, row.stepId),
            eq(chiefTurnUsage.model, row.model),
            eq(chiefTurnUsage.accountId, row.accountId),
          ),
        )
        .run();
      continue;
    }
    db.update(chiefTurnUsage)
      .set({
        input: existing.input + row.input,
        output: existing.output + row.output,
        cacheRead: existing.cacheRead + row.cacheRead,
        cacheWrite: existing.cacheWrite + row.cacheWrite,
        cacheWrite1h: existing.cacheWrite1h + row.cacheWrite1h,
        ttftMs: existing.ttftMs ?? row.ttftMs,
        contextTokens: existing.contextTokens ?? row.contextTokens,
        contextWindow: existing.contextWindow ?? row.contextWindow,
        compactAt: existing.compactAt ?? row.compactAt,
      })
      .where(
        and(
          eq(chiefTurnUsage.stepId, row.stepId),
          eq(chiefTurnUsage.model, model),
          eq(chiefTurnUsage.accountId, row.accountId),
        ),
      )
      .run();
    db.delete(chiefTurnUsage)
      .where(
        and(
          eq(chiefTurnUsage.stepId, row.stepId),
          eq(chiefTurnUsage.model, row.model),
          eq(chiefTurnUsage.accountId, row.accountId),
        ),
      )
      .run();
  }
}

function renameProviderReferences(db: Db, teamId: string, from: string, to: string): void {
  for (const rule of db.select().from(routingRule).where(eq(routingRule.teamId, teamId)).all()) {
    if (rule.provider === from) {
      db.update(routingRule)
        .set({ provider: to, updatedAt: nowMs() })
        .where(eq(routingRule.id, rule.id))
        .run();
    }
  }

  for (const row of db
    .select({ id: project.id, modelOverrides: project.modelOverrides })
    .from(project)
    .where(eq(project.teamId, teamId))
    .all()) {
    const overrides = row.modelOverrides;
    if (overrides === null || overrides === undefined) continue;
    const coordinator =
      overrides.coordinator?.provider === from
        ? { ...overrides.coordinator, provider: to }
        : overrides.coordinator;
    if (coordinator === overrides.coordinator) continue;
    db.update(project)
      .set({ modelOverrides: { ...overrides, coordinator } })
      .where(eq(project.id, row.id))
      .run();
  }

  const buildIds = db
    .select({ id: build.id })
    .from(build)
    .innerJoin(todo, eq(build.todoId, todo.id))
    .where(eq(todo.teamId, teamId))
    .all()
    .map((row) => row.id);
  const workerSessionIds = db
    .select({ id: session.id })
    .from(session)
    .where(and(eq(session.teamId, teamId), eq(session.kind, 'worker')))
    .all()
    .map((row) => row.id);
  const threadIds = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(eq(chiefThread.teamId, teamId))
    .all()
    .map((row) => row.id);
  const scopeIds = [...new Set([...buildIds, ...workerSessionIds]), ...threadIds];
  if (scopeIds.length > 0) {
    renameTokenUsageKeys(db, scopeIds, from, to);
    renameChiefTurnUsageKeys(db, threadIds, from, to);
  }

  const topModelsRow = db
    .select({ models: teamTopModels.models })
    .from(teamTopModels)
    .where(eq(teamTopModels.teamId, teamId))
    .get();
  if (topModelsRow !== undefined) {
    const rawModels = safeParseJson(topModelsRow.models);
    const parsed = rawModels.ok ? topModelsSchema.safeParse(rawModels.value) : null;
    if (parsed?.success && parsed.data.some((m) => m.provider === from)) {
      db.update(teamTopModels)
        .set({
          models: JSON.stringify(
            parsed.data.map((m) => (m.provider === from ? { ...m, provider: to } : m)),
          ),
        })
        .where(eq(teamTopModels.teamId, teamId))
        .run();
    }
  }
}

export function updateProvider(
  deps: ProviderDeps,
  teamId: string,
  id: string,
  patch: Partial<ProviderBody>,
): ProviderRecord {
  const row = getProviderRow(deps, teamId, id);
  if (!row) throw notFound(`provider ${id}`);
  const renameTo =
    patch.providerId !== undefined && patch.providerId !== row.providerId ? patch.providerId : null;
  if (renameTo !== null) assertProviderIdFree(deps, teamId, renameTo, id);
  deps.db.transaction(() => {
    deps.db
      .update(provider)
      .set({
        ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
        ...(patch.api !== undefined ? { api: patch.api } : {}),
        ...(patch.authHeader !== undefined ? { authHeader: patch.authHeader } : {}),
        ...(patch.models !== undefined ? { models: normalizeProviderModels(patch.models) } : {}),
        ...(patch.apiKey !== undefined
          ? replaceProviderCredential(
              patch.compat ?? row.compat,
              patch.apiKey === null ? null : deps.box.seal(patch.apiKey),
            )
          : patch.compat === undefined
            ? {}
            : { compat: withProviderCredentialId(patch.compat, providerCredentialId(row)) }),
        updatedAt: nextProviderVersion(),
      })
      .where(eq(provider.id, id))
      .run();
    if (renameTo !== null) renameProviderReferences(deps.db, teamId, row.providerId, renameTo);
  });
  const updated = getProviderRow(deps, teamId, id);
  if (!updated) throw new Error('provider missing after update');
  if (
    renameTo !== null ||
    patch.apiKey !== undefined ||
    patch.baseUrl !== undefined ||
    patch.authHeader !== undefined
  ) {
    providerHealth.recordSuccess(`${teamId}/${row.providerId}`);
    invalidateRelayCatalogCache(teamId, row.providerId);
    if (renameTo !== null) {
      providerHealth.recordSuccess(`${teamId}/${renameTo}`);
      invalidateRelayCatalogCache(teamId, renameTo);
    }
    clearProviderUsageCache();
  }
  return toProviderRecord(updated);
}

function cleanupProviderReferences(
  db: Db,
  teamId: string,
  recordId: string,
  providerId: string,
): void {
  db.delete(routingRule)
    .where(and(eq(routingRule.teamId, teamId), eq(routingRule.provider, providerId)))
    .run();

  for (const row of db
    .select({ id: project.id, modelOverrides: project.modelOverrides })
    .from(project)
    .where(eq(project.teamId, teamId))
    .all()) {
    const overrides = row.modelOverrides;
    if (overrides?.coordinator?.provider !== providerId) continue;
    const { coordinator: _removed, ...rest } = overrides;
    const nextOverrides = Object.keys(rest).length === 0 ? null : rest;
    db.update(project).set({ modelOverrides: nextOverrides }).where(eq(project.id, row.id)).run();
  }

  const topModelsRow = db
    .select({ models: teamTopModels.models, updatedAt: teamTopModels.updatedAt })
    .from(teamTopModels)
    .where(eq(teamTopModels.teamId, teamId))
    .get();
  if (topModelsRow !== undefined) {
    const rawModels = safeParseJson(topModelsRow.models);
    const parsed = rawModels.ok ? topModelsSchema.safeParse(rawModels.value) : null;
    if (parsed?.success && parsed.data.some((m) => m.provider === providerId)) {
      const remaining = parsed.data.filter((m) => m.provider !== providerId);
      if (remaining.length === 0) {
        db.delete(teamTopModels).where(eq(teamTopModels.teamId, teamId)).run();
      } else {
        db.update(teamTopModels)
          .set({
            models: JSON.stringify(remaining),
            updatedAt: Math.max(nowMs(), topModelsRow.updatedAt + 1),
          })
          .where(eq(teamTopModels.teamId, teamId))
          .run();
      }
    }
  }

  const order = readProviderOrder(db, teamId);
  const orderKey = `provider:${recordId}`;
  if (order?.includes(orderKey)) {
    writeProviderOrder(
      db,
      teamId,
      order.filter((key) => key !== orderKey),
    );
  }
}

export function deleteProvider(deps: ProviderDeps, teamId: string, id: string): boolean {
  const row = getProviderRow(deps, teamId, id);
  if (!row) return false;
  deps.db.transaction(() => {
    deps.db.delete(provider).where(eq(provider.id, id)).run();
    cleanupProviderReferences(deps.db, teamId, id, row.providerId);
  });
  providerHealth.recordSuccess(`${teamId}/${row.providerId}`);
  invalidateRelayCatalogCache(teamId, row.providerId);
  clearProviderUsageCache();
  return true;
}
