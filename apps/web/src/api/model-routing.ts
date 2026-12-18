import {
  OAR_MANAGED_HARNESSES,
  type ProviderRecord,
  type RouteUse,
  type RoutingRuleRecord,
  type RuleFix,
  type RuleIssue,
  type TeamRoutingSettings,
} from '@cairn/shared';
import { useQuery } from '@tanstack/react-query';
import type { ModelOption } from '../fixtures/records.js';
import { api } from './client.js';
import type { ModelRouting } from './model-routing-types.js';

export type { ModelRouting };

export const MODEL_ROUTING_KEY = 'model-routing';

export const QUOTA_REFRESH_MS = 60_000;

export const modelRoutingQuery = (teamId: string | undefined) => ({
  queryKey: [MODEL_ROUTING_KEY, teamId] as const,
  queryFn: () => api.get<ModelRouting>(`/api/teams/${teamId}/model-routing`),
  staleTime: 60_000,
});

export function useModelRouting(teamId: string | undefined, live: boolean, poll = true) {
  return useQuery({
    ...modelRoutingQuery(teamId),
    enabled: live && teamId !== undefined,
    refetchInterval: poll ? QUOTA_REFRESH_MS : false,
  });
}

export const ROUTE_USE_LABELS: Record<RouteUse, string> = {
  coordinator: 'Coordinator',
  session: '任务',
  review: '评审',
};

export const ROLE_MATRIX_USES: readonly RouteUse[] = ['coordinator', 'session', 'review'];

const SUBSCRIPTION_RUNTIMES: ReadonlySet<string> = new Set([
  'claude-code',
  ...OAR_MANAGED_HARNESSES.map((h) => h.id).filter((id) => id !== 'pi'),
]);

export interface RoutingTargetRow {
  id: string;
  name: string;
  unavailable: boolean;
  record: ProviderRecord;
}

export function routingTargets({
  providers,
  routing,
}: {
  providers: readonly ProviderRecord[];
  routing: ModelRouting | undefined;
}): RoutingTargetRow[] {
  return providers.map((record) => {
    const connections = (routing?.connections ?? []).filter((c) => c.id === record.id);
    return {
      id: `provider:${record.id}`,
      name: record.label,
      unavailable: connections.length > 0 && connections.every((c) => c.available === false),
      record,
    };
  });
}

const LEGACY_RUNTIME_PROVIDER = 'pi';

// The target a rule runs on, as the server routes it: the provider its slug names, and a rule kept from the old `pi`
// runtime goes to the first provider that serves its model (routing-rules.ts).
function targetOfRule(
  provider: string,
  modelId: string,
  targets: readonly RoutingTargetRow[],
  options: readonly ModelOption[],
) {
  const own = targets.find((target) => target.record.providerId === provider);
  if (own !== undefined || provider !== LEGACY_RUNTIME_PROVIDER) return own;
  return targets.find(
    (target) =>
      target.record.models.some((model) => model.id === modelId) ||
      options.some((o) => o.provider === target.record.providerId && o.modelId === modelId),
  );
}

/** What 修复 does for a rule that cannot run, the same wherever the rule shows. */
export type RuleRepair =
  | { kind: 'apply'; use: RouteUse; fix: RuleFix }
  | { kind: 'provider'; item?: string; name?: string }
  | { kind: 'machines' }
  | { kind: 'project'; projectId: string };

function ruleModel(settings: TeamRoutingSettings, use: RouteUse) {
  const rule = settings.rules.find((r) => r.use === use);
  const fallback = rule === undefined && use === 'session' ? settings.sessionDefault : undefined;
  const provider = rule?.provider ?? fallback?.provider ?? null;
  const modelId = rule?.modelId ?? fallback?.modelId ?? null;
  return provider === null || modelId === null ? null : { rule, provider, modelId };
}

// A server-listed issue applies its suggested change; without one, 修复 opens the place that fixes the reason.
export function issueRepair(
  issue: RuleIssue,
  settings: TeamRoutingSettings,
  targets: readonly RoutingTargetRow[],
  options: readonly ModelOption[],
): RuleRepair {
  if (issue.suggested !== null) return { kind: 'apply', use: issue.use, fix: issue.suggested };
  if (issue.reason === 'runtime-disabled' || issue.reason === 'machine-unusable') {
    return { kind: 'machines' };
  }
  const model = ruleModel(settings, issue.use);
  const target =
    issue.reason === 'provider-no-key' && issue.provider !== undefined && model !== null
      ? targetOfRule(issue.provider, model.modelId, targets, options)
      : undefined;
  return target === undefined
    ? { kind: 'provider' }
    : { kind: 'provider', item: target.id, name: target.name };
}

// Without a server issue, a rule is broken when its target is unavailable or the provider it names is gone.
function ruleState(
  provider: string,
  target: RoutingTargetRow | undefined,
): { broken: boolean; fix?: RuleRepair } {
  if (target?.unavailable === true)
    return { broken: true, fix: { kind: 'provider', item: target.id, name: target.name } };
  if (target === undefined && !SUBSCRIPTION_RUNTIMES.has(provider))
    return { broken: true, fix: { kind: 'provider' } };
  return { broken: false };
}

export interface RoleMatrixRow {
  use: RouteUse;
  rule: RoutingRuleRecord | null;
  fallbackDefault: { provider: string; modelId: string } | null;
  matchedOption: ModelOption | undefined;
  unavailable: boolean;
  issue: RuleIssue | undefined;
  repair: RuleRepair | undefined;
  suggestedReplacement: ModelOption | null;
}

export function suggestAvailableModel(
  options: readonly ModelOption[],
  exclude?: { provider: string; modelId: string },
): ModelOption | null {
  const usable = options.filter((o) => o.liveness !== 'dead' && o.updateRequired === undefined);
  if (exclude !== undefined) {
    return (
      usable.find((o) => !(o.provider === exclude.provider && o.modelId === exclude.modelId)) ??
      null
    );
  }
  return usable[0] ?? null;
}

export function buildRoleMatrixRows({
  settings,
  targets,
  options,
}: {
  settings: TeamRoutingSettings;
  targets: readonly RoutingTargetRow[];
  options: readonly ModelOption[];
}): RoleMatrixRow[] {
  return ROLE_MATRIX_USES.map((use) => {
    const rule = settings.rules.find((r) => r.use === use) ?? null;
    const fallback =
      rule === null &&
      use === 'session' &&
      settings.sessionDefault?.provider != null &&
      settings.sessionDefault.modelId != null
        ? {
            provider: settings.sessionDefault.provider,
            modelId: settings.sessionDefault.modelId,
          }
        : null;
    const provider = rule?.provider ?? fallback?.provider ?? null;
    const modelId = rule?.modelId ?? fallback?.modelId ?? null;
    const matchedOption =
      provider !== null && modelId !== null
        ? options.find(
            (o) =>
              o.liveness !== 'dead' &&
              o.updateRequired === undefined &&
              (provider === LEGACY_RUNTIME_PROVIDER
                ? o.runtime === 'pi' && o.modelId === modelId
                : o.provider === provider && o.modelId === modelId),
          )
        : undefined;
    const target =
      provider !== null && modelId !== null
        ? targetOfRule(provider, modelId, targets, options)
        : undefined;
    const issue = settings.ruleIssues?.find((item) => item.use === use);
    const state =
      issue !== undefined
        ? { broken: true, fix: issueRepair(issue, settings, targets, options) }
        : provider !== null
          ? ruleState(provider, target)
          : { broken: false };
    const unavailable = state.broken || (rule !== null && matchedOption === undefined);
    const suggestedFromIssue =
      issue?.suggested != null
        ? options.find(
            (o) =>
              o.provider === issue.suggested?.provider &&
              o.modelId === issue.suggested?.modelId &&
              o.liveness !== 'dead' &&
              o.updateRequired === undefined,
          )
        : undefined;
    const suggestedReplacement = !unavailable
      ? null
      : (suggestedFromIssue ??
        suggestAvailableModel(
          options,
          provider !== null && modelId !== null ? { provider, modelId } : undefined,
        ));
    return {
      use,
      rule,
      fallbackDefault: fallback,
      matchedOption,
      unavailable,
      issue,
      repair: state.fix,
      suggestedReplacement,
    };
  });
}
