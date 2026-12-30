import { createHash } from 'node:crypto';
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
import type { Db } from '../../db/client.js';
import { agentMemory } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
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
import { reconcileMemoryFts } from './memory-index.js';

const MEMORY_MARKDOWN_INDEX_PREFIX = 'memidx-';

function normalizeMemoryFileName(title: string): string {
  const name = title.replace(/[\r\n\0]+/g, ' ').replace(/[\uD800-\uDBFF]$/, '') || 'untitled.md';
  return name.length <= 1024
    ? name
    : `${name.slice(0, 980).replace(/[\uD800-\uDBFF]$/, '')}-${createHash('sha256').update(title).digest('hex').slice(0, 32)}.md`;
}

function allocateLegacyMemoryFileName(title: string, reserved: ReadonlySet<string>): string {
  const normalized = normalizeMemoryFileName(title);
  if (!reserved.has(normalized)) return normalized;
  const stem = normalized.endsWith('.md') ? normalized.slice(0, -3) : normalized;
  const extension = normalized.endsWith('.md') ? '.md' : '';
  for (let n = 2; ; n++) {
    const suffix = ` (${n})${extension}`;
    const candidate = `${stem.slice(0, 1024 - suffix.length).replace(/[\uD800-\uDBFF]$/, '')}${suffix}`;
    if (!reserved.has(candidate)) return candidate;
  }
}

function memoryIndexText(row: MemoryRow): string {
  if (
    row.layer !== 'core' ||
    row.id.startsWith(MEMORY_MARKDOWN_INDEX_PREFIX) ||
    !row.content.startsWith('- {"')
  ) {
    return row.content;
  }
  try {
    const facts = row.content.split('\n').map((line) => {
      if (!line.startsWith('- ')) throw new Error('missing list marker');
      const parsed = JSON.parse(line.slice(2)) as {
        id?: unknown;
        title?: unknown;
        content?: unknown;
        fileId?: unknown;
        fileName?: unknown;
      };
      if (
        typeof parsed.id !== 'string' ||
        typeof parsed.title !== 'string' ||
        typeof parsed.content !== 'string'
      ) {
        throw new Error('invalid fact');
      }
      return {
        id: parsed.id,
        title: parsed.title,
        content: parsed.content,
        fileId: typeof parsed.fileId === 'string' ? parsed.fileId : null,
        fileName: typeof parsed.fileName === 'string' ? parsed.fileName : null,
      };
    });
    if (new Set(facts.map((fact) => fact.id)).size !== facts.length) {
      return row.content;
    }
    return facts
      .map(
        (fact) =>
          `- ${fact.title.replace(/[\r\n]+/g, ' ')}：${fact.content}${fact.fileId === null ? '' : `（记忆文件：${(fact.fileName ?? fact.title).replace(/[\r\n]+/g, ' ')}）`}`,
      )
      .join('\n');
  } catch {
    return row.content;
  }
}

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
  retired: string[];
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
    retired: [],
    scratchpads: 0,
  };
}

function readReport(dataDir: string, scope: MemoryScope): MigrationReport | null {
  const path = reportPath(dataDir, scope);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as MigrationReport;
    return parsed.version === 1 && typeof parsed.rowFiles === 'object'
      ? { ...parsed, retired: parsed.retired ?? [] }
      : null;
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
): boolean {
  const existing = readMemoryDocument(deps.dataDir, scope, relPath);
  if (existing !== null && existing.content !== content) {
    const conflict = `${rowId}:${relPath}`;
    if (!report.conflicts.includes(conflict)) report.conflicts.push(conflict);
    return false;
  }
  if (existing === null) {
    writeMemoryDocumentAtomic(deps, {
      scope,
      relPath,
      content,
      actor: 'migration',
    });
  }
  report.rowFiles[rowId] = relPath;
  if (!report.files.includes(relPath)) report.files.push(relPath);
  return true;
}

/** Conflict entries read `<rowId>:<relPath>`; row ids themselves contain colons. */
function conflictRowId(conflict: string): string {
  return /^(.*?):(?:MEMORY\.md|memory\/.*)$/.exec(conflict)?.[1] ?? conflict;
}

function conflictRowIds(report: MigrationReport): Set<string> {
  return new Set((report.conflicts ?? []).map(conflictRowId));
}

function migrateScope(
  deps: { db: Db; dataDir: string },
  scope: MemoryScope,
  rows: MemoryRow[],
): MigrationReport {
  const report = readReport(deps.dataDir, scope) ?? emptyReport(scope);
  // A row already in rowFiles has been handed to the owner: the Markdown file is the only
  // truth, so a re-run never rewrites, recreates or re-counts it.
  const settled = conflictRowIds(report);
  const fresh = validRows(rows).filter(
    (row) => report.rowFiles[row.id] === undefined && !settled.has(row.id),
  );
  const indexMapped = Object.values(report.rowFiles).includes(MEMORY_INDEX_TITLE);
  const core = fresh
    .filter((row) => row.layer === 'core')
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const used = new Set<string>([MEMORY_INDEX_TITLE]);
  for (const relPath of Object.values(report.rowFiles)) {
    if (relPath.startsWith('memory/')) used.add(relPath.slice('memory/'.length));
  }
  const topics = [
    ...(indexMapped ? core : core.slice(1)),
    ...fresh.filter((row) => row.layer === 'searchable'),
  ];
  const primary = indexMapped ? undefined : core[0];
  if (primary !== undefined) {
    const written = writeIfClean(
      deps,
      scope,
      MEMORY_INDEX_TITLE,
      memoryIndexText(primary),
      report,
      primary.id,
    );
    for (const version of written ? primary.history : []) {
      writeMemoryVersionBytes(deps.dataDir, scope, MEMORY_INDEX_TITLE, version.content);
      report.versions += 1;
    }
  }
  for (const row of topics) {
    const fileName = allocateTopicName(row.title, used);
    used.add(fileName);
    const written = writeIfClean(
      deps,
      scope,
      `memory/${fileName}`,
      memoryIndexText(row),
      report,
      row.id,
    );
    for (const version of written ? row.history : []) {
      writeMemoryVersionBytes(deps.dataDir, scope, `memory/${fileName}`, version.content);
      report.versions += 1;
    }
  }
  for (const row of rows.filter((row) => row.invalidAt !== null || row.supersededBy !== null)) {
    if (row.layer === 'scratchpad' || report.retired.includes(row.id)) continue;
    const relPath =
      row.layer === 'core' ? MEMORY_INDEX_TITLE : `memory/${topicFileName(row.title)}`;
    writeMemoryVersionBytes(deps.dataDir, scope, relPath, row.content);
    report.versions += 1;
    report.retired.push(row.id);
  }
  const month = new Date(nowMs()).toISOString().slice(0, 7);
  for (const row of fresh.filter((row) => row.layer === 'scratchpad')) {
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
    report.rowFiles[row.id] = journalPath;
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

function migrationReports(dataDir: string, teamId: string): MigrationReport[] {
  const teamRoot = join(dataDir, 'memory', 'teams', teamId);
  const roots = [join(teamRoot, 'team')];
  for (const parent of ['projects', 'agents']) {
    const dir = join(teamRoot, parent);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(join(dir, entry.name));
    }
  }
  const reports: MigrationReport[] = [];
  for (const root of roots) {
    const path = join(root, '.migration', 'migration-complete.json');
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as MigrationReport;
      if (typeof parsed.rowFiles === 'object') reports.push(parsed);
    } catch {
      void 0;
    }
  }
  return reports;
}

/** Row ids the migration has settled: mapped to a file, or left behind by an owner file. */
export function migratedMemoryRowIds(dataDir: string, teamId: string): Set<string> {
  const ids = new Set<string>();
  for (const report of migrationReports(dataDir, teamId)) {
    for (const id of Object.keys(report.rowFiles)) ids.add(id);
    for (const id of conflictRowIds(report)) ids.add(id);
  }
  return ids;
}

/** The team or project file a legacy row id was migrated to; agent-scoped rows never match. */
export function legacyRowFile(
  dataDir: string,
  teamId: string,
  rowId: string,
): { scope: MemoryScope; relPath: string } | null {
  for (const report of migrationReports(dataDir, teamId)) {
    const relPath = report.rowFiles[rowId];
    if (relPath === undefined || relPath.startsWith('journal/')) continue;
    if (report.scope.agentId !== null) return null;
    return { scope: { teamId, projectId: report.scope.projectId }, relPath };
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
