import {
  acpProviderId,
  type CoordinatorDefault,
  DEFAULT_DEVIN_MODELS,
  devinCatalogFamilies,
  isDeprecatedPresetModel,
  isInternalAntigravityModelId,
  type RouteUse,
} from '@cairn/shared';
import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, provider, routingRule } from '../../db/schema.js';
import {
  activeServerPiProviderFor,
  activeServerPiProviders,
} from '../../machines/server-host-accounts.js';
import {
  acpAgentAccountReady,
  antigravityUsable,
  claudeCodeUsable,
  devinUsable,
  harnessRuntimeForTeamProvider,
  runnerVendorSignedIn,
} from '../../services/tasks/dispatch-eligibility.js';
import { isKeylessEndpoint } from '../../state/projects/source-tiers.js';
import { builtinModelIds } from './provider-catalog.js';

export type RoutingRuleRow = typeof routingRule.$inferSelect;

export interface TeamRoutingSnapshot {
  readonly machines?: readonly (typeof machine.$inferSelect)[];
  readonly providers?: readonly (typeof provider.$inferSelect)[];
  readonly routingRules?: readonly RoutingRuleRow[];
  readonly defaultMachineId?: string | null;
}

const LEGACY_RUNTIME_PROVIDER = 'pi';
const DEFAULT_COORDINATOR_RULE_ID = 'default-coordinator';
const COORDINATOR_MODEL_PREFERENCE = [/haiku/i, /sonnet/i];
const CLAUDE_CODE_COORDINATOR_MODEL = 'claude-sonnet-5-5';
const ANTHROPIC_API_HOST = 'api.anthropic.com';

export const keylessEndpoint = isKeylessEndpoint;

export function servingProviders(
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

export function storedRuleRow(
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

export function ruleRow(
  db: Pick<Db, 'select'>,
  teamId: string,
  use: RouteUse,
  snapshot?: TeamRoutingSnapshot,
): RoutingRuleRow | null {
  const row = storedRuleRow(db, teamId, use, snapshot);
  return row === null ? null : resolveRuleProvider(db, row, false, snapshot);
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

function coordinatorHostMachines(
  db: Pick<Db, 'select'>,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): readonly (typeof machine.$inferSelect)[] {
  if (snapshot?.machines !== undefined) {
    return snapshot.machines.filter((row) => row.kind === 'local' && row.retiredAt === null);
  }
  return db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.kind, 'local'), isNull(machine.retiredAt)))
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
          (snapshot?.machines ?? coordinatorHostMachines(db, teamId)).flatMap(
            (machineRow) => machineRow.capabilities?.devin?.models ?? [],
          ),
        );
  return raw.find((model) => model.id !== '')?.id ?? null;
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
  const hostMachines = coordinatorHostMachines(db, teamId, snapshot);
  const hostSnapshot: TeamRoutingSnapshot = { ...snapshot, machines: hostMachines };
  if (claudeCodeUsable(db, teamId, hostMachines)) {
    return {
      reason: 'claude-code',
      provider: 'claude-code',
      modelId: CLAUDE_CODE_COORDINATOR_MODEL,
    };
  }
  const antigravityModel = antigravityDefaultModelId(db, teamId, hostSnapshot);
  if (antigravityModel !== null) {
    return { reason: 'antigravity', provider: 'antigravity', modelId: antigravityModel };
  }
  const devinModel = devinDefaultModelId(db, teamId, hostSnapshot);
  if (devinModel !== null) {
    return { reason: 'devin', provider: 'devin', modelId: devinModel };
  }
  const acpMachines = hostMachines.filter((row) => row.online === true);
  for (const row of acpMachines) {
    for (const agent of row.capabilities?.acp?.agents ?? []) {
      if (agent.status !== 'available') continue;
      if (!acpAgentAccountReady(row, agent.id, agent.source)) continue;
      const providerKey = acpProviderId(agent.id);
      const modelId = agent.models?.[0]?.id ?? 'default';
      if (eligible(providerKey, modelId)) {
        return { reason: 'acp', provider: providerKey, modelId };
      }
    }
  }
  return null;
}

export function defaultCoordinatorRule(
  db: Pick<Db, 'select'>,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): RoutingRuleRow | null {
  const choice = defaultCoordinatorChoice(db, teamId, () => true, snapshot);
  return choice === null ? null : syntheticCoordinatorRule(teamId, choice);
}

function syntheticCoordinatorRule(
  teamId: string,
  choice: { provider: string; modelId: string },
): RoutingRuleRow {
  return {
    id: DEFAULT_COORDINATOR_RULE_ID,
    teamId,
    use: 'coordinator',
    provider: choice.provider,
    modelId: choice.modelId,
    thinkingLevel: null,
    serviceTier: null,
    machineId: null,
    requiredCapabilities: null,
    seededFromAgentId: null,
    createdAt: 0,
    updatedAt: 0,
  };
}
