import {
  OAR_MANAGED_HARNESSES,
  type ProjectModelChoice,
  type ProviderRecord,
  type RouteUse,
  type RuleFix,
  type RuleIssue,
  type TeamRoutingSettings,
} from '@cairn/shared';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { ModelOption } from '../fixtures/records.js';
import type { TFunc } from '../i18n/translate.js';
import { api } from './client.js';
import type { ModelRouting } from './model-routing-types.js';

export type { ModelRouting };

export interface RoutingSource {
  id: string;
  name: string;
  tag?: string;
  target?: string;
  broken?: boolean;
  /** The 修复 control a broken rule shows in place of its tag. */
  fix?: ReactNode;
  lead?: ReactNode;
}

export interface RoutingSourceGroup {
  label: string;
  nodes: RoutingSource[];
}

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

const GRAPH_USES: readonly RouteUse[] = ['coordinator', 'session', 'review'];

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

function modelName(provider: string, modelId: string, options: readonly ModelOption[]) {
  return (
    options.find((o) => o.provider === provider && o.modelId === modelId)?.modelName ??
    options.find((o) => o.modelId === modelId)?.modelName ??
    modelId
  );
}

export type RuleGraphNode = Omit<RoutingSourceGroup['nodes'][number], 'fix'> & {
  repair?: RuleRepair;
};

export function ruleGraphGroups(
  settings: TeamRoutingSettings,
  targets: readonly RoutingTargetRow[],
  options: readonly ModelOption[],
  t: TFunc,
  projectChoices: readonly {
    id: string;
    projectId: string;
    name: string;
    choice: ProjectModelChoice;
  }[] = [],
): { label: string; nodes: RuleGraphNode[] }[] {
  const projects = projectChoices.map(({ id, projectId, name, choice }) => {
    const target = targetOfRule(choice.provider, choice.modelId, targets, options);
    const state = ruleState(choice.provider, target);
    return {
      id: `project:${id}`,
      name,
      tag: modelName(choice.provider, choice.modelId, options),
      ...(target !== undefined ? { target: target.id } : {}),
      broken: state.broken,
      ...(state.broken ? { repair: { kind: 'project' as const, projectId } } : {}),
    };
  });
  const agents: RuleGraphNode[] = [];
  for (const use of GRAPH_USES) {
    const model = ruleModel(settings, use);
    if (model === null) continue;
    const { rule, provider, modelId } = model;
    const target = targetOfRule(provider, modelId, targets, options);
    const name = modelName(provider, modelId, options);
    const issue = settings.ruleIssues?.find((item) => item.use === use);
    const state =
      issue === undefined
        ? ruleState(provider, target)
        : { broken: true, fix: issueRepair(issue, settings, targets, options) };
    agents.push({
      id: use,
      name: t(ROUTE_USE_LABELS[use]),
      tag: rule === undefined ? t('{model} · 默认', { model: name }) : name,
      ...(target !== undefined ? { target: target.id } : {}),
      broken: state.broken,
      ...(state.fix !== undefined ? { repair: state.fix } : {}),
    });
  }
  const groups: { label: string; nodes: RuleGraphNode[] }[] = [];
  if (agents.length > 0) groups.push({ label: t('Coordinator 与任务'), nodes: agents });
  if (projects.length > 0) groups.push({ label: t('项目单独设置'), nodes: projects });
  return groups;
}
