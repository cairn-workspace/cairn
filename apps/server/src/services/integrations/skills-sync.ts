import { createHash } from 'node:crypto';
import {
  chmodSync,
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
  GlobalInstructionConflict,
  MachineDesiredGlobalInstructions,
  MachineGlobalInstructionsReport,
  MachineSyncDesiredMcp,
  MachineSyncDesiredSkill,
  MachineSyncPayload,
  MachineSyncResponse,
  MachineSyncSkillFile,
  ResolveGlobalInstructionsConflictBody,
  TeamGlobalInstructionsRecord,
} from '@cairn/shared';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  machine,
  mcpConnector,
  skillState,
  teamGlobalInstructions,
} from '../../db/schema/machines.js';
export interface SecretBox {
  seal(plaintext: string): string;
  open(ciphertext: string): string;
}

import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import { assertSafeStdioCommand } from './mcp-paste-parser.js';
import { openConnectorHeaders, openStdioEnv } from './mcp-servers.js';
import { gitBlobSha, skillContentHash } from './skill-source-store.js';
import {
  hashSkillDirForSync,
  invalidateSkillHashCache,
  invalidateSkillScanCache,
  listSkillFiles,
  readSkillFile,
  scanLocalSkills,
  scanLocalSkillsWithMeta,
} from './skills.js';

export interface SkillsSyncDeps {
  db: Db;
  box: SecretBox;
  skillsDir: string;
}

export interface SyncMachineRef {
  id: string;
  teamId: string;
  name?: string;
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

function isExecutableFile(fullPath: string): boolean {
  if (process.platform === 'win32') return false;
  try {
    return (statSync(fullPath).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function executablePathsKey(files: ReadonlyArray<{ path: string; executable?: boolean }>): string {
  return files
    .filter((f) => f.executable === true)
    .map((f) => f.path)
    .sort()
    .join('\0');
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
    const executable = isExecutableFile(join(skillDir, relPath));
    files.push(
      executable
        ? { path: relPath, content: fileContent, executable: true }
        : { path: relPath, content: fileContent },
    );
  }
  return {
    files,
    updatedAt: skillDirUpdatedAtMs(skillDir, allPaths),
  };
}

function writeSafeSkillFile(
  skillDir: string,
  relPath: string,
  content: string,
  executable?: boolean,
): string | null {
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
  if (process.platform !== 'win32') {
    try {
      chmodSync(target, executable ? 0o755 : 0o644);
    } catch {}
  }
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
  const localSkills = scanLocalSkillsWithMeta(deps.skillsDir);
  const stateRows = deps.db.select().from(skillState).all();
  const stateById = new Map(stateRows.map((r) => [r.skillId, r]));
  for (const sk of localSkills) {
    const st = stateById.get(sk.id) ?? stateById.get(sk.dirName);
    if (st?.archivedAt) continue;
    if (sk.entryTooLarge) readSkillFile(sk.dir, 'SKILL.md');
    const { digest: dirHash, execKey } = hashSkillDirForSync(sk.dir);
    hash.update(
      `skill:${sk.id}:${st?.enabled ?? true}:${JSON.stringify(st?.machineIds ?? null)}:${sk.entryContentLength}:${dirHash}:${execKey}:`,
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
  const giRow = deps.db
    .select()
    .from(teamGlobalInstructions)
    .where(eq(teamGlobalInstructions.teamId, teamId))
    .get();
  if (giRow) {
    hash.update(
      `gi:${giRow.contentHash ?? ''}:${giRow.updatedAt ?? 0}:${JSON.stringify(giRow.forceApplyMachineIds)}:`,
    );
  }
  return hash.digest('hex').slice(0, 24);
}

export function buildMachineSyncBundle(
  deps: SkillsSyncDeps,
  machineRef: SyncMachineRef,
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
    if (!machineAllowed(machineIds, machineRef.id)) continue;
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
    .where(eq(mcpConnector.teamId, machineRef.teamId))
    .all();

  const mcpServers: MachineSyncDesiredMcp[] = [];
  for (const row of connectors) {
    if (!machineAllowed(row.machineIds, machineRef.id)) continue;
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

  const giRow = deps.db
    .select()
    .from(teamGlobalInstructions)
    .where(eq(teamGlobalInstructions.teamId, machineRef.teamId))
    .get();
  const globalInstructions: MachineDesiredGlobalInstructions | null =
    giRow && giRow.content !== null && giRow.contentHash !== null
      ? {
          content: giRow.content,
          contentHash: giRow.contentHash,
          updatedAt: giRow.updatedAt ?? 0,
          ...(giRow.forceApplyMachineIds.includes(machineRef.id) ? { forceApply: true } : {}),
        }
      : null;

  return {
    syncRevision: computeSyncRevision(deps, machineRef.teamId),
    skills,
    mcpServers,
    globalInstructions,
  };
}

export function ingestMachineSyncReport(
  deps: SkillsSyncDeps,
  machineRef: SyncMachineRef,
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
    let wroteSkill = false;

    for (const item of payload.discoveredSkills) {
      const slug = normalizeSlug(item.slug);
      const skillDir = resolve(skillsRoot, slug);
      if (skillDir === skillsRoot || !skillDir.startsWith(skillsRoot + sep)) continue;

      const incomingByPath = new Map<string, { content: string; executable?: boolean }>();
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
          incomingByPath.set(f.path, {
            content: f.content,
            ...(f.executable === true ? { executable: true } : {}),
          });
        }
      }
      if (!incomingByPath.has('SKILL.md')) {
        incomingByPath.set('SKILL.md', { content: item.content });
      }
      const incomingFiles = [...incomingByPath.entries()].map(([path, entry]) => ({
        path,
        content: entry.content,
        ...(entry.executable === true ? { executable: true } : {}),
      }));
      const entryContent = incomingByPath.get('SKILL.md')?.content ?? item.content;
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
          if (writeSafeSkillFile(skillDir, f.path, f.content, f.executable) !== null) {
            writtenPaths.push(f.path);
          }
        }
        if (item.updatedAt !== undefined) {
          applySkillTimestamp(skillDir, writtenPaths, item.updatedAt);
        }
        invalidateSkillHashCache(skillDir);
        wroteSkill = true;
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
          sourceMachineId: machineRef.id,
          machineIds: null,
        };
        deps.db.insert(skillState).values(insertedState).onConflictDoNothing().run();
        stateById.set(nextSkillId, insertedState);
        continue;
      }

      const currentFiles = listSkillFiles(skillDir).filter((p) => !isIgnoredSkillPath(p));
      const { digest: currentHash, execKey: currentExecKey } = hashSkillDirForSync(skillDir);
      const incomingHash = skillContentHash(
        incomingFiles.map((f) => ({
          path: f.path,
          blobSha: gitBlobSha(Buffer.from(f.content, 'utf8')),
        })),
      );
      const execMatches = currentExecKey === executablePathsKey(incomingFiles);
      if (currentHash === incomingHash && execMatches) continue;

      const serverUpdatedAt = skillDirUpdatedAtMs(skillDir, currentFiles);
      const isNewer = item.updatedAt !== undefined && item.updatedAt > serverUpdatedAt;
      const dirMissingAncillary =
        currentFiles.every((f) => f === 'SKILL.md') &&
        incomingFiles.some((f) => f.path !== 'SKILL.md');
      if (!isNewer && !dirMissingAncillary) continue;

      if (isNewer) {
        const writtenPaths: string[] = [];
        for (const f of incomingFiles) {
          if (writeSafeSkillFile(skillDir, f.path, f.content, f.executable) !== null) {
            writtenPaths.push(f.path);
          }
        }
        pruneStaleSkillFiles(skillDir, new Set(writtenPaths));
        if (item.updatedAt !== undefined) {
          applySkillTimestamp(skillDir, writtenPaths, item.updatedAt);
        }
        invalidateSkillHashCache(skillDir);
        wroteSkill = true;
        if (existingState) {
          const canRenameState =
            existingState.skillId !== nextSkillId && !stateById.has(nextSkillId);
          const targetSkillId = canRenameState ? nextSkillId : existingState.skillId;
          deps.db
            .update(skillState)
            .set({
              skillId: targetSkillId,
              sourceHarness: item.harness,
              sourceMachineId: machineRef.id,
            })
            .where(eq(skillState.skillId, existingState.skillId))
            .run();
          const nextState = {
            ...existingState,
            skillId: targetSkillId,
            sourceHarness: item.harness,
            sourceMachineId: machineRef.id,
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
            sourceMachineId: machineRef.id,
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
          if (writeSafeSkillFile(skillDir, f.path, f.content, f.executable) !== null) {
            writtenPaths.push(f.path);
          }
        }
        if (item.updatedAt === undefined || item.updatedAt >= serverUpdatedAt) {
          const skillMdEntry = incomingFiles.find((f) => f.path === 'SKILL.md');
          if (
            writeSafeSkillFile(skillDir, 'SKILL.md', entryContent, skillMdEntry?.executable) !==
            null
          ) {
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
        if (writtenPaths.length > 0) {
          invalidateSkillHashCache(skillDir);
          wroteSkill = true;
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
            sourceMachineId: machineRef.id,
            machineIds: null,
          };
          deps.db.insert(skillState).values(insertedState).onConflictDoNothing().run();
          stateById.set(nextSkillId, insertedState);
        }
      }
    }
    if (wroteSkill) invalidateSkillScanCache(deps.skillsDir);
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
      .where(eq(mcpConnector.teamId, machineRef.teamId))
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
          teamId: machineRef.teamId,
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
          sourceMachineId: machineRef.id,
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
          and(eq(mcpConnector.id, report.connectorId), eq(mcpConnector.teamId, machineRef.teamId)),
        )
        .get();
      if (!row) continue;
      const nextAvailability = {
        ...(row.machineAvailability ?? {}),
        [machineRef.id]: {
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

  if (payload.globalInstructions !== undefined && payload.globalInstructions !== null) {
    ingestGlobalInstructionsReport(deps.db, machineRef, payload.globalInstructions, now);
  }

  if (payload.syncHealth !== undefined) {
    deps.db
      .update(machine)
      .set({ syncHealth: payload.syncHealth })
      .where(and(eq(machine.id, machineRef.id), eq(machine.teamId, machineRef.teamId)))
      .run();
  }

  return buildMachineSyncBundle(deps, machineRef);
}

function sha256Text(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function ingestGlobalInstructionsReport(
  db: Db,
  machineRef: SyncMachineRef,
  report: MachineGlobalInstructionsReport,
  now: number,
): void {
  const giRow = db
    .select()
    .from(teamGlobalInstructions)
    .where(eq(teamGlobalInstructions.teamId, machineRef.teamId))
    .get();

  if (!giRow || giRow.content === null || giRow.contentHash === null) {
    db.insert(teamGlobalInstructions)
      .values({
        teamId: machineRef.teamId,
        content: report.content,
        contentHash: report.contentHash,
        updatedAt: now,
        updatedByMachineId: machineRef.id,
        conflicts: [],
        forceApplyMachineIds: [],
      })
      .onConflictDoUpdate({
        target: teamGlobalInstructions.teamId,
        set: {
          content: report.content,
          contentHash: report.contentHash,
          updatedAt: now,
          updatedByMachineId: machineRef.id,
          conflicts: [],
          forceApplyMachineIds: [],
        },
      })
      .run();
    return;
  }

  if (report.contentHash === giRow.contentHash) {
    const nextConflicts = giRow.conflicts.filter((c) => c.machineId !== machineRef.id);
    const nextForceIds = giRow.forceApplyMachineIds.filter((id) => id !== machineRef.id);
    if (
      nextConflicts.length !== giRow.conflicts.length ||
      nextForceIds.length !== giRow.forceApplyMachineIds.length
    ) {
      db.update(teamGlobalInstructions)
        .set({ conflicts: nextConflicts, forceApplyMachineIds: nextForceIds })
        .where(eq(teamGlobalInstructions.teamId, machineRef.teamId))
        .run();
    }
    return;
  }

  if (giRow.forceApplyMachineIds.includes(machineRef.id)) {
    return;
  }

  if (report.baseHash != null && report.baseHash === giRow.contentHash) {
    const nextConflicts = giRow.conflicts.filter((c) => c.machineId !== machineRef.id);
    db.update(teamGlobalInstructions)
      .set({
        content: report.content,
        contentHash: report.contentHash,
        updatedAt: now,
        updatedByMachineId: machineRef.id,
        conflicts: nextConflicts,
        forceApplyMachineIds: [],
      })
      .where(eq(teamGlobalInstructions.teamId, machineRef.teamId))
      .run();
    return;
  }

  const machineRow = db
    .select({ name: machine.name, capabilities: machine.capabilities })
    .from(machine)
    .where(eq(machine.id, machineRef.id))
    .get();
  const machineName =
    machineRow === undefined
      ? (machineRef.name ?? machineRef.id)
      : machineRowDisplayName(machineRow);
  const existing = giRow.conflicts.find((c) => c.machineId === machineRef.id);
  const stableId =
    existing &&
    existing.contentHash === report.contentHash &&
    (existing.baseHash ?? null) === (report.baseHash ?? null)
      ? existing.id
      : newRecordId();
  const nextEntry: GlobalInstructionConflict = {
    id: stableId,
    machineId: machineRef.id,
    machineName,
    sourcePath: report.sourcePath ?? null,
    content: report.content,
    contentHash: report.contentHash,
    baseHash: report.baseHash ?? null,
    detectedAt: existing && existing.id === stableId ? existing.detectedAt : now,
  };
  const nextConflicts = [
    ...giRow.conflicts.filter((c) => c.machineId !== machineRef.id),
    nextEntry,
  ];
  db.update(teamGlobalInstructions)
    .set({ conflicts: nextConflicts })
    .where(eq(teamGlobalInstructions.teamId, machineRef.teamId))
    .run();
}

export function getTeamGlobalInstructions(db: Db, teamId: string): TeamGlobalInstructionsRecord {
  const row = db
    .select()
    .from(teamGlobalInstructions)
    .where(eq(teamGlobalInstructions.teamId, teamId))
    .get();
  if (!row) {
    return {
      teamId,
      content: null,
      contentHash: null,
      updatedAt: null,
      updatedByMachineId: null,
      conflicts: [],
    };
  }
  return {
    teamId: row.teamId,
    content: row.content ?? null,
    contentHash: row.contentHash ?? null,
    updatedAt: row.updatedAt ?? null,
    updatedByMachineId: row.updatedByMachineId ?? null,
    conflicts: row.conflicts ?? [],
  };
}

export function updateTeamGlobalInstructions(
  db: Db,
  teamId: string,
  content: string,
): TeamGlobalInstructionsRecord {
  const now = nowMs();
  const contentHash = sha256Text(content);
  const existing = db
    .select()
    .from(teamGlobalInstructions)
    .where(eq(teamGlobalInstructions.teamId, teamId))
    .get();
  if (!existing) {
    db.insert(teamGlobalInstructions)
      .values({
        teamId,
        content,
        contentHash,
        updatedAt: now,
        updatedByMachineId: null,
        conflicts: [],
        forceApplyMachineIds: [],
      })
      .run();
  } else {
    db.update(teamGlobalInstructions)
      .set({
        content,
        contentHash,
        updatedAt: now,
        updatedByMachineId: null,
        conflicts: existing.conflicts.filter((c) => c.contentHash !== contentHash),
      })
      .where(eq(teamGlobalInstructions.teamId, teamId))
      .run();
  }
  return getTeamGlobalInstructions(db, teamId);
}

export function resolveTeamGlobalInstructionsConflict(
  db: Db,
  teamId: string,
  body: ResolveGlobalInstructionsConflictBody,
): TeamGlobalInstructionsRecord {
  const row = db
    .select()
    .from(teamGlobalInstructions)
    .where(eq(teamGlobalInstructions.teamId, teamId))
    .get();
  if (!row) throw notFound('global instructions');
  const conflict = row.conflicts.find((c) => c.id === body.conflictId);
  if (!conflict) throw notFound(`global instructions conflict ${body.conflictId}`);
  const remaining = row.conflicts.filter((c) => c.id !== body.conflictId);
  const now = nowMs();

  if (body.resolution === 'keep_canonical') {
    if (row.content === null || row.contentHash === null) {
      throw new HttpError(400, 'canonical global instructions are empty');
    }
    const nextForceIds = row.forceApplyMachineIds.includes(conflict.machineId)
      ? row.forceApplyMachineIds
      : [...row.forceApplyMachineIds, conflict.machineId];
    db.update(teamGlobalInstructions)
      .set({ conflicts: remaining, forceApplyMachineIds: nextForceIds })
      .where(eq(teamGlobalInstructions.teamId, teamId))
      .run();
    return getTeamGlobalInstructions(db, teamId);
  }

  if (body.resolution === 'use_machine') {
    const nextContent = conflict.content;
    const nextHash = conflict.contentHash;
    db.update(teamGlobalInstructions)
      .set({
        content: nextContent,
        contentHash: nextHash,
        updatedAt: now,
        updatedByMachineId: conflict.machineId,
        conflicts: remaining.filter((c) => c.contentHash !== nextHash),
        forceApplyMachineIds: row.forceApplyMachineIds.filter((id) => id !== conflict.machineId),
      })
      .where(eq(teamGlobalInstructions.teamId, teamId))
      .run();
    return getTeamGlobalInstructions(db, teamId);
  }

  if (body.customContent === undefined) {
    throw new HttpError(400, 'customContent is required for custom resolution');
  }
  const nextContent = body.customContent;
  const nextHash = sha256Text(nextContent);
  const nextForceIds = row.forceApplyMachineIds.includes(conflict.machineId)
    ? row.forceApplyMachineIds
    : [...row.forceApplyMachineIds, conflict.machineId];
  db.update(teamGlobalInstructions)
    .set({
      content: nextContent,
      contentHash: nextHash,
      updatedAt: now,
      updatedByMachineId: null,
      conflicts: remaining.filter((c) => c.contentHash !== nextHash),
      forceApplyMachineIds: nextForceIds,
    })
    .where(eq(teamGlobalInstructions.teamId, teamId))
    .run();
  return getTeamGlobalInstructions(db, teamId);
}
