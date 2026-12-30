import {
  acpAgentIdFromProvider,
  canonicalHarnessWireModel,
  formatAcpWireModel,
  type HarnessRuntime,
  harnessRuntimeSchema,
  PROVIDER_OAUTH_PRESET_IDS,
  parseAcpWireModel,
  type RouteOverride,
  type SecretBox,
  type ServiceTier,
  type TopModel,
} from '@cairn/shared';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { coordinatorRuleRow, workPolicyFor } from '../../accounts/providers/routing-rules.js';
import {
  listAvailableTopModels,
  listLiveModelCatalog,
  resolveLiveDevinWireModel,
} from '../../accounts/providers/top-models.js';
import type { Db } from '../../db/client.js';
import { provider, routingRule } from '../../db/schema.js';
import { grantedSecretNames, openEnvSecretValues } from '../../integrations/secrets.js';
import { HttpError } from '../../lib/errors.js';
import { activeServerPiProviders } from '../../machines/server-host-accounts.js';
import { harnessRuntimeForTeamProvider } from '../../runtime/tasks/dispatch-eligibility.js';
import type { OarSessionStreamMetadata } from './oar-stream-store.js';

export interface ResolvedWorkerRoute {
  runtime: HarnessRuntime;
  model?: string;
  effort?: string;
  serviceTier?: ServiceTier;
  accountId?: string;
}

export const OAR_METERED_DISPATCH_ACTION = 'oar.metered-dispatch';

export const meteredDispatchPlanSchema = z
  .object({
    sessionId: z.string().min(1),
    runtime: harnessRuntimeSchema,
    provider: z.string().min(1),
    modelId: z.string().min(1),
    prompt: z.string().min(1).max(100_000),
    projectId: z.string().min(1).nullable().optional(),
  })
  .strict();
export type MeteredDispatchPlan = z.infer<typeof meteredDispatchPlanSchema>;

export function parseMeteredDispatchPlan(value: unknown): MeteredDispatchPlan {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const {
      cardDigest: _cardDigest,
      untrustedTurn: _untrustedTurn,
      ...plan
    } = value as Record<string, unknown>;
    return meteredDispatchPlanSchema.parse(plan);
  }
  return meteredDispatchPlanSchema.parse(value);
}

type ProviderCredentialKind = 'subscription' | 'api_key';

function providerCredentialKind(providerId: string): ProviderCredentialKind {
  return (PROVIDER_OAUTH_PRESET_IDS as readonly string[]).includes(providerId)
    ? 'subscription'
    : 'api_key';
}

export function providerIdOfModel(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  const slash = model.indexOf('/');
  return slash > 0 ? model.slice(0, slash) : undefined;
}

export function allowedPiProviderIds(
  db: Pick<Db, 'select'>,
  teamId: string,
  routedProvider: string | undefined,
): Set<string> {
  const rows = db
    .select({ providerId: provider.providerId })
    .from(provider)
    .where(eq(provider.teamId, teamId))
    .all();
  const allowed = new Set<string>();
  for (const row of rows) {
    if (providerCredentialKind(row.providerId) === 'subscription') {
      allowed.add(row.providerId);
    }
  }
  if (routedProvider !== undefined) allowed.add(routedProvider);
  return allowed;
}

export function coordinatorPiProviderIds(
  db: Pick<Db, 'select'>,
  teamId: string,
  routedProvider?: string,
): Set<string> {
  const allowed = allowedPiProviderIds(db, teamId, routedProvider);
  for (const srv of activeServerPiProviders(db)) {
    allowed.add(srv.providerId);
  }
  if (routedProvider !== undefined) return allowed;
  const routed = db
    .select({ provider: routingRule.provider })
    .from(routingRule)
    .where(and(eq(routingRule.teamId, teamId), eq(routingRule.use, 'coordinator')))
    .all();
  for (const rule of routed) allowed.add(rule.provider);
  return allowed;
}

interface MeteredFallbackRoute {
  runtime: HarnessRuntime;
  provider: string;
  modelId: string;
}

export function resolveMeteredFallback(
  db: Pick<Db, 'select'>,
  teamId: string,
  input: {
    runtime: HarnessRuntime;
    model: string | null | undefined;
    excludeProvider?: string | undefined;
  },
): MeteredFallbackRoute | null {
  if (input.runtime !== 'pi') return null;
  const model = input.model?.trim();
  if (model === undefined || model === '') return null;
  const slash = model.indexOf('/');
  const modelId = slash > 0 ? model.slice(slash + 1) : model;
  if (modelId === '') return null;
  const rows = db
    .select({
      providerId: provider.providerId,
      keyed: sql<number>`${provider.apiKeyCipher} is not null`,
      models: provider.models,
    })
    .from(provider)
    .where(eq(provider.teamId, teamId))
    .all();
  const serving = rows.filter(
    (row) =>
      row.providerId !== input.excludeProvider && row.models.some((entry) => entry.id === modelId),
  );
  if (
    serving.some(
      (row) => providerCredentialKind(row.providerId) === 'subscription' && row.keyed === 1,
    )
  ) {
    return null;
  }
  const metered = serving.find(
    (row) => providerCredentialKind(row.providerId) === 'api_key' && row.keyed === 1,
  );
  return metered === undefined ? null : { runtime: 'pi', provider: metered.providerId, modelId };
}

export interface TaskModelChoice {
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
}

export interface WorkerRouteCandidate extends ResolvedWorkerRoute {
  source: 'override' | 'top_models' | 'coordinator_rule' | 'default';
  rank?: number;
  ref?: string;
  choice?: TaskModelChoice;
}

type WorkerRouteOptions = {
  explicitRuntime?: HarnessRuntime;
  overrideModel?: {
    provider: string;
    modelId: string;
    thinkingLevel?: string | null;
    serviceTier?: ServiceTier | null;
  } | null;
  overrideEffort?: string | null;
  machineId?: string | undefined;
};

function resolveHarnessWireModel(
  db: Db,
  teamId: string,
  runtime: HarnessRuntime,
  providerId: string,
  modelId: string,
  thinkingLevel?: string | null,
  machineId?: string,
): string | null {
  if (runtime === 'pi') return `${providerId}/${modelId}`;
  if (runtime === 'devin' || providerId === 'devin') {
    return resolveLiveDevinWireModel(db, teamId, modelId, thinkingLevel, {
      ...(machineId !== undefined ? { machineId } : {}),
    });
  }
  if (runtime === 'acp') {
    const agentId = acpAgentIdFromProvider(providerId) ?? parseAcpWireModel(modelId)?.agentId;
    if (agentId !== undefined && agentId !== null) {
      return formatAcpWireModel(agentId, modelId);
    }
  }
  return modelId;
}

export function resolveHarnessEffort(
  runtime: HarnessRuntime,
  thinkingLevel?: string | null,
): string | undefined {
  const trimmed = thinkingLevel?.trim();
  if (!trimmed) return undefined;
  if (runtime === 'devin' && trimmed === 'off') return 'none';
  return trimmed;
}

export interface WorkerRunModel {
  choice: TaskModelChoice | null;
  runtime: HarnessRuntime;
  model: string | undefined;
  effort: string | undefined;
}

export function pickedWorkerModel(
  linkedTodo: { routeOverride: RouteOverride | null } | undefined,
  meta: OarSessionStreamMetadata | null,
): TopModel | null | undefined {
  return linkedTodo?.routeOverride?.model ?? meta?.modelChoice;
}

export function workerRunModel(
  db: Db,
  teamId: string,
  lastRuntime: HarnessRuntime,
  picked: TaskModelChoice | null | undefined,
  lastModel: string | undefined,
): WorkerRunModel {
  const choice = picked === undefined ? null : (picked ?? taskDefaultModel(db, teamId));
  if (choice === null) {
    return { choice, runtime: lastRuntime, model: lastModel, effort: undefined };
  }
  const runtime = harnessRuntimeForTeamProvider(db, teamId, choice.provider);
  return {
    choice,
    runtime,
    model: canonicalHarnessWireModel(runtime, choice.modelId, choice.provider),
    effort: resolveHarnessEffort(runtime, choice.thinkingLevel),
  };
}

export function resolveWorkerRouteCandidates(
  db: Db,
  teamId: string,
  opts: WorkerRouteOptions,
): WorkerRouteCandidate[] {
  const override = opts.overrideModel ?? null;
  const explicitEffort = opts.overrideEffort?.trim() || undefined;
  if (override) {
    const effectiveThinkingLevel = explicitEffort ?? override.thinkingLevel ?? null;
    const runtime =
      opts.explicitRuntime ?? harnessRuntimeForTeamProvider(db, teamId, override.provider);
    const model = resolveHarnessWireModel(
      db,
      teamId,
      runtime,
      override.provider,
      override.modelId,
      effectiveThinkingLevel,
      opts.machineId,
    );
    if (model === null) {
      const validModels = listLiveModelCatalog(db, teamId, { provider: override.provider }).models;
      const suffix =
        validModels.length > 0
          ? ` Valid models: ${validModels.slice(0, 25).join(', ')}. Call list_models to inspect the live catalog.`
          : ' Call list_models to inspect the live catalog.';
      throw new HttpError(
        400,
        `Unknown or invalid model: ${override.provider}/${override.modelId}.${suffix}`,
      );
    }
    const effort = resolveHarnessEffort(runtime, effectiveThinkingLevel);
    return [
      {
        runtime,
        model,
        ...(effort !== undefined ? { effort } : {}),
        ...(override.serviceTier ? { serviceTier: override.serviceTier } : {}),
        source: 'override',
        choice: {
          provider: override.provider,
          modelId: override.modelId,
          thinkingLevel: effectiveThinkingLevel,
        },
      },
    ];
  }
  const top = listAvailableTopModels(db, teamId)
    .map((picked, index) => {
      const effectiveThinkingLevel = explicitEffort ?? picked.thinkingLevel ?? null;
      const runtime = harnessRuntimeForTeamProvider(db, teamId, picked.provider);
      const model = resolveHarnessWireModel(
        db,
        teamId,
        runtime,
        picked.provider,
        picked.modelId,
        effectiveThinkingLevel,
        opts.machineId,
      );
      return { picked, effectiveThinkingLevel, rank: index + 1, runtime, model };
    })
    .filter(
      (entry): entry is typeof entry & { model: string } =>
        entry.model !== null &&
        (opts.explicitRuntime === undefined || entry.runtime === opts.explicitRuntime),
    )
    .map(({ picked, effectiveThinkingLevel, rank, runtime, model }) => {
      const effort = resolveHarnessEffort(runtime, effectiveThinkingLevel);
      return {
        runtime,
        model,
        ...(effort !== undefined ? { effort } : {}),
        ...(picked.serviceTier ? { serviceTier: picked.serviceTier } : {}),
        source: 'top_models' as const,
        rank,
        ref: `${picked.provider}/${picked.modelId}`,
        choice: {
          provider: picked.provider,
          modelId: picked.modelId,
          thinkingLevel: effectiveThinkingLevel,
          ...(picked.serviceTier !== undefined ? { serviceTier: picked.serviceTier } : {}),
        },
      };
    });
  if (top.length > 0) return top;
  const coord = coordinatorRuleRow(db, teamId);
  const route =
    coord !== null && coord.provider !== null && coord.modelId !== null
      ? {
          provider: coord.provider,
          modelId: coord.modelId,
          thinkingLevel: explicitEffort ?? coord.thinkingLevel,
        }
      : null;
  const routedRuntime: HarnessRuntime =
    route === null ? 'antigravity' : harnessRuntimeForTeamProvider(db, teamId, route.provider);
  const runtime = opts.explicitRuntime ?? routedRuntime;
  const model =
    route !== null && runtime === routedRuntime
      ? (resolveHarnessWireModel(
          db,
          teamId,
          runtime,
          route.provider,
          route.modelId,
          route.thinkingLevel,
        ) ?? undefined)
      : undefined;
  const effort =
    route !== null && runtime === routedRuntime
      ? resolveHarnessEffort(runtime, route.thinkingLevel)
      : resolveHarnessEffort(runtime, explicitEffort);
  return [
    {
      runtime,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(coord?.serviceTier ? { serviceTier: coord.serviceTier } : {}),
      source: route === null ? 'default' : 'coordinator_rule',
      ...(route !== null && runtime === routedRuntime
        ? {
            choice: {
              provider: route.provider,
              modelId: route.modelId,
              thinkingLevel: route.thinkingLevel,
            },
          }
        : {}),
    },
  ];
}

export function taskDefaultModel(db: Db, teamId: string): TaskModelChoice | null {
  const [best] = resolveWorkerRouteCandidates(db, teamId, {});
  return best?.choice ?? null;
}

export function resolveWorkerRoute(
  db: Db,
  teamId: string,
  explicitRuntimeOrOpts?: HarnessRuntime | WorkerRouteOptions,
): ResolvedWorkerRoute {
  const opts =
    typeof explicitRuntimeOrOpts === 'string' || explicitRuntimeOrOpts === undefined
      ? {
          ...(explicitRuntimeOrOpts !== undefined
            ? { explicitRuntime: explicitRuntimeOrOpts }
            : {}),
        }
      : explicitRuntimeOrOpts;
  const [best] = resolveWorkerRouteCandidates(db, teamId, opts);
  if (best === undefined) throw new Error('worker routing produced no candidate');
  return {
    runtime: best.runtime,
    ...(best.model !== undefined ? { model: best.model } : {}),
    ...(best.effort !== undefined ? { effort: best.effort } : {}),
  };
}

export function workerDispatchEnv(
  db: Db,
  secretBox: SecretBox,
  teamId: string,
  projectId: string | null,
): Record<string, string> | undefined {
  const grantedIds = workPolicyFor(db, teamId, 'session').secrets;
  if (grantedIds.length === 0) return undefined;
  const env = openEnvSecretValues({ db, box: secretBox }, teamId, grantedIds, projectId);
  return Object.keys(env).length > 0 ? env : undefined;
}

export function workerDispatchSecretNames(
  db: Db,
  teamId: string,
  projectId: string | null,
): string[] {
  return grantedSecretNames(db, teamId, workPolicyFor(db, teamId, 'session').secrets, projectId);
}
