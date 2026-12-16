import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type {
  MachineSyncDesiredMcp,
  MachineSyncDesiredSkill,
  MachineSyncPayload,
  MachineSyncResponse,
  MachineSyncSkillFile,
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
import { gitBlobSha, skillContentHash } from './skill-source-store.js';
import { hashSkillDir, listSkillFiles, readSkillFile, scanLocalSkills } from './skills.js';

export interface SkillsSyncDeps {
  db: Db;
  box: SecretBox;
  skillsDir: string;
}

export interface SyncMachineRef {
  id: string;
  teamId: string;
}

const MAX_SYNC_SKILL_FILES = 100;
const MAX_SYNC_SKILL_FILE_BYTES = 262_144;
const MAX_SYNC_SKILL_PATH_CHARS = 300;

function normalizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || `local-${newRecordId().slice(0, 8)}`;
}

export function machineAllowed(
  machineIds: string[] | null | undefined,
  machineId: string,
): boolean {
  if (!machineIds || machineIds.length === 0) return true;
  return machineIds.includes(machineId);
}

function isIgnoredSkillPath(relPath: string): boolean {
  return relPath === '.git' || relPath.startsWith('.git/') || relPath.includes('/.git/');
}

function isSafeSkillRelPath(relPath: string): boolean {
  if (
    relPath === '' ||
    relPath.length > MAX_SYNC_SKILL_PATH_CHARS ||
    relPath.startsWith('/') ||
    relPath.includes('\\') ||
    relPath.includes('\0') ||
    isIgnoredSkillPath(relPath)
  ) {
    return false;
  }
  return !relPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

function skillDirUpdatedAtMs(skillDir: string, relPaths: readonly string[]): number {
  let maxMtime = 0;
  try {
    maxMtime = Math.max(maxMtime, statSync(skillDir).mtimeMs);
  } catch {}
  for (const relPath of relPaths) {
    try {
      const mtime = statSync(join(skillDir, relPath)).mtimeMs;
      if (mtime > maxMtime) maxMtime = mtime;
    } catch {}
  }
  return Math.max(0, Math.floor(maxMtime));
}

function readBundleSkillFiles(skillDir: string): {
  files: MachineSyncSkillFile[];
  updatedAt: number;
} {
  const allPaths = listSkillFiles(skillDir).filter((p) => !isIgnoredSkillPath(p));
  const ordered = allPaths.includes('SKILL.md')
    ? ['SKILL.md', ...allPaths.filter((p) => p !== 'SKILL.md')]
    : allPaths;
  const files: MachineSyncSkillFile[] = [];
  for (const relPath of ordered) {
    if (files.length >= MAX_SYNC_SKILL_FILES) break;
    if (relPath.length > MAX_SYNC_SKILL_PATH_CHARS) continue;
    let fileContent: string | null = null;
    try {
      fileContent = readSkillFile(skillDir, relPath);
    } catch {
      continue;
    }
    if (fileContent === null) continue;
    if (
      Buffer.byteLength(fileContent, 'utf8') > MAX_SYNC_SKILL_FILE_BYTES ||
      fileContent.length > MAX_SYNC_SKILL_FILE_BYTES ||
      fileContent.includes('\0')
    ) {
      continue;
    }
    files.push({ path: relPath, content: fileContent });
  }
  return {
    files,
    updatedAt: skillDirUpdatedAtMs(skillDir, allPaths),
  };
}

function writeSafeSkillFile(skillDir: string, relPath: string, content: string): string | null {
  if (!isSafeSkillRelPath(relPath)) return null;
  const root = resolve(skillDir);
  const target = resolve(root, relPath);
  if (target === root || !target.startsWith(root + sep)) return null;
  let cur = root;
  const segments = relPath.split('/');
  for (const seg of segments.slice(0, -1)) {
    cur = join(cur, seg);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch {}
  }
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {}
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
  return target;
}

function applySkillTimestamp(
  skillDir: string,
  relPaths: readonly string[],
  updatedAt: number,
): void {
  const ts = new Date(updatedAt);
  const dirs = new Set<string>([resolve(skillDir)]);
  for (const relPath of relPaths) {
    const target = resolve(skillDir, relPath);
    if (!target.startsWith(resolve(skillDir) + sep)) continue;
    try {
      utimesSync(target, ts, ts);
    } catch {}
    let parent = dirname(target);
    while (parent.startsWith(resolve(skillDir) + sep)) {
      dirs.add(parent);
      parent = dirname(parent);
    }
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      utimesSync(dir, ts, ts);
    } catch {}
  }
}

function pruneStaleSkillFiles(skillDir: string, keepPaths: ReadonlySet<string>): void {
  const existing = listSkillFiles(skillDir).filter((p) => !isIgnoredSkillPath(p));
  for (const relPath of existing) {
    if (keepPaths.has(relPath)) continue;
    const target = resolve(skillDir, relPath);
    if (!target.startsWith(resolve(skillDir) + sep)) continue;
    try {
      rmSync(target, { force: true });
    } catch {}
  }
  const removeEmptyDirs = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === '.git') continue;
      const full = join(dir, name);
      try {
        if (lstatSync(full).isDirectory()) {
          removeEmptyDirs(full);
          if (readdirSync(full).length === 0) rmSync(full, { recursive: true, force: true });
        }
      } catch {}
    }
  };
  removeEmptyDirs(skillDir);
}

export function computeSyncRevision(deps: SkillsSyncDeps, teamId: string): string {
  const hash = createHash('sha256');
  const localSkills = scanLocalSkills(deps.skillsDir);
  const stateRows = deps.db.select().from(skillState).all();
  const stateById = new Map(stateRows.map((r) => [r.skillId, r]));
  for (const sk of localSkills.sort((a, b) => a.id.localeCompare(b.id))) {
    const st = stateById.get(sk.id) ?? stateById.get(sk.dirName);
    if (st?.archivedAt) continue;
    const dirHash = hashSkillDir(sk.dir);
    hash.update(
      `skill:${sk.id}:${st?.enabled ?? true}:${JSON.stringify(st?.machineIds ?? null)}:${dirHash}:`,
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
      `mcp:${c.id}:${c.enabled}:${c.scope}:${c.projectId ?? ''}:${c.label}:${c.authKind}:${JSON.stringify(c.machineIds ?? null)}:${c.updatedAt}:`,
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
    const { files, updatedAt } = readBundleSkillFiles(sk.dir);
    skills.push({
      id: sk.id,
      slug: sk.dirName,
      name: sk.name,
      description: sk.description ?? null,
      content,
      files,
      updatedAt,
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
    const oauthProxied = row.authKind === 'oauth' || row.authKind === 'github-app';
    const env = row.transport === 'stdio' ? openStdioEnv(deps, row) : undefined;
    const headers =
      row.transport === 'http' && !oauthProxied
        ? openConnectorHeaders(
            { db: deps.db, box: deps.box } as Parameters<typeof openConnectorHeaders>[0],
            row,
          )
        : undefined;
    const originalName =
      row.label !== row.slug && row.label.length > 0 ? row.label.slice(0, 128) : null;
    mcpServers.push({
      id: row.id,
      slug: row.slug,
      label: row.label,
      originalName,
      transport: row.transport,
      url: row.url ?? null,
      command: row.command ?? null,
      args: row.args ?? null,
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      oauthProxied,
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
    const skillsRoot = resolve(deps.skillsDir);
    mkdirSync(skillsRoot, { recursive: true });
    const stateRows = deps.db.select().from(skillState).all();
    const stateById = new Map(stateRows.map((r) => [r.skillId, r]));
    const localSkills = scanLocalSkills(skillsRoot);
    const localBySlug = new Map(localSkills.map((s) => [s.dirName, s]));

    for (const item of payload.discoveredSkills) {
      const slug = normalizeSlug(item.slug);
      const skillDir = resolve(skillsRoot, slug);
      if (skillDir === skillsRoot || !skillDir.startsWith(skillsRoot + sep)) continue;

      const incomingByPath = new Map<string, string>();
      if (item.files && item.files.length > 0) {
        for (const f of item.files) {
          if (incomingByPath.size >= MAX_SYNC_SKILL_FILES) break;
          if (!isSafeSkillRelPath(f.path)) continue;
          if (
            Buffer.byteLength(f.content, 'utf8') > MAX_SYNC_SKILL_FILE_BYTES ||
            f.content.length > MAX_SYNC_SKILL_FILE_BYTES ||
            f.content.includes('\0')
          ) {
            continue;
          }
          incomingByPath.set(f.path, f.content);
        }
      }
      if (!incomingByPath.has('SKILL.md')) {
        incomingByPath.set('SKILL.md', item.content);
      }
      const incomingFiles = [...incomingByPath.entries()].map(([path, content]) => ({
        path,
        content,
      }));
      const entryContent = incomingByPath.get('SKILL.md') ?? item.content;
      const nextSkillId = parseSkillFrontmatter(entryContent).name ?? slug;
      const prevSkill = localBySlug.get(slug);
      const existingState =
        (prevSkill ? stateById.get(prevSkill.id) : undefined) ??
        stateById.get(nextSkillId) ??
        stateById.get(slug);
      if (existingState?.archivedAt != null || existingState?.locked === true) continue;

      const alreadyExists = existsSync(join(skillDir, 'SKILL.md'));
      if (!alreadyExists) {
        mkdirSync(skillDir, { recursive: true });
        const writtenPaths: string[] = [];
        for (const f of incomingFiles) {
          if (writeSafeSkillFile(skillDir, f.path, f.content) !== null) {
            writtenPaths.push(f.path);
          }
        }
        if (item.updatedAt !== undefined) {
          applySkillTimestamp(skillDir, writtenPaths, item.updatedAt);
        }
        const insertedState = {
          skillId: nextSkillId,
          useCount: 0,
          lastUsedAt: null,
          locked: false,
          trackedSince: now,
          archivedAt: null,
          archivedDir: null,
          enabled: true,
          origin: 'local' as const,
          sourceHarness: item.harness,
          sourceMachineId: machine.id,
          machineIds: null,
        };
        deps.db.insert(skillState).values(insertedState).onConflictDoNothing().run();
        stateById.set(nextSkillId, insertedState);
        continue;
      }

      const currentFiles = listSkillFiles(skillDir).filter((p) => !isIgnoredSkillPath(p));
      const currentHash = hashSkillDir(skillDir);
      const incomingHash = skillContentHash(
        incomingFiles.map((f) => ({
          path: f.path,
          blobSha: gitBlobSha(Buffer.from(f.content, 'utf8')),
        })),
      );
      if (currentHash === incomingHash) continue;

      const serverUpdatedAt = skillDirUpdatedAtMs(skillDir, currentFiles);
      const isNewer = item.updatedAt !== undefined && item.updatedAt > serverUpdatedAt;
      const dirMissingAncillary =
        currentFiles.every((f) => f === 'SKILL.md') &&
        incomingFiles.some((f) => f.path !== 'SKILL.md');
      if (!isNewer && !dirMissingAncillary) continue;

      if (isNewer) {
        const writtenPaths: string[] = [];
        for (const f of incomingFiles) {
          if (writeSafeSkillFile(skillDir, f.path, f.content) !== null) {
            writtenPaths.push(f.path);
          }
        }
        pruneStaleSkillFiles(skillDir, new Set(writtenPaths));
        if (item.updatedAt !== undefined) {
          applySkillTimestamp(skillDir, writtenPaths, item.updatedAt);
        }
        if (existingState) {
          const canRenameState =
            existingState.skillId !== nextSkillId && !stateById.has(nextSkillId);
          const targetSkillId = canRenameState ? nextSkillId : existingState.skillId;
          deps.db
            .update(skillState)
            .set({
              skillId: targetSkillId,
              sourceHarness: item.harness,
              sourceMachineId: machine.id,
            })
            .where(eq(skillState.skillId, existingState.skillId))
            .run();
          const nextState = {
            ...existingState,
            skillId: targetSkillId,
            sourceHarness: item.harness,
            sourceMachineId: machine.id,
          };
          if (canRenameState) stateById.delete(existingState.skillId);
          stateById.set(targetSkillId, nextState);
        } else {
          const insertedState = {
            skillId: nextSkillId,
            useCount: 0,
            lastUsedAt: null,
            locked: false,
            trackedSince: now,
            archivedAt: null,
            archivedDir: null,
            enabled: true,
            origin: 'local' as const,
            sourceHarness: item.harness,
            sourceMachineId: machine.id,
            machineIds: null,
          };
          deps.db.insert(skillState).values(insertedState).onConflictDoNothing().run();
          stateById.set(nextSkillId, insertedState);
        }
      } else {
        const currentSet = new Set(currentFiles);
        const writtenPaths: string[] = [];
        for (const f of incomingFiles) {
          if (f.path === 'SKILL.md' || currentSet.has(f.path)) continue;
          if (writeSafeSkillFile(skillDir, f.path, f.content) !== null) {
            writtenPaths.push(f.path);
          }
        }
        if (item.updatedAt === undefined || item.updatedAt >= serverUpdatedAt) {
          if (writeSafeSkillFile(skillDir, 'SKILL.md', entryContent) !== null) {
            writtenPaths.push('SKILL.md');
          }
        }
        const backfillTs =
          item.updatedAt !== undefined && item.updatedAt > serverUpdatedAt
            ? item.updatedAt
            : serverUpdatedAt;
        if (backfillTs > 0) {
          applySkillTimestamp(skillDir, ['SKILL.md', ...writtenPaths], backfillTs);
        }
        if (!existingState) {
          const insertedState = {
            skillId: nextSkillId,
            useCount: 0,
            lastUsedAt: null,
            locked: false,
            trackedSince: now,
            archivedAt: null,
            archivedDir: null,
            enabled: true,
            origin: 'local' as const,
            sourceHarness: item.harness,
            sourceMachineId: machine.id,
            machineIds: null,
          };
          deps.db.insert(skillState).values(insertedState).onConflictDoNothing().run();
          stateById.set(nextSkillId, insertedState);
        }
      }
    }
  }

  if (payload.discoveredMcpServers && payload.discoveredMcpServers.length > 0) {
    const existingRows = deps.db
      .select({
        id: mcpConnector.id,
        slug: mcpConnector.slug,
        label: mcpConnector.label,
        origin: mcpConnector.origin,
      })
      .from(mcpConnector)
      .where(eq(mcpConnector.teamId, machine.teamId))
      .all();
    const existingBySlug = new Map(existingRows.map((r) => [r.slug, r]));

    for (const item of payload.discoveredMcpServers) {
      const slug = normalizeSlug(item.name);
      const existingRow = existingBySlug.get(slug);
      if (existingRow) {
        if (
          existingRow.origin === 'local' &&
          existingRow.label === existingRow.slug &&
          item.name !== slug
        ) {
          deps.db
            .update(mcpConnector)
            .set({ label: item.name, updatedAt: now })
            .where(eq(mcpConnector.id, existingRow.id))
            .run();
          existingBySlug.set(slug, { ...existingRow, label: item.name });
        }
        continue;
      }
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

      const id = newRecordId();
      deps.db
        .insert(mcpConnector)
        .values({
          id,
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
      existingBySlug.set(slug, { id, slug, label: item.name, origin: 'local' });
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
