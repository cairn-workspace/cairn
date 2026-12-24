import { createHash } from 'node:crypto';
import {
  builtinMcpConflictKind,
  type DetectedMcpEntry,
  type LocalMcpEntry,
  type MachineDiscoveredMcp,
  publicUrl,
  type SecretBox,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, mcpConnector } from '../../db/schema/machines.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { normalizeLocalSlug } from './local-slug.js';
import { assertSafeStdioCommand } from './mcp-paste-parser.js';

export interface LocalMcpDeps {
  readonly db: Db;
  readonly box: SecretBox;
}

type Launch = { command: string; args: string[] };

function portableLaunch(entry: Pick<DetectedMcpEntry, 'command' | 'args'>): Launch | null {
  try {
    return assertSafeStdioCommand(entry.command ?? '', entry.args ?? []);
  } catch {
    return null;
  }
}

function identityOf(entry: DetectedMcpEntry): string {
  const launch = entry.transport === 'stdio' ? portableLaunch(entry) : null;
  const shape =
    entry.transport === 'http'
      ? ['http', entry.url]
      : ['stdio', launch?.command ?? entry.command, launch?.args ?? entry.args ?? []];
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 24);
}

export function storeDetectedMcp(
  deps: LocalMcpDeps,
  machineRef: { readonly id: string; readonly teamId: string },
  found: readonly MachineDiscoveredMcp[],
): void {
  const entries: DetectedMcpEntry[] = found
    .filter((item) => (item.transport === 'stdio' ? !!item.command : !!item.url))
    .filter((item) => builtinMcpConflictKind(item) !== 'desktop_cua')
    .map((item) => {
      const secrets = item.transport === 'stdio' ? (item.env ?? {}) : (item.headers ?? {});
      const secretNames = Object.keys(secrets);
      return {
        harness: item.harness,
        name: item.name,
        transport: item.transport,
        command: item.transport === 'stdio' ? (item.command ?? null) : null,
        args: item.transport === 'stdio' ? (item.args ?? []) : null,
        url: item.transport === 'http' ? (item.url ?? null) : null,
        secretNames,
        valuesCipher: secretNames.length > 0 ? deps.box.seal(JSON.stringify(secrets)) : null,
      };
    });
  deps.db
    .update(machine)
    .set({ detectedMcp: entries })
    .where(and(eq(machine.id, machineRef.id), eq(machine.teamId, machineRef.teamId)))
    .run();
}

interface Detected {
  readonly key: string;
  readonly entry: DetectedMcpEntry;
  readonly machineId: string;
}

function detectedForTeam(deps: LocalMcpDeps, teamId: string): Detected[] {
  const machines = deps.db
    .select({ id: machine.id, detectedMcp: machine.detectedMcp })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all();
  return machines.flatMap((row) =>
    (row.detectedMcp ?? []).map((entry) => ({ key: identityOf(entry), entry, machineId: row.id })),
  );
}

function addedMatchers(deps: LocalMcpDeps, teamId: string): (entry: DetectedMcpEntry) => boolean {
  const rows = deps.db
    .select({
      slug: mcpConnector.slug,
      transport: mcpConnector.transport,
      command: mcpConnector.command,
      args: mcpConnector.args,
      url: mcpConnector.url,
    })
    .from(mcpConnector)
    .where(eq(mcpConnector.teamId, teamId))
    .all();
  const slugs = new Set(rows.map((row) => row.slug));
  const shapes = new Set(
    rows.map((row) =>
      row.transport === 'http'
        ? JSON.stringify(['http', row.url])
        : JSON.stringify([
            'stdio',
            portableLaunch(row)?.command ?? row.command,
            portableLaunch(row)?.args ?? row.args ?? [],
          ]),
    ),
  );
  return (entry) => {
    const launch = entry.transport === 'stdio' ? portableLaunch(entry) : null;
    const shape =
      entry.transport === 'http'
        ? JSON.stringify(['http', entry.url])
        : JSON.stringify([
            'stdio',
            launch?.command ?? entry.command,
            launch?.args ?? entry.args ?? [],
          ]);
    return slugs.has(normalizeLocalSlug(entry.name)) || shapes.has(shape);
  };
}

export function localMcpEntries(deps: LocalMcpDeps, teamId: string): LocalMcpEntry[] {
  const isAdded = addedMatchers(deps, teamId);
  const byKey = new Map<string, LocalMcpEntry>();
  for (const { key, entry, machineId } of detectedForTeam(deps, teamId)) {
    if (builtinMcpConflictKind(entry) === 'desktop_cua') continue;
    if (isAdded(entry)) continue;
    const source = { machineId, harness: entry.harness };
    const seen = byKey.get(key);
    if (seen !== undefined) {
      if (!seen.sources.some((s) => s.machineId === machineId && s.harness === entry.harness))
        seen.sources.push(source);
      continue;
    }
    byKey.set(key, {
      key,
      name: entry.name,
      transport: entry.transport,
      command: entry.command,
      args: entry.args,
      url: entry.url === null ? null : publicUrl(entry.url),
      envKeys: entry.secretNames,
      sources: [source],
      importable: entry.transport === 'http' || portableLaunch(entry) !== null,
    });
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function importLocalMcp(deps: LocalMcpDeps, teamId: string, key: string): string {
  const isAdded = addedMatchers(deps, teamId);
  const found = detectedForTeam(deps, teamId).find(
    (item) =>
      item.key === key &&
      builtinMcpConflictKind(item.entry) !== 'desktop_cua' &&
      !isAdded(item.entry),
  );
  if (found === undefined) throw notFound('local MCP entry');
  const { entry, machineId } = found;
  const launch = entry.transport === 'stdio' ? portableLaunch(entry) : null;
  if (entry.transport === 'stdio' && launch === null)
    throw new HttpError(400, `stdio command "${entry.command ?? ''}" is not an allowed launcher`);
  const now = nowMs();
  const id = newRecordId();
  deps.db
    .insert(mcpConnector)
    .values({
      id,
      teamId,
      slug: normalizeLocalSlug(entry.name),
      label: entry.name,
      catalogId: null,
      transport: entry.transport,
      url: entry.url,
      command: launch?.command ?? null,
      args: launch?.args ?? null,
      origin: 'local',
      sourceHarness: entry.harness,
      sourceMachineId: machineId,
      machineAvailability: null,
      headerNames: entry.secretNames,
      valuesCipher: entry.valuesCipher,
      authKind: entry.transport === 'http' && entry.secretNames.length > 0 ? 'static' : 'none',
      status: 'unchecked',
      statusReason: null,
      toolCount: null,
      checkedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}
