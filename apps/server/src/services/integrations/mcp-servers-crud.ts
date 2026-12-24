import {
  type CreateMcpConnectorBody,
  type McpConnectorRecord,
  mcpCatalogEntry,
  type PatchMcpConnectorBody,
  registerSecretValues,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { mcpConnector } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { assertSafeStdioCommand } from './mcp-paste-parser.js';
import {
  assertAllowedMcpConnectorUrl,
  assertSlugFree,
  type ConnectorTarget,
  catalogState,
  catalogTarget,
  connectorRow,
  connectorRows,
  type McpConnectorDeps,
  openHeaders,
  openStdioEnv,
  sealHeaders,
  staticAuthKind,
  toConnectorRecord,
  UNCHECKED,
} from './mcp-servers-store.js';

export function listMcpConnectors(
  deps: Pick<McpConnectorDeps, 'db' | 'box'>,
  teamId: string,
): McpConnectorRecord[] {
  return connectorRows(deps.db, teamId).map((row) => toConnectorRecord(deps, row));
}

function sealStdioEnv(deps: McpConnectorDeps, env: Record<string, string>) {
  registerSecretValues(Object.values(env));
  return {
    headerNames: Object.keys(env),
    valuesCipher: Object.keys(env).length === 0 ? null : deps.box.seal(JSON.stringify(env)),
  };
}

export function createMcpConnector(
  deps: McpConnectorDeps,
  teamId: string,
  body: CreateMcpConnectorBody,
): McpConnectorRecord {
  const now = nowMs();
  const id = newRecordId();
  if (body.kind === 'stdio') {
    const safe = assertSafeStdioCommand(body.command, body.args ?? []);
    assertSlugFree(deps, teamId, body.slug);
    deps.db
      .insert(mcpConnector)
      .values({
        id,
        teamId,
        slug: body.slug,
        label: body.label,
        catalogId: null,
        transport: 'stdio',
        url: null,
        command: safe.command,
        args: safe.args,
        origin: 'cairn',
        ...sealStdioEnv(deps, body.env ?? {}),
        authKind: 'none',
        status: UNCHECKED.status,
        statusReason: null,
        toolCount: null,
        checkedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return toConnectorRecord(deps, connectorRow(deps, teamId, id));
  }

  let label: string;
  let target: ConnectorTarget;
  if (body.kind === 'catalog') {
    const entry = mcpCatalogEntry(body.catalogId);
    if (!entry) throw notFound(`catalog entry ${body.catalogId}`);
    label = entry.name;
    target = catalogTarget(entry, body.token, body.options ?? {});
  } else {
    label = body.label;
    target = { url: body.url, headers: body.headers ?? {} };
  }
  assertSlugFree(deps, teamId, body.slug);
  assertAllowedMcpConnectorUrl(target.url);
  deps.db
    .insert(mcpConnector)
    .values({
      id,
      teamId,
      slug: body.slug,
      label,
      catalogId: body.kind === 'catalog' ? body.catalogId : null,
      transport: 'http',
      url: target.url,
      command: null,
      args: null,
      origin: 'cairn',
      ...sealHeaders(deps, target.headers),
      authKind: staticAuthKind(target.headers),
      status: UNCHECKED.status,
      statusReason: null,
      toolCount: null,
      checkedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return toConnectorRecord(deps, connectorRow(deps, teamId, id));
}

export function updateMcpConnector(
  deps: McpConnectorDeps,
  teamId: string,
  id: string,
  patch: PatchMcpConnectorBody,
): { record: McpConnectorRecord; targetChanged: boolean } {
  const row = connectorRow(deps, teamId, id);
  const oauth = row.authKind === 'oauth';
  if (
    row.authKind === 'github-app' &&
    (patch.token !== undefined ||
      patch.headers !== undefined ||
      patch.options !== undefined ||
      patch.url !== undefined)
  )
    throw new HttpError(400, 'this connector signs in with GitHub; reconnect it instead');
  if (
    row.authKind === 'composio' &&
    (patch.token !== undefined ||
      patch.headers !== undefined ||
      patch.options !== undefined ||
      patch.url !== undefined)
  )
    throw new HttpError(400, 'this connector is managed by Composio; reconnect it instead');
  let target: ConnectorTarget | null = null;
  let stdioPatch: { command: string; args: string[] } | null = null;
  let stdioEnvPatch: ReturnType<typeof sealStdioEnv> | null = null;
  let dropTokens = false;
  const entry = row.catalogId === null ? undefined : mcpCatalogEntry(row.catalogId);
  if (oauth && (patch.token !== undefined || patch.headers !== undefined))
    throw new HttpError(400, 'this connector signs in with the browser; reconnect it instead');
  if (entry) {
    if (patch.url !== undefined || patch.headers !== undefined)
      throw new HttpError(
        400,
        'a catalog connector takes a token and options, not a url or headers',
      );
    if (patch.token !== undefined || patch.options !== undefined) {
      const current = catalogState(entry, row, openHeaders(deps, row));
      const options = patch.options ?? current.options;
      target = catalogTarget(
        entry,
        patch.token ?? current.token,
        oauth ? { ...entry.oauthOptions, ...options } : options,
        oauth,
      );
    }
  } else if (oauth) {
    if (patch.options !== undefined)
      throw new HttpError(400, 'a custom connector takes a url, not options');
    if (patch.url !== undefined) {
      target = { url: patch.url, headers: {} };
      dropTokens = row.url === null || new URL(patch.url).origin !== new URL(row.url).origin;
    }
  } else if (row.transport === 'stdio') {
    if (patch.command !== undefined || patch.args !== undefined) {
      const nextCommand = patch.command ?? row.command ?? '';
      const nextArgs = patch.args ?? row.args ?? [];
      stdioPatch = assertSafeStdioCommand(nextCommand, nextArgs);
    }
    if (patch.env !== undefined || patch.keepEnvKeys !== undefined) {
      const nextEnv: Record<string, string> = {};
      if (patch.keepEnvKeys !== undefined && patch.keepEnvKeys.length > 0) {
        const existing = openStdioEnv(deps, row);
        for (const key of patch.keepEnvKeys) {
          if (Object.hasOwn(existing, key)) {
            const value = existing[key];
            if (value !== undefined) nextEnv[key] = value;
          }
        }
      }
      if (patch.env !== undefined) {
        Object.assign(nextEnv, patch.env);
      }
      stdioEnvPatch = sealStdioEnv(deps, nextEnv);
    }
  } else {
    if (patch.token !== undefined || patch.options !== undefined)
      throw new HttpError(
        400,
        'a custom connector takes a url and headers, not a token or options',
      );
    if (patch.url !== undefined || patch.headers !== undefined) {
      const url = patch.url ?? row.url;
      if (url === null) throw new HttpError(400, 'this connector has no url');
      if (
        new URL(url).origin !== (row.url === null ? '' : new URL(row.url).origin) &&
        patch.headers === undefined
      )
        throw new HttpError(400, 'a new origin needs its headers again');
      target = { url, headers: patch.headers ?? openHeaders(deps, row) };
    }
  }
  if (target !== null) {
    assertAllowedMcpConnectorUrl(target.url);
  }
  const targetChanged = target !== null || stdioPatch !== null || stdioEnvPatch !== null;
  deps.db
    .update(mcpConnector)
    .set({
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(stdioPatch !== null
        ? { command: stdioPatch.command, args: stdioPatch.args, iconUrl: null }
        : {}),
      ...(stdioEnvPatch !== null ? stdioEnvPatch : {}),
      ...(stdioPatch !== null || stdioEnvPatch !== null ? { machineAvailability: null } : {}),
      ...(target !== null
        ? {
            url: target.url,
            ...sealHeaders(deps, target.headers),
            ...(oauth ? {} : { authKind: staticAuthKind(target.headers) }),
          }
        : {}),
      ...(targetChanged ? UNCHECKED : {}),
      ...(dropTokens
        ? { oauthMeta: null, oauthCipher: null, authRevision: row.authRevision + 1 }
        : {}),
      updatedAt: Math.max(nowMs(), row.updatedAt + 1),
    })
    .where(eq(mcpConnector.id, row.id))
    .run();
  return {
    record: toConnectorRecord(deps, connectorRow(deps, teamId, id)),
    targetChanged,
  };
}

export function deleteMcpConnector(deps: McpConnectorDeps, teamId: string, id: string): boolean {
  return (
    deps.db
      .delete(mcpConnector)
      .where(and(eq(mcpConnector.id, id), eq(mcpConnector.teamId, teamId)))
      .run().changes > 0
  );
}
