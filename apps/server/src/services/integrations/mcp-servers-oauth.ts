import {
  BRAND,
  cachedConnectorToolsSchema,
  type McpConnectorOAuthMeta,
  type McpConnectorRecord,
  mcpCatalogEntry,
  type StartMcpConnectorOAuthBody,
} from '@cairn/shared';
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationFull,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/client';
import {
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  OAuthError,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/client';
import { and, eq, sql } from 'drizzle-orm';
import { mcpConnector } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { type ProbeResult, probeMcpServer } from './mcp-servers-probe.js';
import {
  assertSlugFree,
  bearerOf,
  catalogTarget,
  connectorRow,
  guardedOAuthFetch,
  type McpConnectorDeps,
  openHeaders,
  openOAuth,
  sealHeaders,
  sealOAuth,
  signInBearer,
  signsIn,
  toConnectorRecord,
  UNCHECKED,
} from './mcp-servers-store.js';

export async function checkMcpConnector(
  deps: McpConnectorDeps,
  teamId: string,
  id: string,
): Promise<McpConnectorRecord> {
  let row = connectorRow(deps, teamId, id);
  if (row.status === 'revoked' || row.url === null) return toConnectorRecord(deps, row);
  let result: ProbeResult;
  if (signsIn(row)) {
    if (row.authKind !== 'github-app') {
      const before = bearerOf(deps, row);
      if (before?.expiresAt != null && before.expiresAt <= nowMs()) {
        await refreshMcpConnectorToken(deps, teamId, id);
        row = connectorRow(deps, teamId, id);
        if (row.url === null) return toConnectorRecord(deps, row);
      }
    }
    const secrets = await signInBearer(deps, row);
    if (secrets === null) {
      result = {
        status: 'needs_auth',
        statusReason: 'reconnect',
        toolCount: null,
        tools: null,
      };
    } else if (secrets.expiresAt !== null && secrets.expiresAt <= nowMs()) {
      return toConnectorRecord(deps, row);
    } else {
      const usedGeneration = row.tokenGeneration;
      result = await probeMcpServer(deps, row.url, {
        ...openHeaders(deps, row),
        Authorization: `Bearer ${secrets.accessToken}`,
      });
      if (result.statusReason === 'unauthorized' && row.authKind === 'oauth') {
        await refreshMcpConnectorToken(deps, teamId, id, { expectedGeneration: usedGeneration });
        row = connectorRow(deps, teamId, id);
        const replayedSecrets = row.url === null ? null : await signInBearer(deps, row);
        if (
          row.url !== null &&
          replayedSecrets !== null &&
          (replayedSecrets.expiresAt === null || replayedSecrets.expiresAt > nowMs())
        ) {
          result = await probeMcpServer(deps, row.url, {
            ...openHeaders(deps, row),
            Authorization: `Bearer ${replayedSecrets.accessToken}`,
          });
        }
      }
      if (row.authKind === 'github-app' && result.statusReason === 'forbidden')
        result = { ...result, status: 'error' };
    }
  } else {
    result = await probeMcpServer(deps, row.url, openHeaders(deps, row));
  }
  deps.db
    .update(mcpConnector)
    .set({
      status: result.status,
      statusReason: result.statusReason,
      toolCount: result.toolCount,
      ...(result.tools === null ? {} : { toolsJson: result.tools }),
      checkedAt: nowMs(),
    })
    .where(
      and(
        eq(mcpConnector.id, row.id),
        eq(mcpConnector.updatedAt, row.updatedAt),
        eq(mcpConnector.authRevision, row.authRevision),
        eq(mcpConnector.tokenGeneration, row.tokenGeneration),
      ),
    )
    .run();
  return toConnectorRecord(deps, connectorRow(deps, teamId, id));
}

export type McpOAuthTarget =
  | {
      kind: 'new';
      slug: string;
      label: string;
      catalogId: string | null;
      url: string;
      headers: Record<string, string>;
    }
  | { kind: 'reconnect'; connectorId: string; authRevision: number };

export interface McpOAuthPending {
  target: McpOAuthTarget;
  meta: McpConnectorOAuthMeta;
  expectedIssuer: string;
  metadata: AuthorizationServerMetadata;
  client: OAuthClientInformationFull;
  codeVerifier: string;
  issRequired: boolean;
}

export class McpOAuthError extends Error {
  constructor(readonly reason: 'issuer' | 'exchange' | 'conflict') {
    super(`mcp connector oauth ${reason}`);
    this.name = 'McpOAuthError';
  }
}

function oauthTarget(
  deps: McpConnectorDeps,
  teamId: string,
  body: StartMcpConnectorOAuthBody,
): { target: McpOAuthTarget; url: string; custom: boolean; scope?: string } {
  if (body.kind === 'reconnect') {
    const row = connectorRow(deps, teamId, body.connectorId);
    if (row.authKind !== 'oauth' || row.url === null)
      throw new HttpError(400, 'only a browser sign-in connector can reconnect');
    const entry = row.catalogId === null ? undefined : mcpCatalogEntry(row.catalogId);
    const scope = entry?.oauthScope;
    return {
      target: { kind: 'reconnect', connectorId: row.id, authRevision: row.authRevision },
      url: row.url,
      custom: entry === undefined,
      ...(scope === undefined ? {} : { scope }),
    };
  }
  assertSlugFree(deps, teamId, body.slug);
  if (body.kind === 'custom')
    return {
      target: {
        kind: 'new',
        slug: body.slug,
        label: body.label,
        catalogId: null,
        url: body.url,
        headers: {},
      },
      url: body.url,
      custom: true,
    };
  const entry = mcpCatalogEntry(body.catalogId);
  if (!entry) throw notFound(`catalog entry ${body.catalogId}`);
  const built = catalogTarget(entry, undefined, { ...entry.oauthOptions, ...body.options }, true);
  return {
    target: {
      kind: 'new',
      slug: body.slug,
      label: entry.name,
      catalogId: entry.id,
      url: built.url,
      headers: built.headers,
    },
    url: built.url,
    custom: false,
    ...(entry.oauthScope === undefined ? {} : { scope: entry.oauthScope }),
  };
}

function redirectFor(origin: string): { redirectUri: string; applicationType: 'native' | 'web' } {
  if (!URL.canParse(origin)) throw new HttpError(400, 'the request has no usable origin');
  const url = new URL(origin);
  const loopback =
    url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback)
    throw new HttpError(400, 'browser sign-in needs an https or loopback address; use a token');
  return {
    redirectUri: `${url.origin}/api/oauth/callback`,
    applicationType: loopback ? 'native' : 'web',
  };
}

async function discoverAuthServer(
  fetchFn: typeof fetch,
  serverUrl: string,
): Promise<{ asUrl: string; resource: URL; scope: string | null }> {
  const server = new URL(serverUrl);
  try {
    const prm = await discoverOAuthProtectedResourceMetadata(serverUrl, {}, fetchFn);
    if (!checkResourceAllowed({ requestedResource: server, configuredResource: prm.resource }))
      throw new HttpError(400, 'the server names a resource that does not match its url');
    const asUrl = prm.authorization_servers?.[0];
    return {
      asUrl: asUrl ?? server.origin,
      resource: new URL(prm.resource),
      scope: prm.scopes_supported?.join(' ') || null,
    };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    return {
      asUrl: server.origin,
      resource: new URL(`${server.origin}${server.pathname}`),
      scope: null,
    };
  }
}

function registrationKey(issuer: string, redirectUri: string): string {
  return `${issuer}\n${redirectUri}`;
}

function forgetClient(deps: McpConnectorDeps, key: string, clientId: string): void {
  if (deps.oauthState.registrations.get(key)?.client_id === clientId)
    deps.oauthState.registrations.delete(key);
}

function usableClient(client: OAuthClientInformationFull | undefined) {
  const expires = client?.client_secret_expires_at;
  return expires === undefined || expires === 0 || expires * 1000 > nowMs() ? client : undefined;
}

async function oauthClient(
  deps: McpConnectorDeps,
  fetchFn: typeof fetch,
  input: {
    asUrl: string;
    metadata: AuthorizationServerMetadata;
    redirectUri: string;
    applicationType: 'native' | 'web';
  },
): Promise<OAuthClientInformationFull> {
  const key = registrationKey(input.metadata.issuer, input.redirectUri);
  const cached = usableClient(deps.oauthState.registrations.get(key));
  if (cached) return cached;
  const clientMetadata = {
    client_name: BRAND.manifestName,
    redirect_uris: [input.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    application_type: input.applicationType,
  } satisfies OAuthClientMetadata & { application_type: string };
  let client: OAuthClientInformationFull;
  try {
    client = await registerClient(input.asUrl, {
      metadata: input.metadata,
      clientMetadata,
      fetchFn,
    });
  } catch {
    throw new HttpError(502, 'the authorization server refused to register Cairn');
  }
  deps.oauthState.registrations.set(key, client);
  return client;
}

export async function prepareMcpConnectorOAuth(
  deps: McpConnectorDeps,
  teamId: string,
  input: { body: StartMcpConnectorOAuthBody; origin: string; state: string },
): Promise<{ authorizationUrl: string; pending: McpOAuthPending }> {
  const { target, url, custom, scope: catalogScope } = oauthTarget(deps, teamId, input.body);
  const { redirectUri, applicationType } = redirectFor(input.origin);
  const fetchFn = guardedOAuthFetch(deps);
  const discovered = await discoverAuthServer(fetchFn, url);
  const { asUrl, resource } = discovered;
  const scope = catalogScope ?? discovered.scope;
  let issAdvertised = false;
  const metadataFetch: typeof fetch = async (request, init) => {
    const res = await fetchFn(request, init);
    if (res.ok) {
      const raw: unknown = await res
        .clone()
        .json()
        .catch(() => null);
      issAdvertised =
        typeof raw === 'object' &&
        raw !== null &&
        'authorization_response_iss_parameter_supported' in raw &&
        raw.authorization_response_iss_parameter_supported === true;
    }
    return res;
  };
  let metadata: AuthorizationServerMetadata | undefined;
  try {
    metadata = await discoverAuthorizationServerMetadata(asUrl, { fetchFn: metadataFetch });
  } catch {
    metadata = undefined;
  }
  if (metadata === undefined)
    throw new HttpError(400, 'this server does not offer browser sign-in; use a token');
  if (!metadata.code_challenge_methods_supported?.includes('S256'))
    throw new HttpError(400, 'the authorization server does not support PKCE S256');
  if (metadata.registration_endpoint === undefined)
    throw new HttpError(400, 'the authorization server needs your own OAuth app');
  if (!URL.canParse(metadata.issuer) || new URL(metadata.issuer).origin !== new URL(asUrl).origin)
    throw new HttpError(400, 'the authorization server metadata names another issuer');
  if (
    !URL.canParse(metadata.authorization_endpoint) ||
    new URL(metadata.authorization_endpoint).protocol !== 'https:'
  )
    throw new HttpError(400, 'the authorization endpoint must be https');
  if (custom && !issAdvertised)
    throw new HttpError(
      400,
      'a custom server must name its issuer on the sign-in answer (RFC 9207); use headers',
    );
  const client = await oauthClient(deps, fetchFn, {
    asUrl,
    metadata,
    redirectUri,
    applicationType,
  });
  const { authorizationUrl, codeVerifier } = await startAuthorization(asUrl, {
    metadata,
    clientInformation: client,
    redirectUrl: redirectUri,
    ...(scope === null ? {} : { scope }),
    state: input.state,
    resource,
  });
  return {
    authorizationUrl: authorizationUrl.toString(),
    pending: {
      target,
      meta: {
        issuer: metadata.issuer,
        authorizationServerUrl: asUrl,
        authorizationEndpoint: metadata.authorization_endpoint,
        tokenEndpoint: metadata.token_endpoint,
        tokenAuthMethods: metadata.token_endpoint_auth_methods_supported ?? [],
        resource: resource.href,
        redirectUri,
        scope,
      },
      expectedIssuer: metadata.issuer,
      metadata,
      client,
      codeVerifier,
      issRequired: issAdvertised,
    },
  };
}

export async function completeMcpConnectorOAuth(
  deps: McpConnectorDeps,
  teamId: string,
  pending: McpOAuthPending,
  input: { code: string; iss: string | undefined },
): Promise<string> {
  const expectedIssuer = pending.expectedIssuer ?? pending.meta.issuer;
  if (input.iss === undefined ? pending.issRequired : input.iss !== expectedIssuer)
    throw new McpOAuthError('issuer');
  let tokens: OAuthTokens;
  try {
    tokens = await exchangeAuthorization(pending.meta.authorizationServerUrl, {
      metadata: pending.metadata,
      clientInformation: pending.client,
      authorizationCode: input.code,
      iss: input.iss,
      codeVerifier: pending.codeVerifier,
      redirectUri: pending.meta.redirectUri,
      resource: new URL(pending.meta.resource),
      fetchFn: guardedOAuthFetch(deps),
    });
  } catch (err) {
    if (err instanceof OAuthError && err.code === 'invalid_client')
      forgetClient(
        deps,
        registrationKey(pending.meta.issuer, pending.meta.redirectUri),
        pending.client.client_id,
      );
    throw new McpOAuthError('exchange');
  }
  const meta = { ...pending.meta, scope: tokens.scope ?? pending.meta.scope };
  const oauthCipher = sealOAuth(deps, pending.client, tokens, null);
  const now = nowMs();
  const { target } = pending;
  let id: string;
  if (target.kind === 'new') {
    try {
      assertSlugFree(deps, teamId, target.slug);
    } catch {
      throw new McpOAuthError('conflict');
    }
    id = newRecordId();
    deps.db
      .insert(mcpConnector)
      .values({
        id,
        teamId,
        slug: target.slug,
        label: target.label,
        catalogId: target.catalogId,
        url: target.url,
        ...sealHeaders(deps, target.headers),
        authKind: 'oauth',
        oauthMeta: meta,
        oauthCipher,
        authRevision: 1,
        tokenGeneration: 1,
        ...UNCHECKED,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } else {
    id = target.connectorId;
    const row = deps.db
      .select()
      .from(mcpConnector)
      .where(and(eq(mcpConnector.id, id), eq(mcpConnector.teamId, teamId)))
      .get();
    const changed =
      row !== undefined &&
      deps.db
        .update(mcpConnector)
        .set({
          oauthMeta: meta,
          oauthCipher,
          authRevision: target.authRevision + 1,
          tokenGeneration: sql`${mcpConnector.tokenGeneration} + 1`,
          ...UNCHECKED,
          updatedAt: Math.max(now, row.updatedAt + 1),
        })
        .where(
          and(
            eq(mcpConnector.id, id),
            eq(mcpConnector.authKind, 'oauth'),
            eq(mcpConnector.authRevision, target.authRevision),
          ),
        )
        .run().changes > 0;
    if (!changed) throw new McpOAuthError('conflict');
  }
  try {
    await checkMcpConnector(deps, teamId, id);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
  }
  return id;
}

export const TOKEN_PATH_REFRESH_LEAD_MS = 10 * 60_000;
const TOKEN_PATH_REFRESH_BOUND_MS = 5_000;

export async function boundedRefresh(
  deps: McpConnectorDeps,
  teamId: string,
  id: string,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, TOKEN_PATH_REFRESH_BOUND_MS);
  });
  try {
    await Promise.race([refreshMcpConnectorToken(deps, teamId, id).catch(() => {}), bound]);
  } finally {
    clearTimeout(timer);
  }
}

export function refreshMcpConnectorToken(
  deps: McpConnectorDeps,
  teamId: string,
  id: string,
  options?: { expectedGeneration?: number },
): Promise<void> {
  const running = deps.oauthState.refreshes.get(id);
  if (running) return running;
  const run = runRefresh(deps, teamId, id, options?.expectedGeneration).finally(() =>
    deps.oauthState.refreshes.delete(id),
  );
  deps.oauthState.refreshes.set(id, run);
  return run;
}

async function runRefresh(
  deps: McpConnectorDeps,
  teamId: string,
  id: string,
  expectedGeneration?: number,
): Promise<void> {
  const initial = deps.db.transaction(
    (tx) => {
      const current = tx
        .select()
        .from(mcpConnector)
        .where(and(eq(mcpConnector.id, id), eq(mcpConnector.teamId, teamId)))
        .get();
      if (current === undefined) throw notFound(`mcp connector ${id}`);
      if (expectedGeneration !== undefined && current.tokenGeneration !== expectedGeneration) {
        return { row: current, alreadyAdvanced: true };
      }
      return { row: current, alreadyAdvanced: false };
    },
    { behavior: 'immediate' },
  );
  if (initial.alreadyAdvanced) return;
  const row = initial.row;
  if (row.authKind === 'github-app') return;
  const secrets = openOAuth(deps, row);
  const meta = row.oauthMeta;
  if (row.authKind !== 'oauth' || secrets === null || meta === null) return;
  const unchanged = and(
    eq(mcpConnector.id, row.id),
    eq(mcpConnector.authRevision, row.authRevision),
    eq(mcpConnector.tokenGeneration, row.tokenGeneration),
  );
  if (secrets.refreshToken === null) {
    deps.db.transaction(
      (tx) => {
        tx.update(mcpConnector)
          .set({ status: 'needs_auth', statusReason: 'expired', toolCount: null })
          .where(unchanged)
          .run();
      },
      { behavior: 'immediate' },
    );
    return;
  }
  let tokens: OAuthTokens;
  try {
    tokens = await refreshAuthorization(meta.authorizationServerUrl, {
      metadata: {
        issuer: meta.issuer,
        authorization_endpoint: meta.authorizationEndpoint,
        token_endpoint: meta.tokenEndpoint,
        response_types_supported: ['code'],
        token_endpoint_auth_methods_supported: meta.tokenAuthMethods,
      },
      clientInformation: secrets.client,
      refreshToken: secrets.refreshToken,
      resource: new URL(meta.resource),
      fetchFn: guardedOAuthFetch(deps),
    });
  } catch (err) {
    const rejected =
      err instanceof OAuthError && (err.code === 'invalid_grant' || err.code === 'invalid_client');
    if (err instanceof OAuthError && err.code === 'invalid_client')
      forgetClient(deps, registrationKey(meta.issuer, meta.redirectUri), secrets.client.client_id);
    deps.db.transaction(
      (tx) => {
        tx.update(mcpConnector)
          .set(
            rejected
              ? { status: 'needs_auth', statusReason: 'refresh_rejected', toolCount: null }
              : { status: 'error', statusReason: 'refresh_failed', toolCount: null },
          )
          .where(unchanged)
          .run();
      },
      { behavior: 'immediate' },
    );
    return;
  }
  const sealed = sealOAuth(deps, secrets.client, tokens, secrets.refreshToken);
  deps.db.transaction(
    (tx) => {
      const current = tx.select().from(mcpConnector).where(unchanged).get();
      if (current === undefined) return;
      const recoverRefreshFailure =
        current.status === 'error' && current.statusReason === 'refresh_failed';
      const cachedTools =
        !recoverRefreshFailure || current.toolsJson === null
          ? null
          : cachedConnectorToolsSchema.safeParse(current.toolsJson);
      const restoredToolCount = cachedTools?.success ? cachedTools.data.length : null;
      tx.update(mcpConnector)
        .set({
          oauthCipher: sealed,
          tokenGeneration: current.tokenGeneration + 1,
          ...(recoverRefreshFailure
            ? { status: 'connected', statusReason: null, toolCount: restoredToolCount }
            : {}),
        })
        .where(unchanged)
        .run();
    },
    { behavior: 'immediate' },
  );
}
