import { type ProviderConfig, redactSecrets, type SecretBox } from '@cairn/shared';
import { isLoopbackHost } from '@cairn/shared/loopback';
import type { Db } from '../db/client.js';
import { coordinatorRoute } from '../services/coordinator-route.js';
import { harnessRuntimeForTeamProvider } from '../services/dispatch-eligibility.js';
import { builtinModelIds } from '../services/provider-catalog.js';
import { openProviderKey } from '../services/providers.js';
import {
  coordinatorRuleFor,
  defaultCoordinatorChoice,
  keylessEndpoint,
  subscriptionModelUsable,
} from '../services/routing-rules.js';
import {
  type ActiveServerPiProvider,
  activeServerPiProviderFor,
} from '../services/server-host-accounts.js';

export interface CoordinatorModelRoute {
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
  config: ProviderConfig;
}

export interface CoordinatorProviders {
  router: CoordinatorModelRoute;
  summary: CoordinatorModelRoute;
}

export type BackgroundRoute =
  | { kind: 'http'; route: CoordinatorModelRoute }
  | { kind: 'turn'; provider: string; modelId: string };

interface CredentialDeps {
  db: Db;
  box: SecretBox;
}

function routeFromServerAccount(
  srv: ActiveServerPiProvider,
  provider: string,
  modelId: string,
  thinkingLevel: string | null,
): CoordinatorModelRoute {
  return {
    provider,
    modelId,
    thinkingLevel,
    config: {
      kind: 'http',
      providerId: srv.providerId,
      label: srv.providerLabel,
      baseUrl: srv.baseUrl,
      api: srv.api,
      authHeader: srv.authHeader,
      compat: {},
      models: [...srv.models],
    },
  };
}

export function routeOf(
  deps: CredentialDeps,
  teamId: string,
  provider: string,
  modelId: string,
  thinkingLevel: string | null,
): CoordinatorModelRoute | null {
  const opened = openProviderKey(deps, teamId, provider);
  if (opened !== null && (opened.apiKey || keylessEndpoint(provider))) {
    return routeFromOpened(opened, provider, modelId, thinkingLevel);
  }
  const srv = activeServerPiProviderFor(deps.db, provider);
  if (srv !== null) {
    return routeFromServerAccount(srv, provider, modelId, thinkingLevel);
  }
  if (opened === null) return null;
  return routeFromOpened(opened, provider, modelId, thinkingLevel);
}

function routeFromOpened(
  opened: NonNullable<ReturnType<typeof openProviderKey>>,
  provider: string,
  modelId: string,
  thinkingLevel: string | null,
): CoordinatorModelRoute {
  return {
    provider,
    modelId,
    thinkingLevel,
    config: {
      kind: 'http',
      providerId: opened.row.providerId,
      label: opened.row.label,
      baseUrl: opened.row.baseUrl,
      api: opened.row.api,
      authHeader: opened.row.authHeader,
      compat: opened.row.compat,
      models: opened.row.models,
    },
  };
}

function httpRoute(
  deps: CredentialDeps,
  teamId: string,
  provider: string,
  modelId: string,
  thinkingLevel: string | null,
  automatic = false,
): CoordinatorModelRoute | null {
  if (harnessRuntimeForTeamProvider(deps.db, teamId, provider) !== 'pi' || modelId === '')
    return null;
  let opened: ReturnType<typeof openProviderKey>;
  try {
    opened = openProviderKey(deps, teamId, provider);
  } catch {
    opened = null;
  }
  if (opened === null || (!opened.apiKey && !keylessEndpoint(provider))) {
    const srv = activeServerPiProviderFor(deps.db, provider);
    if (
      srv !== null &&
      (srv.models.some((model) => model.id === modelId) || builtinModelIds(provider).has(modelId))
    ) {
      return routeFromServerAccount(srv, provider, modelId, thinkingLevel);
    }
    if (opened === null) return null;
  }
  if (!opened.row.models.some((model) => model.id === modelId)) return null;
  if (!opened.apiKey) {
    if (!keylessEndpoint(provider)) return null;
    if (automatic) {
      try {
        if (!isLoopbackHost(new URL(opened.row.baseUrl).hostname)) return null;
      } catch {
        return null;
      }
    }
  }
  return routeFromOpened(opened, provider, modelId, thinkingLevel);
}

export function backgroundModelRoute(
  deps: CredentialDeps,
  teamId: string,
  projectId: string | null,
): BackgroundRoute | null {
  const chat = coordinatorRuleFor(deps.db, teamId, projectId);
  if (chat !== null && chat.modelId !== '') {
    if (harnessRuntimeForTeamProvider(deps.db, teamId, chat.provider) === 'pi') {
      const route = httpRoute(
        deps,
        teamId,
        chat.provider,
        chat.modelId,
        chat.thinkingLevel ?? null,
      );
      if (route !== null) return { kind: 'http', route };
    } else if (subscriptionModelUsable(deps.db, teamId, chat.provider)) {
      return { kind: 'turn', provider: chat.provider, modelId: chat.modelId };
    }
  }
  const fallback = defaultCoordinatorChoice(
    deps.db,
    teamId,
    (provider, modelId) => httpRoute(deps, teamId, provider, modelId, null, true) !== null,
  );
  if (fallback === null) return null;
  if (fallback.reason === 'anthropic-key' || fallback.reason === 'provider') {
    const route = httpRoute(deps, teamId, fallback.provider, fallback.modelId, null, true);
    return route === null ? null : { kind: 'http', route };
  }
  return { kind: 'turn', provider: fallback.provider, modelId: fallback.modelId };
}

export function suggestedRepliesRoute(
  deps: CredentialDeps,
  teamId: string,
  projectId: string | null,
  preferred: Pick<CoordinatorModelRoute, 'provider' | 'modelId'> | undefined,
): CoordinatorModelRoute | null {
  if (preferred !== undefined) {
    const route = httpRoute(deps, teamId, preferred.provider, preferred.modelId, null);
    if (route !== null) return route;
  }
  const background = backgroundModelRoute(deps, teamId, projectId);
  return background?.kind === 'http' ? background.route : null;
}

export function coordinatorProviders(
  deps: CredentialDeps,
  teamId: string,
  projectId: string | null = null,
  stepModel: { provider: string; modelId: string; thinkingLevel?: string | null } | null = null,
  threadId: string | null = null,
): CoordinatorProviders | null {
  const rule = coordinatorRoute(deps.db, teamId, projectId, threadId);
  const router =
    stepModel !== null
      ? routeOf(
          deps,
          teamId,
          stepModel.provider,
          stepModel.modelId,
          stepModel.thinkingLevel ?? null,
        )
      : rule === null
        ? null
        : routeOf(deps, teamId, rule.provider, rule.modelId, rule.thinkingLevel ?? null);
  if (router === null) return null;
  return { router, summary: { ...router, thinkingLevel: null } };
}

export function coordinatorApiKey(
  deps: CredentialDeps,
  teamId: string,
  providerId: string,
): string | null {
  return openProviderKey(deps, teamId, providerId)?.apiKey ?? null;
}

export function scrubProviderError(
  deps: CredentialDeps,
  teamId: string,
  providerIds: readonly string[],
  message: string,
): string {
  let text = message;
  for (const providerId of providerIds) {
    const key = coordinatorApiKey(deps, teamId, providerId);
    if (key !== null && key !== '') text = text.split(key).join('[redacted]');
  }
  return String(redactSecrets(text).value);
}
