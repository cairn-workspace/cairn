import {
  CODEX_MODEL,
  type CoordinatorDefault,
  DEFAULT_DEVIN_MODELS,
  devinCatalogFamilies,
  devinSweVariant,
  devinWireModel,
  devinWireModelAtEffort,
  filterAgentTools,
  isDeprecatedPresetModel,
  isInternalAntigravityModelId,
  isSessionStepKind,
  type PatchRoutingRuleBody,
  type PatchWorkPolicyBody,
  type PolicyUse,
  type ProjectModelChoice,
  type ProjectModelUse,
  type RemoteToolDef,
  type RequiredCapabilities,
  ROUTE_USES,
  type RouteOverride,
  type RouteUse,
  type RoutingRuleRecord,
  runnerOsOf,
  type SessionDefault,
  type StepKind,
  type TaskRequest,
  type TeamRoutingSettings,
  type TodoOutputKind,
  type TodoSourceKind,
  type WorkPolicyRecord,
} from '@cairn/shared';
import { and, asc, eq, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  chief,
  chiefThread,
  machine,
  project,
  provider,
  routingRule,
  workPolicy,
} from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { t } from '../lib/ui.js';
import { coordinatorToolDefs } from './coordinator-tool-defs.js';
import {
  antigravityUsable,
  claudeCodeUsable,
  devinUsable,
  harnessRuntimeForTeamProvider,
  runnerVendorSignedIn,
} from './dispatch-eligibility.js';
import { builtinModelIds } from './provider-catalog.js';
import {
  DEFAULT_SESSION_MODEL,
  DEFAULT_SESSION_PROVIDER,
  defaultWorkPolicy,
  storedWorkPolicy,
  type WorkPolicyValues,
} from './routing-migration.js';
import type { RouteProfile } from './routing-types.js';
import { activeServerPiProviderFor, activeServerPiProviders } from './server-host-accounts.js';
import { isKeylessEndpoint } from './source-tiers.js';

export type { RouteProfile } from './routing-types.js';

type RoutingRuleRow = typeof routingRule.$inferSelect;
type WorkPolicyRow = typeof workPolicy.$inferSelect;

export interface TeamRoutingSnapshot {
  readonly machines?: readonly (typeof machine.$inferSelect)[];
  readonly providers?: readonly (typeof provider.$inferSelect)[];
  readonly routingRules?: readonly RoutingRuleRow[];
  readonly defaultMachineId?: string | null;
}

export interface RoutedTodo {
  teamId: string;
  projectId?: string | null;
  output?: TodoOutputKind | null;
  sourceKind?: TodoSourceKind | null;
  sourceRef?: string | null;
  routeOverride?: RouteOverride | null;
  request?: TaskRequest | null;
  title?: string;
  spec?: string;
}

const USE_DISPLAY_NAMES: Record<RouteUse, string> = {
  coordinator: 'Coordinator',
  session: 'Session',
  review: 'Reviewer',
};

export function chiefRemoteTools(): readonly RemoteToolDef[] {
  return coordinatorToolDefs();
}

const LEGACY_RUNTIME_PROVIDER = 'pi';
const DEFAULT_SESSION_RULE_ID = 'default-session';
const DEFAULT_COORDINATOR_RULE_ID = 'default-coordinator';
const COORDINATOR_MODEL_PREFERENCE = [/haiku/i, /sonnet/i];
const CLAUDE_CODE_COORDINATOR_MODEL = 'claude-sonnet-5-5';
const ANTHROPIC_API_HOST = 'api.anthropic.com';

export const keylessEndpoint = isKeylessEndpoint;

function servingProviders(
  db: Pick<Db, 'select'>,
  teamId: string,
  modelId: string | null,
  storedOnly = false,
  includeServerAccounts = false,
  snapshot?: TeamRoutingSnapshot,
): { providerId: string; runnable: boolean }[] {
  const rows =
    snapshot?.providers !== undefined
      ? snapshot.providers.map((row) => ({
          providerId: row.providerId,
          models: row.models,
          keyed: row.apiKeyCipher !== null ? 1 : 0,
        }))
      : db
          .select({
            providerId: provider.providerId,
            models: provider.models,
            keyed: sql<number>`${provider.apiKeyCipher} is not null`,
          })
          .from(provider)
          .where(eq(provider.teamId, teamId))
          .orderBy(asc(provider.createdAt), asc(provider.id))
          .all();
  const seenProviders = new Set(rows.map((r) => r.providerId));
  const dbServed = rows.flatMap((row) => {
    const activeModels = row.models.filter(
      (m) => m.id !== '' && !isDeprecatedPresetModel(row.providerId, m.id),
    );
    const stored =
      modelId === null ? activeModels.length > 0 : activeModels.some((m) => m.id === modelId);
    const builtin = !storedOnly && modelId !== null && builtinModelIds(row.providerId).has(modelId);
    if (!stored && !builtin) return [];
    const runnable =
      row.keyed === 1 ||
      keylessEndpoint(row.providerId) ||
      (includeServerAccounts && activeServerPiProviderFor(db, row.providerId) !== null);
    return [{ providerId: row.providerId, runnable, rank: (stored ? 0 : 2) + (runnable ? 0 : 1) }];
  });
  const serverServed = includeServerAccounts
    ? activeServerPiProviders(db)
        .filter((srv) => !seenProviders.has(srv.providerId))
        .flatMap((srv) => {
          const activeModels = srv.models.filter(
            (m) => m.id !== '' && !isDeprecatedPresetModel(srv.providerId, m.id),
          );
          const stored =
            modelId === null ? activeModels.length > 0 : activeModels.some((m) => m.id === modelId);
          const builtin =
            !storedOnly && modelId !== null && builtinModelIds(srv.providerId).has(modelId);
          if (!stored && !builtin) return [];
          return [{ providerId: srv.providerId, runnable: true, rank: stored ? 0 : 2 }];
        })
    : [];
  return [...dbServed, ...serverServed]
    .sort((a, b) => a.rank - b.rank)
    .map(({ providerId, runnable }) => ({ providerId, runnable }));
}

export function resolveRuleProvider<T extends RoutingRuleRow>(
  db: Pick<Db, 'select'>,
  rule: T,
  storedOnly = false,
  snapshot?: TeamRoutingSnapshot,
): T {
  if (rule.provider !== LEGACY_RUNTIME_PROVIDER) return rule;
  const hasOwnRow =
    snapshot?.providers !== undefined
      ? snapshot.providers.some((row) => row.providerId === LEGACY_RUNTIME_PROVIDER)
      : db
          .select({ id: provider.id })
          .from(provider)
          .where(
            and(eq(provider.teamId, rule.teamId), eq(provider.providerId, LEGACY_RUNTIME_PROVIDER)),
          )
          .get() !== undefined;
  if (hasOwnRow) return rule;
  const served = servingProviders(db, rule.teamId, rule.modelId, storedOnly, false, snapshot)[0];
  return served === undefined ? rule : { ...rule, provider: served.providerId };
}

function storedRuleRow(
  db: Pick<Db, 'select'>,
  teamId: string,
  use: RouteUse,
  snapshot?: TeamRoutingSnapshot,
): RoutingRuleRow | null {
  if (snapshot?.routingRules !== undefined) {
    return snapshot.routingRules.find((row) => row.use === use) ?? null;
  }
  return (
    db
      .select()
      .from(routingRule)
      .where(and(eq(routingRule.teamId, teamId), eq(routingRule.use, use)))
      .get() ?? null
  );
}

function ruleRow(
  db: Pick<Db, 'select'>,
  teamId: string,
  use: RouteUse,
  snapshot?: TeamRoutingSnapshot,
): RoutingRuleRow | null {
  const row = storedRuleRow(db, teamId, use, snapshot);
  return row === null ? null : resolveRuleProvider(db, row, false, snapshot);
}

function providerSessionChoice(
  db: Pick<Db, 'select'>,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): { provider: string; modelId: string } | null {
  const rows =
    snapshot?.providers ??
    db
      .select({ providerId: provider.providerId, models: provider.models })
      .from(provider)
      .where(eq(provider.teamId, teamId))
      .all();
  for (const { providerId, runnable } of servingProviders(
    db,
    teamId,
    null,
    false,
    false,
    snapshot,
  )) {
    if (!runnable) continue;
    const models = rows.find((row) => row.providerId === providerId)?.models ?? [];
    const model = models.find((m) => m.id !== '' && !isDeprecatedPresetModel(providerId, m.id));
    if (model !== undefined) return { provider: providerId, modelId: model.id };
  }
  return null;
}

function antigravityDefaultModelId(
  db: Pick<Db, 'select'>,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): string | null {
  if (!antigravityUsable(db, teamId, snapshot?.machines)) return null;
  const onlineMachines =
    snapshot?.machines !== undefined
      ? snapshot.machines.filter((row) => row.online === true && row.retiredAt === null)
      : db
          .select({
            capabilities: machine.capabilities,
            claudeCodeReport: machine.claudeCodeReport,
          })
          .from(machine)
          .where(
            and(eq(machine.teamId, teamId), eq(machine.online, true), isNull(machine.retiredAt)),
          )
          .all();
  const reported = onlineMachines
    .filter((row) => runnerVendorSignedIn(row, 'antigravity'))
    .flatMap((row) => row.capabilities?.antigravity?.models ?? []);
  const usable = reported.filter(
    (model) => model.id !== '' && !isInternalAntigravityModelId(model.id),
  );
  return usable.find((model) => model.id === 'gemini-3.8-flash')?.id ?? usable[0]?.id ?? null;
}

function onlineDevinMachines(db: Pick<Db, 'select'>, teamId: string) {
  return db
    .select({ capabilities: machine.capabilities })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.online, true), isNull(machine.retiredAt)))
    .all();
}

function devinDefaultModelId(
  db: Pick<Db, 'select'>,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): string | null {
  if (!devinUsable(db, teamId, snapshot)) return null;
  const row =
    snapshot?.providers !== undefined
      ? snapshot.providers.find(
          (entry) => entry.providerId === 'devin' && entry.apiKeyCipher !== null,
        )
      : db
          .select({ models: provider.models })
          .from(provider)
          .where(
            and(
              eq(provider.teamId, teamId),
              eq(provider.providerId, 'devin'),
              isNotNull(provider.apiKeyCipher),
            ),
          )
          .get();
  const raw =
    row !== undefined
      ? row.models.length > 0
        ? row.models
        : DEFAULT_DEVIN_MODELS
      : devinCatalogFamilies(
          (snapshot?.machines ?? onlineDevinMachines(db, teamId)).flatMap(
            (machineRow) => machineRow.capabilities?.devin?.models ?? [],
          ),
        );
  return raw.find((model) => model.id !== '')?.id ?? null;
}

export function defaultSessionChoice(
  db: Pick<Db, 'select'>,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): (SessionDefault & { provider: string; modelId: string }) | null {
  const coordinator = ruleRow(db, teamId, 'coordinator', snapshot);
  if (coordinator !== null) {
    return { reason: 'coordinator', provider: coordinator.provider, modelId: coordinator.modelId };
  }
  if (claudeCodeUsable(db, teamId, snapshot?.machines)) {
    return {
      reason: 'claude-code',
      provider: DEFAULT_SESSION_PROVIDER,
      modelId: DEFAULT_SESSION_MODEL,
    };
  }
  const choice = providerSessionChoice(db, teamId, snapshot);
  if (choice !== null) return { reason: 'provider', ...choice };
  const antigravityModel = antigravityDefaultModelId(db, teamId, snapshot);
  if (antigravityModel !== null) {
    return { reason: 'antigravity', provider: 'antigravity', modelId: antigravityModel };
  }
  const devinModel = devinDefaultModelId(db, teamId, snapshot);
  return devinModel === null ? null : { reason: 'devin', provider: 'devin', modelId: devinModel };
}

function isAnthropicApi(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === ANTHROPIC_API_HOST;
  } catch {
    return false;
  }
}

export function anthropicCoordinatorChoice(
  db: Pick<Db, 'select'>,
  teamId: string,
  eligible: (provider: string, modelId: string) => boolean = () => true,
  snapshot?: TeamRoutingSnapshot,
): { provider: string; modelId: string } | null {
  const sources =
    snapshot?.providers !== undefined
      ? snapshot.providers.filter(
          (row) => row.api === 'anthropic-messages' && row.apiKeyCipher !== null,
        )
      : db
          .select({
            providerId: provider.providerId,
            models: provider.models,
            baseUrl: provider.baseUrl,
          })
          .from(provider)
          .where(
            and(
              eq(provider.teamId, teamId),
              eq(provider.api, 'anthropic-messages'),
              isNotNull(provider.apiKeyCipher),
            ),
          )
          .orderBy(asc(provider.createdAt), asc(provider.id))
          .all();
  for (const source of sources) {
    if (!isAnthropicApi(source.baseUrl)) continue;
    const ids = source.models
      .map((m) => m.id)
      .filter(
        (id) => !isDeprecatedPresetModel(source.providerId, id) && eligible(source.providerId, id),
      );
    const modelId =
      COORDINATOR_MODEL_PREFERENCE.map((re) => ids.find((id) => re.test(id))).find(
        (id) => id !== undefined,
      ) ?? ids[0];
    if (modelId !== undefined) return { provider: source.providerId, modelId };
  }
  return null;
}

export function defaultCoordinatorChoice(
  db: Pick<Db, 'select'>,
  teamId: string,
  eligible: (provider: string, modelId: string) => boolean = () => true,
  snapshot?: TeamRoutingSnapshot,
): (CoordinatorDefault & { provider: string; modelId: string }) | null {
  const anthropic = anthropicCoordinatorChoice(db, teamId, eligible, snapshot);
  if (anthropic !== null) return { reason: 'anthropic-key', ...anthropic };
  const rows =
    snapshot?.providers !== undefined
      ? snapshot.providers.map((row) => ({
          providerId: row.providerId,
          models: row.models,
          keyed: row.apiKeyCipher !== null ? 1 : 0,
        }))
      : db
          .select({
            providerId: provider.providerId,
            models: provider.models,
            keyed: sql<number>`${provider.apiKeyCipher} is not null`,
          })
          .from(provider)
          .where(eq(provider.teamId, teamId))
          .orderBy(asc(provider.createdAt), asc(provider.id))
          .all();
  for (const row of rows) {
    if (harnessRuntimeForTeamProvider(db, teamId, row.providerId, snapshot?.providers) !== 'pi') {
      continue;
    }
    const hasServerAccount = activeServerPiProviderFor(db, row.providerId) !== null;
    if (row.keyed !== 1 && !keylessEndpoint(row.providerId) && !hasServerAccount) continue;
    const candidateModels =
      row.models.length > 0
        ? row.models
        : [...builtinModelIds(row.providerId)].map((id) => ({ id, name: id }));
    const model = candidateModels.find(
      (m) =>
        m.id !== '' &&
        !isDeprecatedPresetModel(row.providerId, m.id) &&
        eligible(row.providerId, m.id),
    );
    if (model !== undefined) {
      return { reason: 'provider', provider: row.providerId, modelId: model.id };
    }
  }
  for (const srv of activeServerPiProviders(db)) {
    const model = srv.models.find(
      (m) =>
        m.id !== '' &&
        !isDeprecatedPresetModel(srv.providerId, m.id) &&
        eligible(srv.providerId, m.id),
    );
    if (model !== undefined) {
      return { reason: 'provider', provider: srv.providerId, modelId: model.id };
    }
  }
  if (claudeCodeUsable(db, teamId, snapshot?.machines)) {
    return {
      reason: 'claude-code',
      provider: 'claude-code',
      modelId: CLAUDE_CODE_COORDINATOR_MODEL,
    };
  }
  const antigravityModel = antigravityDefaultModelId(db, teamId, snapshot);
  if (antigravityModel !== null) {
    return { reason: 'antigravity', provider: 'antigravity', modelId: antigravityModel };
  }
  const devinModel = devinDefaultModelId(db, teamId, snapshot);
  return devinModel === null ? null : { reason: 'devin', provider: 'devin', modelId: devinModel };
}

export function subscriptionModelUsable(
  db: Pick<Db, 'select'>,
  teamId: string,
  provider: string,
): boolean {
  const runtime = harnessRuntimeForTeamProvider(db, teamId, provider);
  return runtime !== 'pi' && runtime !== 'acp';
}

export function defaultCoordinatorRule(
  db: Pick<Db, 'select'>,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): RoutingRuleRow | null {
  const choice = defaultCoordinatorChoice(db, teamId, () => true, snapshot);
  return choice === null ? null : syntheticRule(teamId, 'coordinator', choice);
}

function defaultSessionRule(db: Pick<Db, 'select'>, teamId: string): RoutingRuleRow | null {
  const choice = defaultSessionChoice(db, teamId);
  if (choice === null) return null;
  const thinkingLevel =
    choice.reason === 'coordinator'
      ? (storedRuleRow(db, teamId, 'coordinator')?.thinkingLevel ?? null)
      : null;
  return { ...syntheticRule(teamId, 'session', choice), thinkingLevel };
}

function taskModelChoice(todoRow: RoutedTodo): ProjectModelChoice | null {
  const model = todoRow.routeOverride?.model;
  if (model === undefined) return null;
  return { provider: model.provider, modelId: model.modelId, thinkingLevel: model.thinkingLevel };
}

function syntheticRule(
  teamId: string,
  use: 'session' | 'coordinator',
  choice: { provider: string; modelId: string },
): RoutingRuleRow {
  return {
    id: use === 'session' ? DEFAULT_SESSION_RULE_ID : DEFAULT_COORDINATOR_RULE_ID,
    teamId,
    use,
    provider: choice.provider,
    modelId: choice.modelId,
    thinkingLevel: null,
    machineId: null,
    requiredCapabilities: null,
    seededFromAgentId: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

function storedRouteForStep(
  db: Pick<Db, 'select'>,
  todoRow: RoutedTodo,
  kind: StepKind,
): RoutingRuleRow | null {
  if (kind === 'review') return ruleRow(db, todoRow.teamId, 'review');
  if (!isSessionStepKind(kind) && kind !== 'merge') return null;
  return ruleRow(db, todoRow.teamId, 'session');
}

export function routeForStep(
  db: Pick<Db, 'select'>,
  todoRow: RoutedTodo,
  kind: StepKind,
): RoutingRuleRow | null {
  const stored = storedRouteForStep(db, todoRow, kind);
  if (kind === 'review' || (!isSessionStepKind(kind) && kind !== 'merge')) return stored;
  const base = stored ?? defaultSessionRule(db, todoRow.teamId);
  const choice = taskModelChoice(todoRow);
  if (choice === null) return base;
  return { ...(base ?? syntheticRule(todoRow.teamId, 'session', choice)), ...choice };
}

export function projectModelChoice(
  db: Pick<Db, 'select'>,
  teamId: string,
  projectId: string | null,
  use: ProjectModelUse,
): ProjectModelChoice | null {
  if (projectId === null) return null;
  const row = db
    .select({ modelOverrides: project.modelOverrides })
    .from(project)
    .where(and(eq(project.id, projectId), eq(project.teamId, teamId)))
    .get();
  return row?.modelOverrides?.[use] ?? null;
}

function policyUse(kind: StepKind): 'session' | 'review' | null {
  if (isSessionStepKind(kind) || kind === 'merge') return 'session';
  return kind === 'review' ? 'review' : null;
}

export function workPolicyFor(
  db: Pick<Db, 'select'>,
  teamId: string,
  use: PolicyUse,
): WorkPolicyValues {
  return storedWorkPolicy(db, teamId, use) ?? defaultWorkPolicy(use);
}

export function policyForStep(
  db: Pick<Db, 'select'>,
  todoRow: Pick<RoutedTodo, 'teamId'>,
  kind: StepKind,
): WorkPolicyValues | null {
  const use = policyUse(kind);
  return use === null ? null : workPolicyFor(db, todoRow.teamId, use);
}

export function withOverride(
  rule: RequiredCapabilities | null,
  override: RequiredCapabilities | undefined,
): RequiredCapabilities | null {
  if (override === undefined) return rule;
  const union = (a: string[] | undefined, b: string[] | undefined) => {
    const all = [...new Set([...(a ?? []), ...(b ?? [])])];
    return all.length > 0 ? all : undefined;
  };
  const mcpServers = union(rule?.mcpServers, override.mcpServers);
  const models = union(rule?.models, override.models);
  const os = override.os ?? rule?.os;
  const merged: RequiredCapabilities = {
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(os !== undefined ? { os } : {}),
  };
  return Object.keys(merged).length > 0 ? merged : rule;
}

// The `step` table was dropped with the worker-step surface, so no started
// step can lock a todo's platform anymore.
export function assertPlatformUnlocked(_db: Pick<Db, 'select'>, _todoId: string): void {}

export function routeProfile(
  route: RoutingRuleRow,
  policy: WorkPolicyValues | null = null,
  override: RouteOverride | null = null,
): RouteProfile {
  const session = route.use === 'session';
  return {
    id: route.id,
    teamId: route.teamId,
    displayName: USE_DISPLAY_NAMES[route.use],
    description: null,
    provider: route.provider,
    modelId: devinWireModel(route.provider, route.modelId, route.thinkingLevel),
    thinkingLevel: route.thinkingLevel,
    machineId: (session ? override?.machineId : undefined) ?? route.machineId,
    tools: policy?.tools ?? [],
    secrets: policy?.secrets ?? [],
    defaultSkill: policy?.defaultSkill ?? null,
    skillsAllowlist: policy === null ? [] : policy.skillsAllowlist,
    requiredCapabilities: session
      ? withOverride(route.requiredCapabilities, override?.requiredCapabilities)
      : route.requiredCapabilities,
    updatedAt: route.updatedAt,
  };
}

export function profileForStep(
  db: Pick<Db, 'select'>,
  todoRow: RoutedTodo,
  kind: StepKind,
): RouteProfile | null {
  const route = routeForStep(db, todoRow, kind);
  if (route === null) return null;
  const profile = routeProfile(
    route,
    policyForStep(db, todoRow, kind),
    todoRow.routeOverride ?? null,
  );
  if (profile.machineId === null) return profile;
  const named = db
    .select({ capabilities: machine.capabilities })
    .from(machine)
    .where(and(eq(machine.id, profile.machineId), isNull(machine.retiredAt)))
    .get();
  if (named === undefined) return { ...profile, machineId: null };
  const os = profile.requiredCapabilities?.os;
  return os === undefined || runnerOsOf(named.capabilities) === os
    ? profile
    : { ...profile, machineId: null };
}

export function isAutoRoutedSessionRule(rule: {
  use?: RouteUse;
  provider: string | null;
  modelId: string | null;
}): boolean {
  if (rule.use !== undefined && rule.use !== 'session') return false;
  return (
    (rule.provider === DEFAULT_SESSION_PROVIDER && rule.modelId === DEFAULT_SESSION_MODEL) ||
    (rule.provider === CODEX_MODEL.provider && rule.modelId === CODEX_MODEL.modelId)
  );
}

export function providerRefusal(
  db: Pick<Db, 'select'>,
  teamId: string,
  providerId: string,
  snapshot?: TeamRoutingSnapshot,
): 'rule-provider-missing' | 'rule-provider-has-no-key' | null {
  if (harnessRuntimeForTeamProvider(db, teamId, providerId, snapshot?.providers) !== 'pi') {
    return null;
  }
  const hasServerAccount = activeServerPiProviderFor(db, providerId) !== null;
  const row =
    snapshot?.providers !== undefined
      ? (() => {
          const found = snapshot.providers.find((entry) => entry.providerId === providerId);
          return found === undefined ? undefined : { keyed: found.apiKeyCipher !== null ? 1 : 0 };
        })()
      : db
          .select({ keyed: sql<number>`${provider.apiKeyCipher} is not null` })
          .from(provider)
          .where(and(eq(provider.teamId, teamId), eq(provider.providerId, providerId)))
          .get();
  if (row === undefined) return hasServerAccount ? null : 'rule-provider-missing';
  return row.keyed === 1 || keylessEndpoint(providerId) || hasServerAccount
    ? null
    : 'rule-provider-has-no-key';
}

function withCoordinatorChoice<T extends RoutingRuleRow>(
  db: Pick<Db, 'select'>,
  rule: T,
  choice: ProjectModelChoice | null,
  snapshot?: TeamRoutingSnapshot,
): T {
  if (choice === null) return rule;
  if (
    choice.provider !== rule.provider &&
    providerRefusal(db, rule.teamId, choice.provider, snapshot) !== null
  ) {
    return rule;
  }
  return { ...rule, ...choice };
}

export function threadModelChoice(
  db: Pick<Db, 'select'>,
  teamId: string,
  threadId: string | null,
  snapshot?: TeamRoutingSnapshot,
): ProjectModelChoice | null {
  if (threadId === null) return null;
  const choice =
    db
      .select({ modelChoice: chiefThread.modelChoice })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, threadId), eq(chiefThread.teamId, teamId)))
      .get()?.modelChoice ?? null;
  if (
    choice === null ||
    harnessRuntimeForTeamProvider(db, teamId, choice.provider, snapshot?.providers) !== 'pi'
  ) {
    return choice;
  }
  return servingProviders(db, teamId, choice.modelId, false, true, snapshot).some(
    (served) => served.providerId === choice.provider && served.runnable,
  )
    ? choice
    : null;
}

export function withProjectCoordinatorModel<T extends RoutingRuleRow>(
  db: Pick<Db, 'select'>,
  rule: T,
  projectId: string | null,
  threadId: string | null = null,
  snapshot?: TeamRoutingSnapshot,
): T {
  const projectRule = withCoordinatorChoice(
    db,
    rule,
    projectModelChoice(db, rule.teamId, projectId, 'coordinator'),
    snapshot,
  );
  return withCoordinatorChoice(
    db,
    projectRule,
    threadModelChoice(db, rule.teamId, threadId, snapshot),
    snapshot,
  );
}

export function coordinatorRuleRow(
  db: Pick<Db, 'select'>,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): RoutingRuleRow | null {
  return (
    ruleRow(db, teamId, 'coordinator', snapshot) ?? defaultCoordinatorRule(db, teamId, snapshot)
  );
}

export function coordinatorRuleFor(
  db: Pick<Db, 'select'>,
  teamId: string,
  projectId: string | null,
  threadId: string | null = null,
  snapshot?: TeamRoutingSnapshot,
): RoutingRuleRow | null {
  const route = coordinatorRuleRow(db, teamId, snapshot);
  return route === null
    ? null
    : withProjectCoordinatorModel(db, route, projectId, threadId, snapshot);
}

export function coordinatorProfile(
  db: Pick<Db, 'select'>,
  teamId: string,
  projectId: string | null = null,
  threadId: string | null = null,
  snapshot?: TeamRoutingSnapshot,
): RouteProfile | null {
  const route = coordinatorRuleRow(db, teamId, snapshot);
  if (route === null) return null;
  const resolved = withProjectCoordinatorModel(db, route, projectId, threadId, snapshot);
  const profile = routeProfile(resolved);
  const override = projectModelChoice(db, teamId, projectId, 'coordinator');
  if (
    override !== null &&
    threadModelChoice(db, teamId, threadId, snapshot) === null &&
    resolved === route &&
    override.provider !== route.provider
  ) {
    const refusal = providerRefusal(db, teamId, override.provider, snapshot);
    if (refusal !== null) {
      return {
        ...profile,
        switchedFrom: {
          provider: override.provider,
          modelId: override.modelId,
          reason:
            refusal === 'rule-provider-has-no-key'
              ? t('http.routing.switch_reason_missing_key')
              : t('http.routing.switch_reason_provider_unavailable'),
        },
      };
    }
  }
  return profile;
}

export function coordinatorMemoryOwner(db: Pick<Db, 'select'>, teamId: string): string | undefined {
  const stored = storedRuleRow(db, teamId, 'coordinator');
  if (stored !== null) return stored.id;
  if (defaultCoordinatorRule(db, teamId) === null) return undefined;
  return db.select({ id: chief.id }).from(chief).where(eq(chief.teamId, teamId)).get()?.id;
}

export const VERIFY_MEMORY_OWNER_SUFFIX = ':verify';

export function memoryOwnerOf(db: Pick<Db, 'select'>, teamId: string, kind: StepKind): string {
  const route = storedRouteForStep(db, { teamId }, kind) ?? storedRuleRow(db, teamId, 'session');
  const owner = route?.id ?? teamId;
  return kind === 'verify' ? `${owner}${VERIFY_MEMORY_OWNER_SUFFIX}` : owner;
}

function toRoutingRuleRecord(row: RoutingRuleRow): RoutingRuleRecord {
  const variant = row.provider === 'devin' ? devinSweVariant(row.modelId) : null;
  return {
    id: row.id,
    teamId: row.teamId,
    use: row.use,
    provider: row.provider,
    modelId: variant?.baseId ?? row.modelId,
    thinkingLevel: row.thinkingLevel ?? variant?.level ?? null,
    machineId: row.machineId,
    requiredCapabilities: row.requiredCapabilities,
    seededFromAgentId: row.seededFromAgentId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toWorkPolicyRecord(row: WorkPolicyRow): WorkPolicyRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    use: row.use,
    tools: row.tools,
    skillsAllowlist: row.skillsAllowlist,
    defaultSkill: row.defaultSkill,
    secrets: row.secrets,
    seededFromAgentId: row.seededFromAgentId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function requireRoutingRule(db: Db, id: string): RoutingRuleRecord {
  const row = db.select().from(routingRule).where(eq(routingRule.id, id)).get();
  if (row === undefined) throw notFound(`routing_rule ${id}`);
  return toRoutingRuleRecord(row);
}

function requireWorkPolicy(db: Db, id: string): WorkPolicyRecord {
  const row = db.select().from(workPolicy).where(eq(workPolicy.id, id)).get();
  if (row === undefined) throw notFound(`work_policy ${id}`);
  return toWorkPolicyRecord(row);
}

export function listRoutingSettings(
  db: Db,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): TeamRoutingSettings {
  const rawRules =
    snapshot?.routingRules ??
    db.select().from(routingRule).where(eq(routingRule.teamId, teamId)).all();
  const resolvedSnapshot: TeamRoutingSnapshot = { ...snapshot, routingRules: rawRules };
  const rules = rawRules
    .filter((row) => ROUTE_USES.includes(row.use))
    .map(toRoutingRuleRecord)
    .sort((a, b) => a.use.localeCompare(b.use));
  const policies = db
    .select()
    .from(workPolicy)
    .where(eq(workPolicy.teamId, teamId))
    .all()
    .map(toWorkPolicyRecord)
    .sort((a, b) => a.use.localeCompare(b.use));
  const none = { reason: 'none' as const, provider: null, modelId: null };
  return {
    rules,
    policies,
    ...(rules.some((rule) => rule.use === 'session')
      ? {}
      : { sessionDefault: defaultSessionChoice(db, teamId, resolvedSnapshot) ?? none }),
    ...(rules.some((rule) => rule.use === 'coordinator')
      ? {}
      : {
          coordinatorDefault:
            defaultCoordinatorChoice(db, teamId, () => true, resolvedSnapshot) ?? none,
        }),
  };
}

function requireTeamMachine(db: Db, teamId: string, machineId: string): void {
  const row = db
    .select({ id: machine.id })
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (row === undefined) throw notFound(`machine ${machineId}`);
}

export function upsertRoutingRule(
  db: Db,
  teamId: string,
  use: RouteUse,
  body: PatchRoutingRuleBody,
): RoutingRuleRecord {
  return db.transaction(() => {
    const saved = writeRoutingRule(db, teamId, use, body);
    if (use === 'coordinator') taskRuleFollowsCoordinator(db, saved);
    return saved;
  });
}

function taskRuleFollowsCoordinator(db: Db, coordinator: RoutingRuleRecord): void {
  db.update(routingRule)
    .set({
      provider: coordinator.provider,
      modelId: coordinator.modelId,
      thinkingLevel: coordinator.thinkingLevel,
      updatedAt: nowMs(),
    })
    .where(
      and(
        eq(routingRule.teamId, coordinator.teamId),
        eq(routingRule.use, 'session'),
        or(
          ne(routingRule.provider, coordinator.provider),
          ne(routingRule.modelId, coordinator.modelId),
          sql`${routingRule.thinkingLevel} is not ${coordinator.thinkingLevel}`,
        ),
      ),
    )
    .run();
}

function latestCoordinatorStepAt(_db: Pick<Db, 'select'>, _teamId: string): number {
  // The `step` table was dropped with the worker-step surface, so there is no
  // coordinator step timestamp to fence routing-rule updates against.
  return -1;
}

function writeRoutingRule(
  db: Db,
  teamId: string,
  use: RouteUse,
  body: PatchRoutingRuleBody,
): RoutingRuleRecord {
  const existing = db
    .select()
    .from(routingRule)
    .where(and(eq(routingRule.teamId, teamId), eq(routingRule.use, use)))
    .get();
  if (body.expectedUpdatedAt !== undefined && existing?.updatedAt !== body.expectedUpdatedAt) {
    throw new HttpError(409, 'routing rule changed since it was read');
  }
  if (body.machineId != null) requireTeamMachine(db, teamId, body.machineId);
  const rawNow = nowMs();
  const now =
    use === 'coordinator' && body.machineId !== undefined && body.machineId !== existing?.machineId
      ? Math.max(rawNow, latestCoordinatorStepAt(db, teamId) + 1)
      : rawNow;
  if (existing === undefined) {
    const fallback =
      use === 'session' && body.provider === undefined && body.modelId === undefined
        ? defaultSessionChoice(db, teamId)
        : null;
    const created = {
      provider: body.provider ?? fallback?.provider,
      modelId: body.modelId ?? fallback?.modelId,
    };
    if (created.provider === undefined || created.modelId === undefined) {
      throw new HttpError(400, 'provider and modelId are required to create a routing rule');
    }
    const id = newRecordId();
    db.insert(routingRule)
      .values({
        id,
        teamId,
        use,
        provider: created.provider,
        modelId:
          devinWireModelAtEffort(created.provider, created.modelId, body.thinkingLevel) ??
          created.modelId,
        thinkingLevel: body.thinkingLevel ?? null,
        machineId: body.machineId ?? null,
        requiredCapabilities: body.requiredCapabilities ?? null,
        seededFromAgentId: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return requireRoutingRule(db, id);
  }
  const sets: Partial<RoutingRuleRow> = { updatedAt: now };
  if (body.provider !== undefined) sets.provider = body.provider;
  if (
    body.modelId !== undefined ||
    (existing.provider === 'devin' && body.thinkingLevel !== undefined)
  ) {
    const prior = toRoutingRuleRecord(existing);
    const provider = body.provider ?? existing.provider;
    const modelId =
      body.modelId ?? (body.provider === undefined ? prior.modelId : existing.modelId);
    const effort =
      body.thinkingLevel === undefined && modelId === prior.modelId
        ? prior.thinkingLevel
        : body.thinkingLevel;
    const unchangedView =
      provider === existing.provider &&
      modelId === prior.modelId &&
      (body.thinkingLevel === undefined || prior.thinkingLevel === body.thinkingLevel);
    sets.modelId = unchangedView
      ? existing.modelId
      : (devinWireModelAtEffort(provider, modelId, effort) ?? modelId);
  }
  if (body.thinkingLevel !== undefined) sets.thinkingLevel = body.thinkingLevel;
  if (body.machineId !== undefined) sets.machineId = body.machineId;
  if (body.requiredCapabilities !== undefined) {
    sets.requiredCapabilities = body.requiredCapabilities;
  }
  db.update(routingRule).set(sets).where(eq(routingRule.id, existing.id)).run();
  return requireRoutingRule(db, existing.id);
}

export function clearTeamRuleMachinePins(db: Db, teamId: string): void {
  const rawNow = nowMs();
  const coord = db
    .select({ id: routingRule.id, machineId: routingRule.machineId })
    .from(routingRule)
    .where(and(eq(routingRule.teamId, teamId), eq(routingRule.use, 'coordinator')))
    .get();
  if (coord !== undefined && coord.machineId !== null) {
    const nextUpdatedAt = Math.max(rawNow, latestCoordinatorStepAt(db, teamId) + 1);
    db.update(routingRule)
      .set({ machineId: null, updatedAt: nextUpdatedAt })
      .where(eq(routingRule.id, coord.id))
      .run();
  }
  db.update(routingRule)
    .set({ machineId: null, updatedAt: rawNow })
    .where(
      and(
        eq(routingRule.teamId, teamId),
        ne(routingRule.use, 'coordinator'),
        isNotNull(routingRule.machineId),
      ),
    )
    .run();
}

export function upsertWorkPolicy(
  db: Db,
  teamId: string,
  use: PolicyUse,
  body: PatchWorkPolicyBody,
): WorkPolicyRecord {
  const existing = storedWorkPolicy(db, teamId, use);
  const now = nowMs();
  if (existing === null) {
    const id = newRecordId();
    const defaults = defaultWorkPolicy(use);
    db.insert(workPolicy)
      .values({
        id,
        teamId,
        use,
        tools: filterAgentTools(body.tools ?? defaults.tools),
        mcpServers: [],
        skillsAllowlist:
          body.skillsAllowlist === undefined ? defaults.skillsAllowlist : body.skillsAllowlist,
        defaultSkill: body.defaultSkill === undefined ? defaults.defaultSkill : body.defaultSkill,
        secrets: body.secrets ?? defaults.secrets,
        seededFromAgentId: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return requireWorkPolicy(db, id);
  }
  const sets: Partial<WorkPolicyRow> = { updatedAt: now };
  if (body.tools !== undefined) sets.tools = filterAgentTools(body.tools);
  if (body.skillsAllowlist !== undefined) sets.skillsAllowlist = body.skillsAllowlist;
  if (body.defaultSkill !== undefined) sets.defaultSkill = body.defaultSkill;
  if (body.secrets !== undefined) sets.secrets = body.secrets;
  db.update(workPolicy).set(sets).where(eq(workPolicy.id, existing.id)).run();
  return requireWorkPolicy(db, existing.id);
}
