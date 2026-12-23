import {
  devinWireModel,
  type PolicyUse,
  type ProjectModelChoice,
  type ProjectModelUse,
  type RemoteToolDef,
  type RouteUse,
} from '@cairn/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, chiefThread, project, provider } from '../../db/schema.js';
import { t } from '../../lib/ui.js';
import { coordinatorToolDefs } from '../coordinator/coordinator-tool-defs.js';
import {
  activeServerPiProviderFor,
  serverVendorForPiProvider,
} from '../machines/server-host-accounts.js';
import { harnessRuntimeForTeamProvider } from '../tasks/dispatch-eligibility.js';
import {
  defaultCoordinatorChoice,
  defaultCoordinatorRule,
  keylessEndpoint,
  type RoutingRuleRow,
  resolveRuleProvider,
  ruleRow,
  servingProviders,
  storedRuleRow,
  subscriptionModelUsable,
  type TeamRoutingSnapshot,
} from './routing-defaults.js';
import { defaultWorkPolicy, storedWorkPolicy, type WorkPolicyValues } from './routing-migration.js';
import {
  clearTeamRuleMachinePins,
  listRoutingSettings,
  upsertRoutingRule,
  upsertWorkPolicy,
} from './routing-settings-store.js';
import type { RouteProfile } from './routing-types.js';

export type { RouteProfile } from './routing-types.js';
export {
  clearTeamRuleMachinePins,
  defaultCoordinatorChoice,
  defaultCoordinatorRule,
  keylessEndpoint,
  listRoutingSettings,
  resolveRuleProvider,
  subscriptionModelUsable,
  type TeamRoutingSnapshot,
  upsertRoutingRule,
  upsertWorkPolicy,
};

const USE_DISPLAY_NAMES: Record<RouteUse, string> = {
  coordinator: 'Coordinator',
};

export function chiefRemoteTools(): readonly RemoteToolDef[] {
  return coordinatorToolDefs();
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

export function workPolicyFor(
  db: Pick<Db, 'select'>,
  teamId: string,
  use: PolicyUse,
): WorkPolicyValues {
  return storedWorkPolicy(db, teamId, use) ?? defaultWorkPolicy(use);
}

// The `step` table was dropped with the worker-step surface, so no started
// step can lock a todo's platform anymore.
export function assertPlatformUnlocked(_db: Pick<Db, 'select'>, _todoId: string): void {}

export function routeProfile(route: RoutingRuleRow): RouteProfile {
  return {
    id: route.id,
    teamId: route.teamId,
    displayName: USE_DISPLAY_NAMES[route.use],
    description: null,
    provider: route.provider,
    modelId: devinWireModel(route.provider, route.modelId, route.thinkingLevel),
    thinkingLevel: route.thinkingLevel,
    machineId: route.machineId,
    tools: [],
    secrets: [],
    defaultSkill: null,
    skillsAllowlist: [],
    requiredCapabilities: route.requiredCapabilities,
    updatedAt: route.updatedAt,
  };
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

function signInKeepsChoice(providerId: string): boolean {
  return serverVendorForPiProvider(providerId) !== null;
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
    !signInKeepsChoice(choice.provider) &&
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
    signInKeepsChoice(choice.provider) ||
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
