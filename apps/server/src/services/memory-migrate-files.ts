import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { MEMORY_INDEX_TITLE, redactSecrets } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { agentMemory } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import {
  allocateMemoryFileName as allocateLegacyMemoryFileName,
  memoryIndexText,
  normalizeMemoryFileName,
} from './memory.js';
import {
  type MemoryScope,
  memoryScopeRoot,
  writeMemoryVersionBytes,
} from './memory-file-layout.js';
import {
  appendMemoryJournal,
  readMemoryDocument,
  writeMemoryDocumentAtomic,
} from './memory-files.js';
import { reconcileMemoryFts, searchMemoryFts } from './memory-index.js';

interface MigrationReport {
  version: 1;
  sourceSchema: 'agent_memory';
  generatedAt: number;
  scope: {
    teamId: string;
    projectId: string | null;
    agentId: string | null;
    kind: 'team' | 'project' | 'agent';
  };
  rowFiles: Record<string, string>;
  files: string[];
  conflicts: string[];
  skipped: string[];
  versions: number;
  scratchpads: number;
}

type MemoryRow = typeof agentMemory.$inferSelect;

function reportPath(dataDir: string, scope: MemoryScope): string {
  return join(memoryScopeRoot(dataDir, scope), '.migration', 'migration-complete.json');
}

function emptyReport(scope: MemoryScope): MigrationReport {
  return {
    version: 1,
    sourceSchema: 'agent_memory',
    generatedAt: nowMs(),
    scope: {
      teamId: scope.teamId,
      projectId: scope.projectId ?? null,
      agentId: scope.agentId ?? null,
      kind:
        scope.agentId !== undefined && scope.agentId !== null
          ? 'agent'
          : scope.projectId !== undefined && scope.projectId !== null
            ? 'project'
            : 'team',
    },
    rowFiles: {},
    files: [],
    conflicts: [],
    skipped: [],
    versions: 0,
    scratchpads: 0,
  };
}

function readReport(dataDir: string, scope: MemoryScope): MigrationReport | null {
  const path = reportPath(dataDir, scope);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as MigrationReport;
    return parsed.version === 1 && typeof parsed.rowFiles === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeReport(dataDir: string, scope: MemoryScope, report: MigrationReport): void {
  const path = reportPath(dataDir, scope);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const redacted = redactSecrets({ ...report, generatedAt: nowMs() }).value as MigrationReport;
  writeFileSync(path, `${JSON.stringify(redacted, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(path, 0o600);
}

function scopeOf(row: MemoryRow): MemoryScope {
  return row.independent
    ? { teamId: row.teamId, agentId: row.agentId }
    : { teamId: row.teamId, projectId: row.projectId };
}

function groupKey(row: MemoryRow): string {
  return JSON.stringify([row.teamId, row.independent ? row.agentId : null, row.projectId]);
}

function topicFileName(title: string): string {
  const cleaned = normalizeMemoryFileName(title)
    .replace(/[/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const withExtension = cleaned.endsWith('.md') ? cleaned : `${cleaned}.md`;
  return withExtension === '.md' ? 'untitled.md' : withExtension;
}

function allocateTopicName(title: string, used: ReadonlySet<string>): string {
  return allocateLegacyMemoryFileName(topicFileName(title), used);
}

function validRows(rows: MemoryRow[]): MemoryRow[] {
  return rows.filter((row) => row.invalidAt === null && row.adoptedFrom === null);
}

function writeIfClean(
  deps: { db: Db; dataDir: string },
  scope: MemoryScope,
  relPath: string,
  content: string,
  report: MigrationReport,
  rowId: string,
): void {
  const existing = readMemoryDocument(deps.dataDir, scope, relPath);
  if (existing !== null && existing.content !== content && report.rowFiles[rowId] !== relPath) {
    report.conflicts.push(`${rowId}:${relPath}`);
    return;
  }
  if (existing === null || existing.content !== content) {
    writeMemoryDocumentAtomic(deps, {
      scope,
      relPath,
      content,
      actor: 'migration',
    });
  }
  report.rowFiles[rowId] = relPath;
  if (!report.files.includes(relPath)) report.files.push(relPath);
}

function migrateScope(
  deps: { db: Db; dataDir: string },
  scope: MemoryScope,
  rows: MemoryRow[],
): MigrationReport {
  const report = readReport(deps.dataDir, scope) ?? emptyReport(scope);
  const live = validRows(rows);
  const core = live
    .filter((row) => row.layer === 'core')
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (core !== undefined) {
    writeIfClean(deps, scope, MEMORY_INDEX_TITLE, memoryIndexText(core), report, core.id);
    for (const version of core.history) {
      writeMemoryVersionBytes(deps.dataDir, scope, MEMORY_INDEX_TITLE, version.content);
      report.versions += 1;
    }
  }
  const used = new Set<string>([MEMORY_INDEX_TITLE]);
  for (const row of live.filter((row) => row.layer === 'searchable')) {
    const mapped = report.rowFiles[row.id];
    const fileName =
      mapped?.startsWith('memory/') === true
        ? mapped.slice('memory/'.length)
        : allocateTopicName(row.title, used);
    used.add(fileName);
    writeIfClean(deps, scope, `memory/${fileName}`, row.content, report, row.id);
    for (const version of row.history) {
      writeMemoryVersionBytes(deps.dataDir, scope, `memory/${fileName}`, version.content);
      report.versions += 1;
    }
  }
  for (const row of rows.filter((row) => row.invalidAt !== null || row.supersededBy !== null)) {
    if (row.layer === 'scratchpad') continue;
    const relPath =
      row.layer === 'core' ? MEMORY_INDEX_TITLE : `memory/${topicFileName(row.title)}`;
    writeMemoryVersionBytes(deps.dataDir, scope, relPath, row.content);
    report.versions += 1;
  }
  const month = new Date(nowMs()).toISOString().slice(0, 7);
  for (const row of live.filter((row) => row.layer === 'scratchpad')) {
    const marker = `migrated-scratchpad row=${row.id} thread=${row.threadId ?? 'none'}`;
    const journalPath = `journal/${month}.md`;
    const existing = readMemoryDocument(deps.dataDir, scope, journalPath)?.content ?? '';
    if (!existing.includes(marker)) {
      appendMemoryJournal(deps, {
        scope,
        month,
        actor: 'migration',
        entry: `## migrated scratchpad\n- ${marker}\n\n${row.content}`,
      });
      report.scratchpads += 1;
    }
  }
  for (const row of rows.filter((row) => row.adoptedFrom !== null)) {
    if (!report.skipped.includes(row.id)) report.skipped.push(row.id);
  }
  report.files.sort();
  writeReport(deps.dataDir, scope, report);
  return report;
}

export function migrateRowMemoryToFiles(
  deps: { db: Db; dataDir: string },
  options: { teamId?: string } = {},
): {
  scopes: MigrationReport[];
  files: number;
  conflicts: number;
  reconciled: ReturnType<typeof reconcileMemoryFts>;
} {
  const rows = deps.db
    .select()
    .from(agentMemory)
    .where(options.teamId === undefined ? undefined : eq(agentMemory.teamId, options.teamId))
    .all();
  const groups = new Map<string, MemoryRow[]>();
  for (const row of rows) groups.set(groupKey(row), [...(groups.get(groupKey(row)) ?? []), row]);
  const scopes: MigrationReport[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (first === undefined) continue;
    scopes.push(migrateScope(deps, scopeOf(first), group));
  }
  const reconciled = reconcileMemoryFts(deps.db, deps.dataDir, {
    ...(options.teamId !== undefined ? { teamId: options.teamId } : {}),
  });
  return {
    scopes,
    files: scopes.reduce((count, report) => count + report.files.length, 0),
    conflicts: scopes.reduce((count, report) => count + report.conflicts.length, 0),
    reconciled,
  };
}

export function memoryMigrationReport(
  deps: { dataDir: string },
  scope: MemoryScope,
): MigrationReport | null {
  return readReport(deps.dataDir, scope);
}

export function verifyMemoryFileMigration(
  deps: { db: Db; dataDir: string },
  scope: MemoryScope,
): { complete: boolean; missingFiles: string[]; unsearchableFiles: string[] } {
  const report = readReport(deps.dataDir, scope);
  if (report === null) return { complete: false, missingFiles: [], unsearchableFiles: [] };
  const missingFiles = report.files.filter(
    (relPath) => readMemoryDocument(deps.dataDir, scope, relPath) === null,
  );
  const unsearchableFiles = report.files.flatMap((relPath) => {
    const file = readMemoryDocument(deps.dataDir, scope, relPath);
    if (file === null || file.content.trim() === '') return [];
    const hit = searchMemoryFts(deps.db, {
      teamId: scope.teamId,
      query: file.content.split('\n')[0] ?? file.title,
      ...(scope.projectId !== undefined ? { projectId: scope.projectId ?? null } : {}),
      includeJournal: true,
      limit: 20,
    }).hits.some((row) => row.docKey === file.docKey);
    return hit ? [] : [relPath];
  });
  return {
    complete:
      missingFiles.length === 0 && unsearchableFiles.length === 0 && report.conflicts.length === 0,
    missingFiles,
    unsearchableFiles,
  };
}

export function migratedMemoryRowIds(dataDir: string, teamId: string): Set<string> {
  const ids = new Set<string>();
  const teamRoot = join(dataDir, 'memory', 'teams', teamId);
  const roots = [join(teamRoot, 'team')];
  for (const parent of ['projects', 'agents']) {
    const dir = join(teamRoot, parent);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(join(dir, entry.name));
    }
  }
  for (const root of roots) {
    const path = join(root, '.migration', 'migration-complete.json');
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
        rowFiles?: Record<string, string>;
      };
      for (const id of Object.keys(parsed.rowFiles ?? {})) ids.add(id);
    } catch {
      void 0;
    }
  }
  return ids;
}

export function legacyRowFile(
  dataDir: string,
  teamId: string,
  rowId: string,
): { scope: MemoryScope; relPath: string } | null {
  const teamRoot = join(dataDir, 'memory', 'teams', teamId);
  const roots = [join(teamRoot, 'team')];
  for (const parent of ['projects', 'agents']) {
    const dir = join(teamRoot, parent);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(join(dir, entry.name));
    }
  }
  for (const root of roots) {
    const path = join(root, '.migration', 'migration-complete.json');
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as MigrationReport;
      const relPath = parsed.rowFiles?.[rowId];
      if (relPath === undefined) continue;
      const { projectId, agentId } = parsed.scope;
      return {
        scope: {
          teamId,
          ...(agentId !== null ? { agentId } : { projectId }),
        },
        relPath,
      };
    } catch {
      void 0;
    }
  }
  return null;
}

export function migrateUnmigratedMemoryRows(
  deps: { db: Db; dataDir: string },
  teamId: string,
): void {
  const done = migratedMemoryRowIds(deps.dataDir, teamId);
  const pending = deps.db
    .select()
    .from(agentMemory)
    .where(eq(agentMemory.teamId, teamId))
    .all()
    .some((row) => row.invalidAt === null && row.adoptedFrom === null && !done.has(row.id));
  if (pending) migrateRowMemoryToFiles(deps, { teamId });
}
