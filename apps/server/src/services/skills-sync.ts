import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  MachineSyncDesiredMcp,
  MachineSyncDesiredSkill,
  MachineSyncPayload,
  MachineSyncResponse,
} from '@cairn/shared';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { mcpConnector, skillState } from '../db/schema/machines.js';
export interface SecretBox {
  seal(plaintext: string): string;
  open(ciphertext: string): string;
}

import { newRecordId, nowMs } from '../lib/ids.js';
import { assertSafeStdioCommand } from './mcp-paste-parser.js';
import { openConnectorHeaders, openStdioEnv } from './mcp-servers.js';
import { readSkillFile, scanLocalSkills } from './skills.js';

export interface SkillsSyncDeps {
  db: Db;
  box: SecretBox;
  skillsDir: string;
}

export interface SyncMachineRef {
  id: string;
  teamId: string;
}

function normalizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || `local-${newRecordId().slice(0, 8)}`;
}

function machineAllowed(machineIds: string[] | null | undefined, machineId: string): boolean {
  if (!machineIds || machineIds.length === 0) return true;
  return machineIds.includes(machineId);
}

export function computeSyncRevision(deps: SkillsSyncDeps, teamId: string): string {
  const hash = createHash('sha256');
  const localSkills = scanLocalSkills(deps.skillsDir);
  const stateRows = deps.db.select().from(skillState).all();
  const stateById = new Map(stateRows.map((r) => [r.skillId, r]));
  for (const sk of localSkills.sort((a, b) => a.id.localeCompare(b.id))) {
    const st = stateById.get(sk.id) ?? stateById.get(sk.dirName);
    if (st?.archivedAt) continue;
    const content = readSkillFile(sk.dir, 'SKILL.md') ?? '';
    hash.update(
      `skill:${sk.id}:${st?.enabled ?? true}:${JSON.stringify(st?.machineIds ?? null)}:${content.length}:`,
    );
  }
  const connectors = deps.db
    .select()
    .from(mcpConnector)
    .where(eq(mcpConnector.teamId, teamId))
    .all()
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const c of connectors) {
    hash.update(
      `mcp:${c.id}:${c.enabled}:${c.scope}:${c.projectId ?? ''}:${JSON.stringify(c.machineIds ?? null)}:${c.updatedAt}:`,
    );
  }
  return hash.digest('hex').slice(0, 24);
}

export function buildMachineSyncBundle(
  deps: SkillsSyncDeps,
  machine: SyncMachineRef,
): MachineSyncResponse {
  const stateRows = deps.db.select().from(skillState).all();
  const stateById = new Map(stateRows.map((r) => [r.skillId, r]));
  const localSkills = scanLocalSkills(deps.skillsDir);
  const skills: MachineSyncDesiredSkill[] = [];

  for (const sk of localSkills) {
    const st = stateById.get(sk.id) ?? stateById.get(sk.dirName);
    if (st?.archivedAt) continue;
    const enabled = st?.enabled ?? true;
    const machineIds = st?.machineIds ?? null;
    if (!machineAllowed(machineIds, machine.id)) continue;
    const content = readSkillFile(sk.dir, 'SKILL.md') ?? '';
    skills.push({
      id: sk.id,
      slug: sk.dirName,
      name: sk.name,
      description: sk.description ?? null,
      content,
      enabled,
      machineIds,
    });
  }

  const connectors = deps.db
    .select()
    .from(mcpConnector)
    .where(eq(mcpConnector.teamId, machine.teamId))
    .all();

  const mcpServers: MachineSyncDesiredMcp[] = [];
  for (const row of connectors) {
    if (!machineAllowed(row.machineIds, machine.id)) continue;
    const env = row.transport === 'stdio' ? openStdioEnv(deps, row) : undefined;
    const headers =
      row.transport === 'http'
        ? openConnectorHeaders(
            { db: deps.db, box: deps.box } as Parameters<typeof openConnectorHeaders>[0],
            row,
          )
        : undefined;
    mcpServers.push({
      id: row.id,
      slug: row.slug,
      label: row.label,
      transport: row.transport,
      url: row.url ?? null,
      command: row.command ?? null,
      args: row.args ?? null,
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      scope: row.scope,
      projectId: row.projectId ?? null,
      enabled: row.enabled,
      machineIds: row.machineIds ?? null,
    });
  }

  return {
    syncRevision: computeSyncRevision(deps, machine.teamId),
    skills,
    mcpServers,
  };
}

export function ingestMachineSyncReport(
  deps: SkillsSyncDeps,
  machine: SyncMachineRef,
  payload: MachineSyncPayload,
): MachineSyncResponse {
  const now = nowMs();

  if (payload.discoveredSkills && payload.discoveredSkills.length > 0) {
    const existing = new Set(scanLocalSkills(deps.skillsDir).flatMap((s) => [s.id, s.dirName]));
    mkdirSync(deps.skillsDir, { recursive: true });
    for (const item of payload.discoveredSkills) {
      const slug = normalizeSlug(item.slug);
      if (existing.has(slug)) continue;
      const skillDir = resolve(deps.skillsDir, slug);
      if (!skillDir.startsWith(resolve(deps.skillsDir))) continue;
      if (existsSync(join(skillDir, 'SKILL.md'))) continue;
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), item.content, 'utf8');
      existing.add(slug);
      deps.db
        .insert(skillState)
        .values({
          skillId: parseSkillFrontmatter(item.content).name ?? slug,
          useCount: 0,
          lastUsedAt: null,
          locked: false,
          trackedSince: now,
          archivedAt: null,
          archivedDir: null,
          enabled: true,
          origin: 'local',
          sourceHarness: item.harness,
          sourceMachineId: machine.id,
          machineIds: null,
        })
        .onConflictDoNothing()
        .run();
    }
  }

  if (payload.discoveredMcpServers && payload.discoveredMcpServers.length > 0) {
    const existingRows = deps.db
      .select({ slug: mcpConnector.slug })
      .from(mcpConnector)
      .where(eq(mcpConnector.teamId, machine.teamId))
      .all();
    const existingSlugs = new Set(existingRows.map((r) => r.slug));

    for (const item of payload.discoveredMcpServers) {
      const slug = normalizeSlug(item.name);
      if (existingSlugs.has(slug)) continue;
      if (item.transport === 'stdio' && !item.command) continue;
      if (item.transport === 'http' && !item.url) continue;
      const secretObj = item.transport === 'stdio' ? (item.env ?? {}) : (item.headers ?? {});
      const headerNames = Object.keys(secretObj);
      const valuesCipher = headerNames.length > 0 ? deps.box.seal(JSON.stringify(secretObj)) : null;
      let mcpEnabled = true;
      let mcpStatus: 'unchecked' | 'error' = 'unchecked';
      let statusReason: string | null = null;
      if (item.transport === 'stdio') {
        try {
          assertSafeStdioCommand(item.command ?? '', item.args ?? []);
        } catch (err) {
          mcpEnabled = false;
          mcpStatus = 'error';
          statusReason = err instanceof Error ? err.message : String(err);
        }
      }

      deps.db
        .insert(mcpConnector)
        .values({
          id: newRecordId(),
          teamId: machine.teamId,
          slug,
          label: item.name,
          catalogId: null,
          transport: item.transport,
          url: item.transport === 'http' ? (item.url ?? null) : null,
          command: item.transport === 'stdio' ? (item.command ?? null) : null,
          args: item.transport === 'stdio' ? (item.args ?? []) : null,
          scope: item.scope ?? 'global',
          projectId: null,
          enabled: mcpEnabled,
          machineIds: null,
          origin: 'local',
          sourceHarness: item.harness,
          sourceMachineId: machine.id,
          machineAvailability: null,
          headerNames,
          valuesCipher,
          authKind: item.transport === 'http' && headerNames.length > 0 ? 'static' : 'none',
          status: mcpStatus,
          statusReason,
          toolCount: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .run();
      existingSlugs.add(slug);
    }
  }

  if (payload.availability && payload.availability.length > 0) {
    for (const report of payload.availability) {
      const row = deps.db
        .select()
        .from(mcpConnector)
        .where(
          and(eq(mcpConnector.id, report.connectorId), eq(mcpConnector.teamId, machine.teamId)),
        )
        .get();
      if (!row) continue;
      const nextAvailability = {
        ...(row.machineAvailability ?? {}),
        [machine.id]: {
          available: report.available,
          reason: report.reason ?? null,
          checkedAt: now,
        },
      };
      deps.db
        .update(mcpConnector)
        .set({
          machineAvailability: nextAvailability,
          updatedAt: Math.max(now, row.updatedAt + 1),
        })
        .where(eq(mcpConnector.id, row.id))
        .run();
    }
  }

  return buildMachineSyncBundle(deps, machine);
}
