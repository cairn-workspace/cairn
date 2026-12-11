import type {
  ChiefGetResponse,
  ChiefThread,
  ImPairingRequestRecord,
  MachineRecord,
  ModelSourcesEnvelope,
  NotificationsResponse,
  ProjectRecord,
  PrPanelRow,
  SkillRecord,
  TeamRecord,
  TeamRoutingSettings,
  TodoRecord,
  TopModelsEnvelope,
  UserRecord,
} from '@cairn/shared';
import type { QueryClient } from '@tanstack/react-query';
import { BOOTSTRAP_QUERY_KEY } from './bootstrap-key.js';
import { cliSubscriptionQueryKey } from './cli-subscriptions.js';
import { FREQUENT_MODELS_KEY } from './frequent-models.js';
import {
  INSTANCE_QUERY_KEY,
  type InstanceEnvelope,
  projectsQueryKey,
  tasksQueryKey,
} from './hooks.js';
import { MODEL_ROUTING_KEY, type ModelRouting } from './model-routing.js';
import { ROUTING_SETTINGS_KEY } from './routing-settings.js';

export { BOOTSTRAP_QUERY_KEY };

export interface BootstrapPayload {
  user: UserRecord;
  teams: TeamRecord[];
  teamId: string;
  projects: ProjectRecord[];
  todos: TodoRecord[];
  archivedTodos: TodoRecord[];
  tasks: { entries: unknown[] };
  chief: ChiefGetResponse;
  chiefThreads: ChiefThread[];
  machines: MachineRecord[];
  providers: {
    presets: unknown[];
    providers: unknown[];
    order?: string[] | null;
    canTestConnection?: boolean;
  };
  modelSources: ModelSourcesEnvelope;
  modelRouting: ModelRouting;
  routingSettings: TeamRoutingSettings;
  topModels: TopModelsEnvelope;
  skills: SkillRecord[];
  claudeSubscriptions: unknown[];
  devinSubscriptions: unknown[];
  antigravitySubscriptions: unknown[];
  prs: PrPanelRow[];
  notifications: NotificationsResponse;
  imPairingRequests: ImPairingRequestRecord[];
}

export function isBootstrapPayload(value: unknown): value is BootstrapPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Partial<BootstrapPayload>;
  return (
    candidate.user != null &&
    typeof candidate.teamId === 'string' &&
    Array.isArray(candidate.teams) &&
    Array.isArray(candidate.projects)
  );
}

const bootstrapTodosState = new WeakMap<QueryClient, { teamId: string; updateCount: number }>();

export function isBootstrapOnlyTodos(qc: QueryClient, teamId: string | undefined): boolean {
  if (teamId === undefined) return false;
  const recorded = bootstrapTodosState.get(qc);
  if (recorded === undefined || recorded.teamId !== teamId) return false;
  const state = qc.getQueryState(['todos', teamId]);
  return state !== undefined && state.dataUpdateCount === recorded.updateCount;
}

export function hydrateBootstrapCache(
  qc: QueryClient,
  payload: BootstrapPayload,
  updatedAt = Date.now(),
): void {
  const opts = { updatedAt };
  const { teamId } = payload;
  qc.setQueryData(['session'], payload.user, opts);
  qc.setQueryData<InstanceEnvelope>(
    INSTANCE_QUERY_KEY,
    { instance: payload.teams.find((team) => team.id === teamId) ?? null, singleUser: true },
    opts,
  );
  qc.setQueryData(projectsQueryKey(teamId), payload.projects, opts);
  qc.setQueryData(['todos', teamId], payload.todos, opts);
  bootstrapTodosState.set(qc, {
    teamId,
    updateCount: qc.getQueryState(['todos', teamId])?.dataUpdateCount ?? 1,
  });
  qc.setQueryData(['todos', teamId, 'archived'], payload.archivedTodos, opts);
  qc.setQueryData(tasksQueryKey(teamId), payload.tasks, opts);
  qc.setQueryData(['chief', teamId, null], payload.chief, opts);
  qc.setQueryData(['chiefThreads', teamId], payload.chiefThreads, opts);
  qc.setQueryData(['machines', teamId], payload.machines, opts);
  qc.setQueryData(['providers', teamId], payload.providers, opts);
  qc.setQueryData(['model-sources', teamId], payload.modelSources, opts);
  qc.setQueryData([MODEL_ROUTING_KEY, teamId], payload.modelRouting, opts);
  qc.setQueryData([ROUTING_SETTINGS_KEY, teamId], payload.routingSettings, opts);
  qc.setQueryData([FREQUENT_MODELS_KEY, teamId], payload.topModels, opts);
  qc.setQueryData(['skills', teamId], payload.skills, opts);
  qc.setQueryData(cliSubscriptionQueryKey('claude', teamId), payload.claudeSubscriptions, opts);
  qc.setQueryData(cliSubscriptionQueryKey('devin', teamId), payload.devinSubscriptions, opts);
  qc.setQueryData(
    cliSubscriptionQueryKey('antigravity', teamId),
    payload.antigravitySubscriptions,
    opts,
  );
  qc.setQueryData(['prs', teamId, null], payload.prs, opts);
  qc.setQueryData(['notifications', teamId], payload.notifications, opts);
  qc.setQueryData(['imPairingRequests', teamId], { requests: payload.imPairingRequests }, opts);
}
