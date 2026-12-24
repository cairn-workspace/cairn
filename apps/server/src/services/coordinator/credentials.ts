import { type ProviderConfig, redactSecrets, type SecretBox } from '@cairn/shared';
import type { Db } from '../../db/client.js';
import {
  type ActiveServerPiProvider,
  activeServerPiProviderFor,
} from '../machines/server-host-accounts.js';
import { openProviderKey } from '../providers/providers.js';
import { keylessEndpoint } from '../providers/routing-rules.js';
import { coordinatorRoute } from './coordinator-route.js';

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
