import type {
  ComposioApps,
  ComposioAuthorizeResponse,
  ComposioConnectBody,
  McpConnectorRecord,
} from '@cairn/shared';
import { COMPOSIO_CATALOG_ID, composioToolkitSlugSchema } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { mcpConnector } from '../db/schema.js';
import { conflict, HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import {
  type ComposioDeps,
  createComposioLink,
  createComposioSession,
  findActiveComposioAccount,
  getComposioAccount,
  listComposioToolkits,
  readComposioKey,
  revokeComposioAccount,
} from './composio.js';
import {
  checkMcpConnector,
  connectorRow,
  deleteMcpConnector,
  type McpConnectorDeps,
  toConnectorRecord,
} from './mcp-servers.js';
import { assertProjectWritable } from './project-writable.js';

export interface ComposioConnectorDeps {
  composio: ComposioDeps;
  mcp: McpConnectorDeps;
}

type ConnectorRow = typeof mcpConnector.$inferSelect;

const CLEAR_CACHED_TOOLS = { toolCount: null, toolsJson: null } as const;

function composioRows(deps: ComposioConnectorDeps, teamId: string): ConnectorRow[] {
  return deps.mcp.db
    .select()
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, teamId), eq(mcpConnector.catalogId, COMPOSIO_CATALOG_ID)))
    .all();
}

function composioRow(deps: ComposioConnectorDeps, teamId: string, id: string): ConnectorRow {
  const row = connectorRow(deps.mcp, teamId, id);
  if (row.authKind !== 'composio') throw notFound(`composio connector ${id}`);
  return row;
}

function findConnectorBySlug(
  deps: ComposioConnectorDeps,
  teamId: string,
  slug: string,
): ConnectorRow | undefined {
  return deps.mcp.db
    .select()
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, teamId), eq(mcpConnector.slug, slug)))
    .get();
}

function requireKey(deps: ComposioConnectorDeps, teamId: string): string {
  const key = readComposioKey(deps.composio, teamId);
  if (key === null)
    throw new HttpError(400, 'no Composio API key is saved; add one under MCP servers');
  return key;
}

function setStatus(
  deps: ComposioConnectorDeps,
  row: ConnectorRow,
  patch: Partial<typeof mcpConnector.$inferInsert>,
): void {
  deps.mcp.db
    .update(mcpConnector)
    .set({ ...patch, updatedAt: Math.max(nowMs(), row.updatedAt + 1) })
    .where(eq(mcpConnector.id, row.id))
    .run();
}

async function ensureSession(
  deps: ComposioConnectorDeps,
  teamId: string,
  row: ConnectorRow,
): Promise<{ row: ConnectorRow; sessionId: string }> {
  if (row.composioSession !== null) return { row, sessionId: row.composioSession };
  const session = await createComposioSession(deps.composio, teamId, row.slug);
  setStatus(deps, row, {
    composioSession: session.sessionId,
    url: session.mcpUrl,
  });
  return { row: connectorRow(deps.mcp, teamId, row.id), sessionId: session.sessionId };
}

export async function listComposioApps(
  deps: ComposioConnectorDeps,
  teamId: string,
): Promise<ComposioApps> {
  const configured = readComposioKey(deps.composio, teamId) !== null;
  if (!configured) return { configured: false, apps: [] };
  const toolkits = await listComposioToolkits(deps.composio, teamId);
  const rows = composioRows(deps, teamId);
  const bySlug = new Map(rows.map((row) => [row.slug, row]));
  const apps = toolkits.map((toolkit) => {
    const row = bySlug.get(toolkit.slug);
    return {
      slug: toolkit.slug,
      name: toolkit.name,
      description: toolkit.description,
      logoUrl: toolkit.logoUrl,
      noAuth: toolkit.noAuth,
      toolsCount: toolkit.toolsCount,
      connector: row === undefined ? null : toConnectorRecord(deps.mcp, row),
    };
  });
  return { configured: true, apps };
}

export async function connectComposioApp(
  deps: ComposioConnectorDeps,
  teamId: string,
  body: ComposioConnectBody,
): Promise<ComposioAuthorizeResponse> {
  requireKey(deps, teamId);
  const parsed = composioToolkitSlugSchema.safeParse(body.slug);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? 'bad slug');
  const slug = parsed.data;
  const toolkits = await listComposioToolkits(deps.composio, teamId);
  const toolkit = toolkits.find((entry) => entry.slug === slug);
  if (toolkit === undefined) throw notFound(`composio toolkit ${slug}`);

  const existing = findConnectorBySlug(deps, teamId, slug);
  if (existing !== undefined && existing.authKind !== 'composio') {
    throw conflict(`connector slug "${slug}" already exists`);
  }
  if (existing !== undefined && existing.projectId !== null) {
    assertProjectWritable(deps.mcp.db, teamId, existing.projectId);
  }

  let row: ConnectorRow;
  if (existing !== undefined) {
    row = (await ensureSession(deps, teamId, existing)).row;
    if (body.label !== undefined && body.label !== row.label) {
      setStatus(deps, row, { label: body.label });
      row = connectorRow(deps.mcp, teamId, row.id);
    }
  } else {
    const session = await createComposioSession(deps.composio, teamId, slug);
    const now = nowMs();
    const id = newRecordId();
    deps.mcp.db
      .insert(mcpConnector)
      .values({
        id,
        teamId,
        slug,
        label: body.label ?? toolkit.name,
        catalogId: COMPOSIO_CATALOG_ID,
        url: session.mcpUrl,
        headerNames: ['x-api-key'],
        authKind: 'composio',
        status: toolkit.noAuth ? 'unchecked' : 'needs_auth',
        statusReason: toolkit.noAuth ? null : 'no connected account',
        composioSession: session.sessionId,
        composioAccount: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    row = connectorRow(deps.mcp, teamId, id);
  }

  if (toolkit.noAuth) {
    setStatus(deps, row, {
      composioAccount: null,
      status: 'unchecked',
      statusReason: null,
      ...CLEAR_CACHED_TOOLS,
    });
    const connector = await checkMcpConnector(deps.mcp, teamId, row.id);
    return { status: 'connected', connector };
  }

  let activeAccount: string | null = null;
  if (row.composioAccount !== null) {
    const account = await getComposioAccount(deps.composio, teamId, row.composioAccount);
    if (account !== null && !account.isDisabled && account.status === 'ACTIVE') {
      activeAccount = account.id;
    }
  }
  if (activeAccount === null) {
    activeAccount = await findActiveComposioAccount(deps.composio, teamId, slug);
  }

  if (activeAccount !== null) {
    if (row.composioAccount !== activeAccount || row.status !== 'connected') {
      setStatus(deps, row, {
        composioAccount: activeAccount,
        status: 'unchecked',
        statusReason: null,
        ...CLEAR_CACHED_TOOLS,
      });
    }
    const connector = await checkMcpConnector(deps.mcp, teamId, row.id);
    return { status: 'connected', connector };
  }

  const ensured = await ensureSession(deps, teamId, row);
  const link = await createComposioLink(deps.composio, teamId, ensured.sessionId, slug);
  setStatus(deps, ensured.row, {
    composioAccount: link.connectedAccountId,
    status: 'needs_auth',
    statusReason: 'authorizing',
    ...CLEAR_CACHED_TOOLS,
  });
  return {
    status: 'redirect',
    authorizationUrl: link.redirectUrl,
    connector: toConnectorRecord(deps.mcp, connectorRow(deps.mcp, teamId, row.id)),
  };
}

export async function completeComposioApp(
  deps: ComposioConnectorDeps,
  teamId: string,
  id: string,
): Promise<McpConnectorRecord> {
  requireKey(deps, teamId);
  let row = composioRow(deps, teamId, id);
  if (row.projectId !== null) assertProjectWritable(deps.mcp.db, teamId, row.projectId);
  if (row.status === 'revoked') return toConnectorRecord(deps.mcp, row);
  const accountId =
    row.composioAccount ?? (await findActiveComposioAccount(deps.composio, teamId, row.slug));
  if (accountId === null) {
    if (row.status !== 'needs_auth') {
      setStatus(deps, row, {
        status: 'needs_auth',
        statusReason: 'no connected account',
        ...CLEAR_CACHED_TOOLS,
      });
    }
    return toConnectorRecord(deps.mcp, connectorRow(deps.mcp, teamId, id));
  }
  const account = await getComposioAccount(deps.composio, teamId, accountId);
  row = connectorRow(deps.mcp, teamId, id);
  if (account === null) {
    setStatus(deps, row, {
      status: 'revoked',
      statusReason: 'account removed',
      ...CLEAR_CACHED_TOOLS,
    });
    return toConnectorRecord(deps.mcp, connectorRow(deps.mcp, teamId, id));
  }
  if (account.isDisabled || account.status === 'INACTIVE') {
    setStatus(deps, row, {
      status: 'revoked',
      statusReason: 'account disabled',
      ...CLEAR_CACHED_TOOLS,
    });
  } else if (account.status === 'ACTIVE') {
    if (row.composioAccount !== accountId) setStatus(deps, row, { composioAccount: accountId });
    const record = await checkMcpConnector(deps.mcp, teamId, id);
    if (record.status === 'error') {
      const session = await createComposioSession(deps.composio, teamId, row.slug);
      setStatus(deps, connectorRow(deps.mcp, teamId, id), {
        composioSession: session.sessionId,
        url: session.mcpUrl,
        status: 'unchecked',
        ...CLEAR_CACHED_TOOLS,
      });
      return checkMcpConnector(deps.mcp, teamId, id);
    }
    return record;
  } else if (account.status === 'INITIALIZING' || account.status === 'INITIATED') {
    setStatus(deps, row, {
      status: 'needs_auth',
      statusReason: 'authorizing',
      ...CLEAR_CACHED_TOOLS,
    });
  } else if (account.status === 'FAILED') {
    setStatus(deps, row, {
      status: 'needs_auth',
      statusReason: account.statusReason ?? 'authorization failed',
      ...CLEAR_CACHED_TOOLS,
    });
  } else if (account.status === 'EXPIRED') {
    setStatus(deps, row, {
      status: 'needs_auth',
      statusReason: 'expired',
      ...CLEAR_CACHED_TOOLS,
    });
  } else {
    setStatus(deps, row, {
      status: 'needs_auth',
      statusReason: account.statusReason ?? 'waiting',
      ...CLEAR_CACHED_TOOLS,
    });
  }
  return toConnectorRecord(deps.mcp, connectorRow(deps.mcp, teamId, id));
}

export async function removeComposioApp(
  deps: ComposioConnectorDeps,
  teamId: string,
  id: string,
): Promise<boolean> {
  const row = composioRow(deps, teamId, id);
  if (row.projectId !== null) assertProjectWritable(deps.mcp.db, teamId, row.projectId);
  if (row.composioAccount !== null && readComposioKey(deps.composio, teamId) !== null) {
    await revokeComposioAccount(deps.composio, teamId, row.composioAccount);
  }
  return deleteMcpConnector(deps.mcp, teamId, id);
}
