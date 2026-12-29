import { createHash } from 'node:crypto';
import { builtinMcpConflictKind, type DetectedMcpEntry } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { machine, mcpConnector } from '../src/db/schema/machines.js';
import { HttpError, notFound } from '../src/lib/errors.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { normalizeLocalSlug } from '../src/services/integrations/local-slug.js';
import type { LocalMcpDeps } from '../src/services/integrations/mcp-local.js';
import { assertSafeStdioCommand } from '../src/services/integrations/mcp-paste-shell.js';

function portableLaunch(entry: Pick<DetectedMcpEntry, 'command' | 'args'>) {
  try {
    return assertSafeStdioCommand(entry.command ?? '', entry.args ?? []);
  } catch {
    return null;
  }
}

function entryKey(entry: DetectedMcpEntry): string {
  const launch = entry.transport === 'stdio' ? portableLaunch(entry) : null;
  const shape =
    entry.transport === 'http'
      ? ['http', entry.url]
      : ['stdio', launch?.command ?? entry.command, launch?.args ?? entry.args ?? []];
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 24);
}

export function importLocalMcp(deps: LocalMcpDeps, teamId: string, key: string): string {
  const rows = deps.db
    .select({ id: machine.id, detectedMcp: machine.detectedMcp })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all();
  let found: { machineId: string; entry: DetectedMcpEntry } | undefined;
  for (const row of rows) {
    for (const entry of row.detectedMcp ?? []) {
      if (builtinMcpConflictKind(entry) === 'desktop_cua') continue;
      if (entryKey(entry) === key) {
        found = { machineId: row.id, entry };
        break;
      }
    }
    if (found) break;
  }
  if (found === undefined) throw notFound('local MCP entry');
  const { entry, machineId } = found;
  let launch: { command: string; args: string[] } | null = null;
  if (entry.transport === 'stdio') {
    try {
      launch = assertSafeStdioCommand(entry.command ?? '', entry.args ?? []);
    } catch {
      throw new HttpError(400, `stdio command "${entry.command ?? ''}" is not an allowed launcher`);
    }
  }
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
