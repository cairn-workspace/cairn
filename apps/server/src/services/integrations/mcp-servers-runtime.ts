import { BRAND, type MachineTokenResponse, type McpConnectorEndpoint } from '@cairn/shared';
import {
  Client,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { mcpConnector } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  boundedRefresh,
  checkMcpConnector,
  refreshMcpConnectorToken,
  TOKEN_PATH_REFRESH_LEAD_MS,
} from './mcp-servers-oauth.js';
import {
  bearerOf,
  brokerConnectorFetch,
  type ConnectorRow,
  connectorRow,
  type McpConnectorDeps,
  openHeaders,
  signInBearer,
  signsIn,
} from './mcp-servers-store.js';

const TOOL_CALL_TIMEOUT_MS = 10_000;

async function deliverableConnector(
  deps: McpConnectorDeps,
  teamId: string,
  row: ConnectorRow,
): Promise<McpConnectorEndpoint | null> {
  if (row.status === 'needs_auth' || row.status === 'revoked') return null;
  if (row.url === null) return null;
  const headers = openHeaders(deps, row);
  if (!signsIn(row)) return { slug: row.slug, transport: 'http', url: row.url, headers };
  if (row.authKind !== 'github-app') {
    const before = bearerOf(deps, row);
    if (before?.expiresAt != null && before.expiresAt - nowMs() < TOKEN_PATH_REFRESH_LEAD_MS) {
      await boundedRefresh(deps, teamId, row.id);
    }
  }
  const current = connectorRow(deps, teamId, row.id);
  const secrets = await signInBearer(deps, current);
  if (current.status === 'needs_auth' || secrets === null || current.url === null) return null;
  if (secrets.expiresAt !== null && secrets.expiresAt <= nowMs()) return null;
  return {
    slug: current.slug,
    transport: 'http',
    url: current.url,
    headers: { ...openHeaders(deps, current), Authorization: `Bearer ${secrets.accessToken}` },
  };
}

export async function stepConnectorEndpoints(
  deps: McpConnectorDeps,
  teamId: string,
  grant: readonly string[],
): Promise<Pick<MachineTokenResponse, 'mcpConnectors' | 'withheldMcp'>> {
  const granted = new Set(grant.map((slug) => slug.toLowerCase()));
  if (granted.size === 0) return {};
  const rows = deps.db
    .select()
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, teamId), eq(mcpConnector.transport, 'http')))
    .all()
    .filter((row) => granted.has(row.slug));
  const mcpConnectors: McpConnectorEndpoint[] = [];
  const withheldMcp: string[] = [];
  for (const row of rows) {
    const endpoint = await deliverableConnector(deps, teamId, row).catch(() => null);
    if (endpoint === null) withheldMcp.push(row.slug);
    else mcpConnectors.push(endpoint);
  }
  return {
    ...(mcpConnectors.length > 0 ? { mcpConnectors } : {}),
    ...(withheldMcp.length > 0 ? { withheldMcp } : {}),
  };
}

export async function connectorEndpointBySlug(
  deps: McpConnectorDeps,
  teamId: string,
  slug: string,
): Promise<McpConnectorEndpoint | null> {
  const row = deps.db
    .select()
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, teamId), eq(mcpConnector.slug, slug)))
    .get();
  return row === undefined ? null : deliverableConnector(deps, teamId, row);
}

async function callConnectorToolOnce(
  deps: McpConnectorDeps,
  endpoint: McpConnectorEndpoint,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const timeout = deps.checkTimeoutMs ?? TOOL_CALL_TIMEOUT_MS;
  const deadline = signal ?? AbortSignal.timeout(timeout);
  const client = new Client({ name: BRAND.cliCommandName, version: '0.1.0' });
  const brokerFetch = brokerConnectorFetch(deps);
  const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: endpoint.headers },
    fetch: (input, init) =>
      brokerFetch(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
      }),
  });
  try {
    await client.connect(transport, { timeout });
    const result = await client.request(
      { method: 'tools/call', params: { name, arguments: args } },
      { signal: deadline, timeout },
    );
    const text = (result.content ?? [])
      .map((part) => (part.type === 'text' ? part.text : ''))
      .filter((part) => part !== '')
      .join('\n');
    if (result.isError === true)
      throw new HttpError(502, text === '' ? 'connector tool failed' : text);
    if (text !== '') return text;
    return result.structuredContent === undefined
      ? 'connector tool answered without content'
      : JSON.stringify(result.structuredContent);
  } finally {
    await client.close().catch(() => {});
  }
}

export async function callConnectorTool(
  deps: McpConnectorDeps,
  endpoint: McpConnectorEndpoint,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  replay?: { teamId: string; slug: string },
): Promise<string> {
  const row =
    replay === undefined
      ? undefined
      : deps.db
          .select()
          .from(mcpConnector)
          .where(and(eq(mcpConnector.teamId, replay.teamId), eq(mcpConnector.slug, replay.slug)))
          .get();
  const usedGeneration = row?.tokenGeneration;
  try {
    return await callConnectorToolOnce(deps, endpoint, name, args, signal);
  } catch (err) {
    const isUnauthorized =
      err instanceof UnauthorizedError || (err instanceof SdkHttpError && err.status === 401);
    if (!isUnauthorized || replay === undefined || row === undefined || row.authKind !== 'oauth') {
      throw err;
    }
    await refreshMcpConnectorToken(deps, replay.teamId, row.id, {
      expectedGeneration: usedGeneration,
    });
    const freshEndpoint = await connectorEndpointBySlug(deps, replay.teamId, replay.slug);
    if (freshEndpoint === null) throw err;
    return await callConnectorToolOnce(deps, freshEndpoint, name, args, signal);
  }
}

export const CONNECTOR_TOOL_HYDRATE_BOUND_MS = 5_000;
const CONNECTOR_TOOL_HYDRATE_CONCURRENCY = 4;
const CONNECTOR_TOOL_HYDRATE_ERROR_COOLDOWN_MS = 60_000;

interface HydrateState {
  inFlight: Map<string, Promise<void>>;
  failedAt: Map<string, number>;
  active: number;
  waiters: (() => void)[];
}

const hydrateStateByDb = new WeakMap<Db, HydrateState>();

function hydrateStateOf(db: Db): HydrateState {
  let state = hydrateStateByDb.get(db);
  if (state === undefined) {
    state = { inFlight: new Map(), failedAt: new Map(), active: 0, waiters: [] };
    hydrateStateByDb.set(db, state);
  }
  return state;
}

async function acquireHydrateSlot(state: HydrateState): Promise<void> {
  if (state.active < CONNECTOR_TOOL_HYDRATE_CONCURRENCY) {
    state.active += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    state.waiters.push(resolve);
  });
}

function releaseHydrateSlot(state: HydrateState): void {
  const next = state.waiters.shift();
  if (next !== undefined) {
    next();
    return;
  }
  state.active = Math.max(0, state.active - 1);
}

export interface HydrateMissingConnectorToolsOptions {
  teamId?: string;
  connectorId?: string;
  boundMs?: number;
}

export async function hydrateMissingConnectorTools(
  deps: McpConnectorDeps,
  options: HydrateMissingConnectorToolsOptions = {},
): Promise<void> {
  const rows = deps.db
    .select({
      id: mcpConnector.id,
      teamId: mcpConnector.teamId,
      updatedAt: mcpConnector.updatedAt,
      authRevision: mcpConnector.authRevision,
      tokenGeneration: mcpConnector.tokenGeneration,
    })
    .from(mcpConnector)
    .where(
      and(
        eq(mcpConnector.transport, 'http'),
        isNotNull(mcpConnector.url),
        eq(mcpConnector.status, 'connected'),
        isNull(mcpConnector.toolsJson),
        ...(options.teamId === undefined ? [] : [eq(mcpConnector.teamId, options.teamId)]),
        ...(options.connectorId === undefined ? [] : [eq(mcpConnector.id, options.connectorId)]),
      ),
    )
    .orderBy(asc(mcpConnector.slug))
    .all();
  if (rows.length === 0) return;

  const state = hydrateStateOf(deps.db);
  const now = nowMs();
  const tasks: Promise<void>[] = [];
  for (const row of rows) {
    const existing = state.inFlight.get(row.id);
    if (existing !== undefined) {
      tasks.push(existing);
      continue;
    }
    const lastFailure = state.failedAt.get(row.id);
    if (lastFailure !== undefined && now - lastFailure < CONNECTOR_TOOL_HYDRATE_ERROR_COOLDOWN_MS) {
      continue;
    }
    const run = (async () => {
      await acquireHydrateSlot(state);
      try {
        await checkMcpConnector(deps, row.teamId, row.id);
        const after = deps.db
          .select({
            status: mcpConnector.status,
            toolsJson: mcpConnector.toolsJson,
            updatedAt: mcpConnector.updatedAt,
            authRevision: mcpConnector.authRevision,
            tokenGeneration: mcpConnector.tokenGeneration,
          })
          .from(mcpConnector)
          .where(eq(mcpConnector.id, row.id))
          .get();
        const unchangedWithoutTools =
          after !== undefined &&
          after.status === 'connected' &&
          after.toolsJson === null &&
          after.updatedAt === row.updatedAt &&
          after.authRevision === row.authRevision &&
          after.tokenGeneration === row.tokenGeneration;
        if (unchangedWithoutTools) state.failedAt.set(row.id, nowMs());
        else state.failedAt.delete(row.id);
      } catch {
        state.failedAt.set(row.id, nowMs());
      } finally {
        releaseHydrateSlot(state);
        state.inFlight.delete(row.id);
      }
    })();
    state.inFlight.set(row.id, run);
    tasks.push(run);
  }
  if (tasks.length === 0) return;

  const all = Promise.all(tasks).then(() => undefined);
  if (options.boundMs === undefined) {
    await all;
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, options.boundMs);
    timer.unref?.();
  });
  try {
    await Promise.race([all, bound]);
  } finally {
    clearTimeout(timer);
  }
}
