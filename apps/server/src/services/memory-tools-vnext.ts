import { z } from 'zod';
import type { Db } from '../db/client.js';
import { HttpError, parseWith } from '../lib/errors.js';
import {
  copyProtectedLines,
  MEMORY_TRAILING_LINE_BREAK_RE,
  type MemoryDiskFile,
  type MemoryScope,
  memoryLineRef,
  memoryScopeRoot,
  normalizeMemoryDocumentPath,
  splitMemoryLines,
} from './memory-file-layout.js';
import {
  deleteMemoryDocument,
  listMemoryScope,
  MEMORY_INDEX_MAX_BYTES,
  memoryVersions,
  purgeExpiredRemovedMemorySync,
  readMemoryDocument,
  restoreMemorySnapshot,
  rotateMemoryFileIfNeededSync,
  softDeleteMemoryDocumentSync,
  writeMemoryDocumentAtomic,
} from './memory-files.js';
import { reconcileMemoryFts, searchMemoryFts } from './memory-index.js';
import { recallTerms } from './memory-recall.js';

export interface MemoryToolDeps {
  db: Db;
  dataDir: string;
  teamId: string;
  agentId?: string;
  projectId?: string | null;
}

const memorySearchParamsSchema = z.object({
  action: z.enum(['search', 'list', 'read', 'versions']),
  query: z.string().optional(),
  path: z.string().optional(),
  scope: z
    .object({
      projectId: z.string().nullable().optional(),
      includeJournal: z.boolean().optional(),
    })
    .optional(),
  cursor: z.string().optional(),
  limit: z.number().int().positive().max(100).optional(),
});

const memoryWriteParamsSchema = z.object({
  op: z.enum([
    'append_index',
    'create_file',
    'replace',
    'insert',
    'append',
    'delete',
    'rename',
    'move',
    'restore',
  ]),
  path: z.string().optional(),
  baseVersion: z.string().optional(),
  text: z.string().optional(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
  destination: z.string().optional(),
  actor: z.enum(['coordinator', 'worker', 'owner', 'memory-edit', 'migration']),
  protectOwnerRule: z.boolean().optional(),
  projectId: z.string().nullable().optional(),
  version: z.string().optional(),
});
type MemoryWriteParams = z.infer<typeof memoryWriteParamsSchema>;

const CURSOR_PREFIX = 'memory-cursor:';

interface MemoryCursor {
  readonly offset: number;
  /** Set by read pages so every page comes from the same file version. */
  readonly version?: string;
}

function encodeCursor(offset: number, version?: string): string {
  return `${CURSOR_PREFIX}${Buffer.from(
    JSON.stringify({ offset, ...(version !== undefined ? { version } : {}) }),
    'utf8',
  ).toString('base64url')}`;
}

function decodeCursor(cursor: string | undefined): MemoryCursor {
  if (cursor === undefined) return { offset: 0 };
  if (!cursor.startsWith(CURSOR_PREFIX)) throw new HttpError(400, 'invalid memory cursor');
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8'),
    ) as {
      offset?: unknown;
      version?: unknown;
    };
    if (
      typeof parsed.offset !== 'number' ||
      parsed.offset < 0 ||
      !Number.isInteger(parsed.offset) ||
      (parsed.version !== undefined && typeof parsed.version !== 'string')
    ) {
      throw new Error('bad cursor');
    }
    return {
      offset: parsed.offset,
      ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
    };
  } catch {
    throw new HttpError(400, 'invalid memory cursor');
  }
}

function resolveScope(deps: MemoryToolDeps, projectId?: string | null): MemoryScope {
  return {
    teamId: deps.teamId,
    projectId: projectId === undefined ? (deps.projectId ?? null) : projectId,
  };
}

function canonicalPath(path: string): string {
  const raw = path.trim();
  if (raw === '') throw new HttpError(400, 'memory path is required');
  const candidate =
    raw === 'MEMORY.md' || raw.includes('/')
      ? raw
      : `memory/${raw.endsWith('.md') ? raw : `${raw}.md`}`;
  return normalizeMemoryDocumentPath(candidate);
}

function lineRefs(content: string): { ref: string; line: number; text: string }[] {
  return splitMemoryLines(content).map((text, index) => ({
    ref: memoryLineRef(index + 1, text),
    line: index + 1,
    text,
  }));
}

function snippetFor(content: string, query: string): { snippet: string; refs: string[] } {
  const terms = recallTerms(query);
  const lines = splitMemoryLines(content);
  const index = lines.findIndex((line) => {
    const lower = line.normalize('NFKC').toLowerCase();
    return [...terms].some((term) => lower.includes(term));
  });
  const start = Math.max(0, (index < 0 ? 0 : index) - 1);
  const selected = lines.slice(start, start + 3);
  const refs = selected.map((_, offset) =>
    memoryLineRef(start + offset + 1, lines[start + offset] ?? ''),
  );
  let snippet = selected.join('\n');
  if (snippet.length > 480) snippet = `${snippet.slice(0, 479)}…`;
  return { snippet, refs };
}

function fileResult(file: MemoryDiskFile) {
  return {
    path: file.relPath,
    version: file.sha256,
    docKey: file.docKey,
    kind: file.kind,
    title: file.title,
    projectId: file.projectId,
    scope: file.scope,
    updatedAt: file.updatedAt,
    size: file.size,
  };
}

export function executeMemorySearchTool(
  deps: MemoryToolDeps,
  params: Record<string, unknown>,
): unknown {
  const input = parseWith(memorySearchParamsSchema, params, 'params');
  reconcileMemoryFts(deps.db, deps.dataDir, { teamId: deps.teamId });
  const scopeProjectId =
    input.scope?.projectId === undefined ? (deps.projectId ?? null) : input.scope.projectId;
  const scope = resolveScope(deps, scopeProjectId);
  const limit = input.limit ?? 20;
  const cursor = decodeCursor(input.cursor);
  const offset = cursor.offset;
  if (input.action === 'search') {
    if (input.query === undefined || input.query.trim() === '') {
      throw new HttpError(400, 'memory search requires query');
    }
    const { hits, total } = searchMemoryFts(deps.db, {
      teamId: deps.teamId,
      query: input.query,
      ...(scopeProjectId !== undefined ? { projectId: scopeProjectId } : {}),
      includeJournal: input.scope?.includeJournal === true,
      limit,
      offset,
    });
    const results = hits.map((hit) => {
      const snippet = snippetFor(hit.content, input.query ?? '');
      return {
        path: hit.relPath,
        version: hit.sha256,
        docKey: hit.docKey,
        kind:
          hit.relPath === 'MEMORY.md'
            ? 'index'
            : hit.relPath.startsWith('journal/')
              ? 'journal'
              : 'topic',
        title: hit.title,
        projectId: hit.projectId,
        scope: hit.scope,
        updatedAt: hit.updatedAt,
        size: hit.size,
        rank: hit.rank,
        score: hit.score,
        snippet: snippet.snippet,
        lineRefs: snippet.refs,
      };
    });
    return {
      action: 'search',
      results,
      nextCursor: offset + results.length < total ? encodeCursor(offset + results.length) : null,
      total,
    };
  }
  if (input.action === 'list') {
    const files = listMemoryScope(deps.dataDir, scope).filter(
      (file) =>
        input.scope?.includeJournal === true ||
        file.kind !== 'journal' ||
        input.scope?.includeJournal !== false,
    );
    const page = files.slice(offset, offset + limit);
    return {
      action: 'list',
      documents: page.map(fileResult),
      nextCursor: offset + page.length < files.length ? encodeCursor(offset + page.length) : null,
      total: files.length,
    };
  }
  if (input.path === undefined) throw new HttpError(400, `memory ${input.action} requires path`);
  const relPath = canonicalPath(input.path);
  if (input.action === 'read') {
    const file = readMemoryDocument(deps.dataDir, scope, relPath);
    if (file === null) throw new HttpError(404, `memory file ${relPath}`);
    if (offset > 0 && cursor.version === undefined) {
      throw new HttpError(400, 'invalid memory read cursor; start the read again');
    }
    if (cursor.version !== undefined && cursor.version !== file.sha256) {
      throw new HttpError(
        409,
        `stale memory read for ${relPath}; the file changed between pages (read ${cursor.version}, current ${file.sha256}); read it again from the start`,
      );
    }
    const refs = lineRefs(file.content);
    const pageRefs = refs.slice(offset, offset + Math.min(400, Math.max(1, limit * 20)));
    const selectedLines = pageRefs.map((row) => row.text).join('\n');
    return {
      action: 'read',
      ...fileResult(file),
      content: offset === 0 && pageRefs.length === refs.length ? file.content : selectedLines,
      lineRefs: pageRefs.map(({ ref, line, text }) => ({ ref, line, text: text.slice(0, 240) })),
      nextCursor:
        offset + pageRefs.length < refs.length
          ? encodeCursor(offset + pageRefs.length, file.sha256)
          : null,
      totalLines: refs.length,
    };
  }
  const versions = memoryVersions(deps, scope, relPath);
  const page = versions.slice(offset, offset + limit);
  return {
    action: 'versions',
    path: relPath,
    versions: page.map((version) => ({
      version: version.sha256,
      createdAt: version.createdAt,
      size: version.size,
    })),
    nextCursor: offset + page.length < versions.length ? encodeCursor(offset + page.length) : null,
    total: versions.length,
  };
}

function staleMemoryBase(relPath: string, current: string | null | undefined): HttpError {
  return new HttpError(
    409,
    `stale memory base for ${relPath}; current ${current ?? 'missing'}; read it again and redo the change`,
  );
}

function requireBaseVersion(
  file: MemoryDiskFile | null,
  relPath: string,
  baseVersion: string | undefined,
): asserts baseVersion is string {
  if (baseVersion === undefined)
    throw new HttpError(
      400,
      `memory write requires baseVersion for ${relPath}; read it first and redo the change with the version it returned`,
    );
  if (file === null || file.sha256 !== baseVersion) {
    throw staleMemoryBase(relPath, file?.sha256);
  }
}

function appended(content: string, text: string): string {
  const suffix = /(?:\r\n|[\r\n\u2028\u2029])$/.test(text) ? text : `${text}\n`;
  if (content === '') return suffix;
  return `${content.replace(MEMORY_TRAILING_LINE_BREAK_RE, '')}\n${suffix}`;
}

function writeResult(result: ReturnType<typeof writeMemoryDocumentAtomic>) {
  return {
    path: result.document.relPath,
    version: result.document.sha256,
    previousVersion: result.before?.sha256 ?? null,
    changed: result.changed,
    redacted: result.redactedCount > 0,
    redactions: result.redactedCount,
  };
}

function finalizeWriteResult(
  deps: MemoryToolDeps,
  scope: MemoryScope,
  result: ReturnType<typeof writeMemoryDocumentAtomic>,
) {
  if (result.document.relPath === 'MEMORY.md') {
    const rotated = rotateMemoryFileIfNeededSync(deps, {
      scope,
      relPath: 'MEMORY.md',
      maxBytes: MEMORY_INDEX_MAX_BYTES,
    });
    purgeExpiredRemovedMemorySync(deps, { scope });
    if (rotated.rotated) {
      const current = readMemoryDocument(deps.dataDir, scope, 'MEMORY.md');
      return {
        ...writeResult(result),
        version: current?.sha256 ?? result.document.sha256,
        rotated: true,
        trimmedBytes: rotated.trimmedBytes,
      };
    }
  }
  return writeResult(result);
}

function copyWithinScope(
  deps: MemoryToolDeps,
  scope: MemoryScope,
  source: MemoryDiskFile,
  destinationPath: string,
  actor: MemoryWriteParams['actor'],
) {
  const destination = canonicalPath(destinationPath);
  if (destination === source.relPath) throw new HttpError(400, 'memory destination equals source');
  if (readMemoryDocument(deps.dataDir, scope, destination) !== null) {
    throw new HttpError(409, `memory file ${destination} already exists`);
  }
  const written = writeMemoryDocumentAtomic(deps, {
    scope,
    relPath: destination,
    content: source.content,
    createOnly: true,
    actor,
    protectOwnerRule: false,
  });
  copyProtectedLines(
    memoryScopeRoot(deps.dataDir, scope),
    source.relPath,
    destination,
    splitMemoryLines(source.content),
  );
  deleteMemoryDocument(deps, {
    scope,
    relPath: source.relPath,
    expectedBaseVersion: source.sha256,
  });
  return written;
}

export function executeMemoryWriteTool(
  deps: MemoryToolDeps,
  params: Record<string, unknown>,
): unknown {
  const input = parseWith(memoryWriteParamsSchema, params, 'params');
  reconcileMemoryFts(deps.db, deps.dataDir, { teamId: deps.teamId });
  const scope = resolveScope(deps, input.projectId);
  const actorInput = {
    actor: input.actor,
    ...(input.protectOwnerRule !== undefined ? { protectOwnerRule: input.protectOwnerRule } : {}),
  };
  if (input.op === 'append_index') {
    const text = input.text ?? input.newText;
    if (text === undefined || text.trim() === '')
      throw new HttpError(400, 'append_index requires text');
    const current = readMemoryDocument(deps.dataDir, scope, 'MEMORY.md');
    if (input.baseVersion !== undefined && current?.sha256 !== input.baseVersion) {
      throw staleMemoryBase('MEMORY.md', current?.sha256);
    }
    const result = writeMemoryDocumentAtomic(deps, {
      scope,
      relPath: 'MEMORY.md',
      content: appended(current?.content ?? '', text),
      ...(input.baseVersion !== undefined
        ? { expectedBaseVersion: input.baseVersion }
        : current !== null
          ? { expectedBaseVersion: current.sha256 }
          : { createOnly: true }),
      ...actorInput,
    });
    return finalizeWriteResult(deps, scope, result);
  }
  if (input.path === undefined) throw new HttpError(400, `memory ${input.op} requires path`);
  const relPath = canonicalPath(input.path);
  const current = readMemoryDocument(deps.dataDir, scope, relPath);
  if (input.op === 'create_file') {
    if (current !== null) throw new HttpError(409, `memory file ${relPath} already exists`);
    if (input.text === undefined) throw new HttpError(400, 'create_file requires text');
    const result = writeMemoryDocumentAtomic(deps, {
      scope,
      relPath,
      content: input.text,
      createOnly: true,
      ...actorInput,
    });
    return finalizeWriteResult(deps, scope, result);
  }
  if (input.op === 'restore') {
    const version =
      input.version ?? (/^[0-9a-f]{64}$/.test(input.text ?? '') ? input.text : undefined);
    if (version === undefined) throw new HttpError(400, 'restore requires version');
    if (input.baseVersion === undefined) throw new HttpError(400, 'restore requires baseVersion');
    const result = restoreMemorySnapshot(deps, {
      scope,
      relPath,
      sha256: version,
      baseVersion: input.baseVersion,
      ...actorInput,
    });
    return finalizeWriteResult(deps, scope, result);
  }
  requireBaseVersion(current, relPath, input.baseVersion);
  if (current === null) throw new HttpError(404, `memory file ${relPath}`);
  if (input.op === 'delete') {
    if (relPath === 'MEMORY.md') {
      const result = writeMemoryDocumentAtomic(deps, {
        scope,
        relPath,
        content: '',
        expectedBaseVersion: input.baseVersion,
        ...actorInput,
      });
      return writeResult(result);
    }
    const deleted = softDeleteMemoryDocumentSync(deps, {
      scope,
      relPath,
      expectedBaseVersion: input.baseVersion,
      ...actorInput,
    });
    purgeExpiredRemovedMemorySync(deps, { scope });
    return {
      path: relPath,
      version: deleted.tombstoneVersion,
      previousVersion: deleted.before.sha256,
      deleted: true,
      redacted: false,
      redactions: 0,
    };
  }
  if (input.op === 'rename' || input.op === 'move') {
    if (relPath === 'MEMORY.md') throw new HttpError(400, 'MEMORY.md cannot move or rename');
    if (input.destination === undefined)
      throw new HttpError(400, `${input.op} requires destination`);
    const written = copyWithinScope(deps, scope, current, input.destination, input.actor);
    return {
      ...writeResult(written),
      previousPath: relPath,
      previousVersion: current.sha256,
    };
  }
  if (input.op === 'replace' || input.op === 'insert' || input.op === 'append') {
    let content: string;
    if (input.op === 'append') {
      const text = input.text ?? input.newText;
      if (text === undefined) throw new HttpError(400, 'append requires text');
      content = appended(current.content, text);
    } else if (input.text !== undefined && input.op === 'replace') {
      content = input.text;
    } else if (input.oldText !== undefined && input.newText !== undefined) {
      const first = current.content.indexOf(input.oldText);
      if (first < 0) throw new HttpError(400, 'oldText not found verbatim');
      if (current.content.indexOf(input.oldText, first + 1) >= 0) {
        throw new HttpError(400, 'oldText has multiple occurrences');
      }
      content =
        input.op === 'insert'
          ? `${current.content.slice(0, first + input.oldText.length)}${input.newText}${current.content.slice(first + input.oldText.length)}`
          : `${current.content.slice(0, first)}${input.newText}${current.content.slice(first + input.oldText.length)}`;
    } else if (input.op === 'insert' && input.text !== undefined) {
      content = appended(current.content, input.text);
    } else {
      throw new HttpError(400, `${input.op} requires text or oldText and newText`);
    }
    const result = writeMemoryDocumentAtomic(deps, {
      scope,
      relPath,
      content,
      expectedBaseVersion: input.baseVersion,
      ...actorInput,
    });
    return finalizeWriteResult(deps, scope, result);
  }
  throw new HttpError(400, `unknown memory write op ${input.op}`);
}

export function memoryDocumentStableId(scope: MemoryScope, relPath: string): string {
  return `mem_${Buffer.from(
    JSON.stringify([
      scope.teamId,
      scope.projectId ?? null,
      scope.agentId ?? null,
      normalizeMemoryDocumentPath(relPath),
    ]),
    'utf8',
  ).toString('base64url')}`;
}
