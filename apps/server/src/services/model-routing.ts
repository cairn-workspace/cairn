import {
  canonicalClaudeModels,
  DEFAULT_DEVIN_MODELS,
  devinCatalogFamilies,
  isDeprecatedPresetModel,
  isInternalAntigravityModelId,
  type RoutingConnection,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { machine, provider } from '../db/schema.js';
import { hasDevinStaticProvider, runnerVendorSignedIn } from './dispatch-eligibility.js';

const CLAUDE_ROUTING_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];

export function isClaudeModel(providerId: string | null, modelId: string | null): boolean {
  return (
    providerId === 'anthropic' || providerId === 'claude-code' || /claude/i.test(modelId ?? '')
  );
}

export function getModelRouting(
  db: Db,
  teamId: string,
  snapshot?: {
    readonly machines?: readonly (typeof machine.$inferSelect)[];
    readonly providers?: readonly (typeof provider.$inferSelect)[];
  },
) {
  const connections: RoutingConnection[] = [];
  const machines =
    snapshot?.machines ??
    db
      .select()
      .from(machine)
      .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
      .all();
  const providers =
    snapshot?.providers ?? db.select().from(provider).where(eq(provider.teamId, teamId)).all();

  for (const row of machines) {
    const liveClaude = row.capabilities?.runtimes?.find((entry) => entry.runtime === 'claude');
    if (
      liveClaude !== undefined
        ? liveClaude.installState === 'available'
        : row.claudeCodeReport?.installed
    ) {
      connections.push({
        id: `claude:${row.id}`,
        vendor: 'anthropic',
        kind: 'subscription',
        models:
          liveClaude !== undefined
            ? canonicalClaudeModels(liveClaude.models ?? []).map((model) => model.id)
            : CLAUDE_ROUTING_MODELS,
        available: runnerVendorSignedIn(row, 'claude'),
      });
    }
    if (row.capabilities?.antigravity?.installed) {
      const rawModels = row.capabilities.antigravity.models ?? [];
      const models = rawModels
        .map((model) => model.id)
        .filter((id) => id !== '' && !isInternalAntigravityModelId(id));
      if (models.length > 0) {
        connections.push({
          id: `antigravity:${row.id}`,
          vendor: 'antigravity',
          kind: 'subscription',
          models,
          available: runnerVendorSignedIn(row, 'antigravity'),
        });
      }
    }
  }

  const devinStaticKeyed = hasDevinStaticProvider(db, teamId, providers);
  const devinProviderRow = providers.find((row) => row.providerId === 'devin');
  if (devinStaticKeyed || machines.some((m) => m.capabilities?.devin?.installed)) {
    const models = (
      devinProviderRow && devinProviderRow.models.length > 0
        ? devinProviderRow.models
        : devinStaticKeyed
          ? DEFAULT_DEVIN_MODELS
          : devinCatalogFamilies(machines.flatMap((m) => m.capabilities?.devin?.models ?? []))
    )
      .map((model) => model.id)
      .filter((id) => id !== '');
    if (models.length > 0) {
      connections.push({
        id: devinProviderRow?.id ?? 'devin:runners',
        vendor: 'devin',
        kind: 'subscription',
        models,
        available:
          devinStaticKeyed ||
          machines.some((m) => runnerVendorSignedIn(m, 'devin', { devinStaticKeyed })),
      });
    }
  }

  for (const row of providers) {
    if (row.providerId === 'devin') continue;
    for (const vendor of ['anthropic', 'openai'] as const) {
      const models = row.models
        .filter(
          (model) =>
            !isDeprecatedPresetModel(row.providerId, model.id) &&
            (vendor === 'anthropic'
              ? isClaudeModel(row.providerId, model.id)
              : !isClaudeModel(row.providerId, model.id)),
        )
        .map((model) => model.id);
      if (models.length === 0) continue;
      connections.push({
        id: row.id,
        vendor,
        kind: row.providerId === 'openai-codex' ? 'subscription' : 'api-key',
        models,
        available: !row.authHeader || row.apiKeyCipher !== null,
      });
    }
  }
  return { connections };
}
