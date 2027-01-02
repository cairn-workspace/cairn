import {
  ISSUE_FENCE_OPEN,
  MAIL_FENCE_OPEN,
  memoryToolParamsSchemas,
  WORKSPACE_MARKERS,
} from '@cairn/shared';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { HttpError, parseWith } from '../lib/errors.js';
import { NOTHING_ON_RECORD } from '../prompts/nothing-on-record.js';
import {
  type ProtectedMemoryConflict,
  resolvePreWriteConflicts,
  type SupersededMemoryLine,
} from './memory-conflict.js';
import {
  canonicalMemoryDocumentPath,
  copyProtectedLines,
  MEMORY_TRAILING_LINE_BREAK_RE,
  type MemoryDiskFile,
  type MemoryScope,
  memoryLineRef,
  memoryScopeRoot,
  normalizeMemoryDocumentPath,
  protectedMemoryLineHashes,
  splitMemoryLines,
} from './memory-file-layout.js';
import {
  deleteMemoryDocument,
  listMemoryScope,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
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
import { isFullySupersededMemoryDoc } from './memory-stale-rules.js';
import { buildOversizedTopicGuidance, MEMORY_TOPIC_MAX_BYTES } from './memory-topic-split.js';
import {
  filterMemoryTextAgainstInstructions,
  readProjectInstructions,
  stripDuplicateMemoryLines,
} from './project-instruction-dedupe.js';

export { buildOversizedTopicGuidance, MEMORY_TOPIC_MAX_BYTES };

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
  ...memoryToolParamsSchemas.memory_write.shape,
  actor: z.enum(['coordinator', 'worker', 'owner', 'memory-edit', 'migration']),
  protectOwnerRule: z.boolean().optional(),
});
type MemoryWriteParams = z.infer<typeof memoryWriteParamsSchema>;

const CURSOR_PREFIX = 'memory-cursor:';
export const MEMORY_READ_PAGE_JSON_BUDGET_BYTES = 7_200;
const MEMORY_LINE_BREAK_GLOBAL_RE = /\r\n|[\r\n\u2028\u2029]/g;

interface MemoryCursor {
  readonly offset: number;
  readonly charOffset?: number;
  readonly version?: string;
}

function encodeCursor(offset: number, version?: string, charOffset?: number): string {
  return `${CURSOR_PREFIX}${Buffer.from(
    JSON.stringify({
      offset,
      ...(charOffset !== undefined ? { charOffset } : {}),
      ...(version !== undefined ? { version } : {}),
    }),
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
      charOffset?: unknown;
      version?: unknown;
    };
    if (
      typeof parsed.offset !== 'number' ||
      parsed.offset < 0 ||
      !Number.isInteger(parsed.offset) ||
      (parsed.charOffset !== undefined &&
        (typeof parsed.charOffset !== 'number' ||
          parsed.charOffset < 0 ||
          !Number.isInteger(parsed.charOffset))) ||
      (parsed.version !== undefined && typeof parsed.version !== 'string')
    ) {
      throw new Error('bad cursor');
    }
    return {
      offset: parsed.offset,
      ...(typeof parsed.charOffset === 'number' ? { charOffset: parsed.charOffset } : {}),
      ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
    };
  } catch {
    throw new HttpError(400, 'invalid memory cursor');
  }
}

function countLineBreaks(text: string, from: number, to: number): number {
  if (to <= from) return 0;
  MEMORY_LINE_BREAK_GLOBAL_RE.lastIndex = from;
  let count = 0;
  while (true) {
    const match = MEMORY_LINE_BREAK_GLOBAL_RE.exec(text);
    if (match === null || match.index >= to) break;
    count += 1;
  }
  return count;
}

function lineOffsetToCharPos(content: string, lineOffset: number): number {
  if (lineOffset <= 0) return 0;
  MEMORY_LINE_BREAK_GLOBAL_RE.lastIndex = 0;
  let seen = 0;
  while (true) {
    const match = MEMORY_LINE_BREAK_GLOBAL_RE.exec(content);
    if (match === null) return content.length;
    seen += 1;
    if (seen === lineOffset) return match.index + match[0].length;
  }
}

function safeSliceEnd(text: string, start: number, candidateEnd: number): number {
  let end = Math.min(text.length, Math.max(start + 1, candidateEnd));
  if (end < text.length) {
    const code = text.charCodeAt(end);
    const prev = text.charCodeAt(end - 1);
    if (prev >= 0xd800 && prev <= 0xdbff && code >= 0xdc00 && code <= 0xdfff) {
      end = end - 1 > start ? end - 1 : Math.min(text.length, end + 1);
    }
  }
  return end;
}

function sliceMemoryReadPage(
  content: string,
  startPos: number,
  maxLinesPerPage: number,
  maxContentJsonBytes: number,
): { readonly content: string; readonly endPos: number } {
  if (startPos >= content.length) {
    return { content: '', endPos: content.length };
  }
  let pos = startPos;
  let lastGoodPos = startPos;
  let linesTaken = 0;
  let accumulatedBodyBytes = 0;
  while (pos < content.length && linesTaken < maxLinesPerPage) {
    MEMORY_LINE_BREAK_GLOBAL_RE.lastIndex = pos;
    const match = MEMORY_LINE_BREAK_GLOBAL_RE.exec(content);
    const nextPos = match !== null ? match.index + match[0].length : content.length;
    const segmentJsonBytes =
      Buffer.byteLength(JSON.stringify(content.slice(pos, nextPos)), 'utf8') - 2;
    if (accumulatedBodyBytes + segmentJsonBytes + 2 <= maxContentJsonBytes) {
      accumulatedBodyBytes += segmentJsonBytes;
      lastGoodPos = nextPos;
      pos = nextPos;
      linesTaken += 1;
      continue;
    }
    if (lastGoodPos > startPos) break;
    let lo = startPos + 1;
    let hi = nextPos;
    let best = safeSliceEnd(content, startPos, startPos + 1);
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const safeMid = safeSliceEnd(content, startPos, mid);
      const candidateBytes = Buffer.byteLength(
        JSON.stringify(content.slice(startPos, safeMid)),
        'utf8',
      );
      if (candidateBytes <= maxContentJsonBytes) {
        best = safeMid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    lastGoodPos = best;
    break;
  }
  return {
    content: content.slice(startPos, lastGoodPos),
    endPos: lastGoodPos,
  };
}

function logicalMemoryLineCount(content: string): number {
  if (content === '') return 0;
  const raw = content.split(/\r?\n/);
  return raw.length > 1 && raw[raw.length - 1] === '' ? raw.length - 1 : raw.length;
}

function resolveScope(deps: MemoryToolDeps, projectId?: string | null): MemoryScope {
  return {
    teamId: deps.teamId,
    projectId: projectId === undefined ? (deps.projectId ?? null) : projectId,
  };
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

const MEMORY_READ_GUIDANCE =
  'Answer only the specific fact asked. If this record does not contain the requested fact, reply in one short sentence that it is not recorded—do not quote, summarize, or mention other fields, numbers, or details that this or other records do contain, and do not scan unrelated notes.';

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
          hit.relPath === WORKSPACE_MARKERS.memoryIndex
            ? 'index'
            : hit.relPath.startsWith('journal/')
              ? 'journal'
              : 'topic',
        title: hit.title,
        projectId: hit.projectId,
        scope: hit.scope,
        updatedAt: hit.updatedAt,
        updatedDate: new Date(hit.updatedAt).toISOString().slice(0, 10),
        updatedAtIso: new Date(hit.updatedAt).toISOString(),
        superseded: isFullySupersededMemoryDoc(hit.content),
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
      ...(results.length === 0
        ? {
            hint: `No lexical matches found. Retry once with 2-4 concise entity/keyword terms (include both English and Chinese keywords if cross-lingual) or call memory_search with action="list" to inspect titles. Then: ${NOTHING_ON_RECORD}`,
          }
        : {
            guidance:
              'Ordered by relevance and recency; results already include related temporal neighbors and multi-hop siblings. Once these snippets answer the question, respond directly without running extra broad keyword searches or list scans. For current-state questions, answer concisely with only the active value from the newest relevant record (updatedDate/updatedAtIso) and omit superseded older values (or explicitly mark them superseded/retired). For chronological, ordering, duration, or relative-time questions (earliest/first, before/after, latest, elapsed time), compare updatedAtIso/updatedDate and stated dates across the returned relevant records rather than assuming the newest record is the answer. If the specific requested fact is not recorded, do at most one focused retry and then reply in one short sentence that it is not recorded—do not quote, summarize, or mention other fields, numbers, or details that matched or other records do contain, and stop scanning unrelated notes.',
          }),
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
      guidance: `Inspect titles and paths only; read at most 1-2 documents that directly match the question. Do not paginate through or bulk-read unrelated records. If none clearly match: ${NOTHING_ON_RECORD}`,
    };
  }
  if (input.path === undefined) throw new HttpError(400, `memory ${input.action} requires path`);
  const relPath = canonicalMemoryDocumentPath(input.path);
  if (input.action === 'read') {
    const file = readMemoryDocument(deps.dataDir, scope, relPath);
    if (file === null) throw new HttpError(404, `memory file ${relPath}`);
    if ((offset > 0 || (cursor.charOffset ?? 0) > 0) && cursor.version === undefined) {
      throw new HttpError(400, 'invalid memory read cursor; start the read again');
    }
    if (cursor.version !== undefined && cursor.version !== file.sha256) {
      throw new HttpError(
        409,
        `stale memory read for ${relPath}; the file changed between pages (read ${cursor.version}, current ${file.sha256}); read it again from the start`,
      );
    }
    const startPos =
      cursor.charOffset !== undefined
        ? Math.min(cursor.charOffset, file.content.length)
        : lineOffsetToCharPos(file.content, offset);
    const totalLines = splitMemoryLines(file.content).length;
    const maxLinesPerPage = Math.min(400, Math.max(1, limit * 20));
    const envelopeTemplateBytes = Buffer.byteLength(
      JSON.stringify({
        action: 'read',
        ...fileResult(file),
        content: '',
        startLine: 1,
        endLine: totalLines,
        totalLines,
        nextCursor: `${CURSOR_PREFIX}${'a'.repeat(180)}`,
        guidance: MEMORY_READ_GUIDANCE,
      }),
      'utf8',
    );
    const maxContentJsonBytes = Math.max(
      1024,
      MEMORY_READ_PAGE_JSON_BUDGET_BYTES - envelopeTemplateBytes,
    );
    const sliced = sliceMemoryReadPage(
      file.content,
      startPos,
      maxLinesPerPage,
      maxContentJsonBytes,
    );
    const startLine = countLineBreaks(file.content, 0, startPos) + 1;
    const trimmedBreakEnd =
      sliced.endPos > startPos && /\r|\n|\u2028|\u2029/.test(file.content[sliced.endPos - 1] ?? '')
        ? sliced.endPos - 1
        : sliced.endPos;
    const endLine =
      sliced.endPos <= startPos
        ? startLine
        : startLine + countLineBreaks(file.content, startPos, trimmedBreakEnd);
    const hasMore = sliced.endPos < file.content.length;
    const nextLineOffset = countLineBreaks(file.content, 0, sliced.endPos);
    return {
      action: 'read',
      ...fileResult(file),
      content: sliced.content,
      startLine,
      endLine,
      nextCursor: hasMore ? encodeCursor(nextLineOffset, file.sha256, sliced.endPos) : null,
      totalLines,
      guidance: MEMORY_READ_GUIDANCE,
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

function assertNoThirdPartyFence(text: string | undefined): void {
  if (text === undefined) return;
  if (text.includes(ISSUE_FENCE_OPEN) || text.includes(MAIL_FENCE_OPEN)) {
    throw new HttpError(
      400,
      'invalid memory write: text quoted from a GitHub issue or mail fence is third-party data and cannot be saved as memory',
    );
  }
}
function writeResult(scope: MemoryScope, result: ReturnType<typeof writeMemoryDocumentAtomic>) {
  return {
    memoryId: memoryDocumentStableId(scope, result.document.relPath),
    path: result.document.relPath,
    version: result.document.sha256,
    previousVersion: result.before?.sha256 ?? null,
    changed: result.changed,
    redacted: result.redactedCount > 0,
    redactions: result.redactedCount,
    promptInjectionsSanitized: result.promptInjectionsSanitized,
  };
}

function skippedWriteResult(
  scope: MemoryScope,
  relPath: string,
  currentVersion: string | null,
  skippedAlreadyInInstructions: readonly string[],
) {
  return {
    memoryId: memoryDocumentStableId(scope, relPath),
    path: relPath,
    version: currentVersion ?? '',
    previousVersion: currentVersion,
    changed: false,
    redacted: false,
    redactions: 0,
    promptInjectionsSanitized: 0,
    ...(skippedAlreadyInInstructions.length > 0 ? { skippedAlreadyInInstructions } : {}),
  };
}

function finalizeWriteResult(
  deps: MemoryToolDeps,
  scope: MemoryScope,
  result: ReturnType<typeof writeMemoryDocumentAtomic>,
  conflicts?: {
    superseded?: readonly SupersededMemoryLine[];
    protectedConflicts?: readonly ProtectedMemoryConflict[];
    skippedAlreadyInInstructions?: readonly string[];
  },
) {
  const conflictFields = {
    ...(conflicts?.superseded !== undefined && conflicts.superseded.length > 0
      ? { superseded: conflicts.superseded }
      : {}),
    ...(conflicts?.protectedConflicts !== undefined && conflicts.protectedConflicts.length > 0
      ? { protectedConflicts: conflicts.protectedConflicts }
      : {}),
    ...(conflicts?.skippedAlreadyInInstructions !== undefined &&
    conflicts.skippedAlreadyInInstructions.length > 0
      ? { skippedAlreadyInInstructions: conflicts.skippedAlreadyInInstructions }
      : {}),
  };
  if (result.document.relPath === WORKSPACE_MARKERS.memoryIndex) {
    const rotated = rotateMemoryFileIfNeededSync(deps, {
      scope,
      relPath: WORKSPACE_MARKERS.memoryIndex,
      maxBytes: MEMORY_INDEX_MAX_BYTES,
      maxLines: MEMORY_INDEX_MAX_LINES,
    });
    purgeExpiredRemovedMemorySync(deps, { scope });
    const current =
      readMemoryDocument(deps.dataDir, scope, WORKSPACE_MARKERS.memoryIndex) ?? result.document;
    const liveBytes = Buffer.byteLength(current.content, 'utf8');
    const liveLines = logicalMemoryLineCount(current.content);
    const overLimitWarning =
      liveBytes > MEMORY_INDEX_MAX_BYTES || liveLines > MEMORY_INDEX_MAX_LINES
        ? `MEMORY.md exceeds session load limits (${MEMORY_INDEX_MAX_LINES} lines / ${MEMORY_INDEX_MAX_BYTES} bytes); lines past the limit are omitted at session start—move detailed notes into memory/<topic>.md files.`
        : undefined;
    return {
      ...writeResult(scope, result),
      ...conflictFields,
      version: current.sha256,
      ...(rotated.rotated ? { rotated: true, trimmedBytes: rotated.trimmedBytes } : {}),
      ...(overLimitWarning !== undefined ? { warning: overLimitWarning } : {}),
    };
  }
  return { ...writeResult(scope, result), ...conflictFields };
}

function copyWithinScope(
  deps: MemoryToolDeps,
  scope: MemoryScope,
  source: MemoryDiskFile,
  destinationPath: string,
  actor: MemoryWriteParams['actor'],
) {
  const destination = canonicalMemoryDocumentPath(destinationPath);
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
  assertNoThirdPartyFence(input.text);
  assertNoThirdPartyFence(input.newText);
  const projectInstructions =
    typeof scope.projectId === 'string'
      ? readProjectInstructions(deps.db, scope.teamId, scope.projectId)
      : null;
  if (input.op === 'append_index') {
    const text = input.text ?? input.newText;
    if (text === undefined || text.trim() === '')
      throw new HttpError(400, 'append_index requires text');
    const current = readMemoryDocument(deps.dataDir, scope, WORKSPACE_MARKERS.memoryIndex);
    if (input.baseVersion !== undefined && current?.sha256 !== input.baseVersion) {
      throw staleMemoryBase(WORKSPACE_MARKERS.memoryIndex, current?.sha256);
    }
    const filtered =
      projectInstructions !== null
        ? filterMemoryTextAgainstInstructions(text, projectInstructions)
        : { filteredText: text, skippedLines: [] };
    const existingStripped =
      projectInstructions !== null && current !== null
        ? stripDuplicateMemoryLines(current.content, projectInstructions)
        : { content: current?.content ?? '', removedLines: [] };
    if (filtered.filteredText === '' && existingStripped.removedLines.length === 0) {
      return skippedWriteResult(
        scope,
        WORKSPACE_MARKERS.memoryIndex,
        current?.sha256 ?? null,
        filtered.skippedLines,
      );
    }
    const scopeRoot = memoryScopeRoot(deps.dataDir, scope);
    const preWrite =
      filtered.filteredText !== ''
        ? resolvePreWriteConflicts({
            existingContent: existingStripped.content,
            incomingText: filtered.filteredText,
            relPath: WORKSPACE_MARKERS.memoryIndex,
            protectedHashes: protectedMemoryLineHashes(scopeRoot, WORKSPACE_MARKERS.memoryIndex),
          })
        : { content: existingStripped.content, superseded: [], protectedConflicts: [] };
    const nextContent =
      filtered.filteredText !== ''
        ? appended(preWrite.content, filtered.filteredText)
        : preWrite.content;
    const result = writeMemoryDocumentAtomic(deps, {
      scope,
      relPath: WORKSPACE_MARKERS.memoryIndex,
      content: nextContent,
      ...(input.baseVersion !== undefined
        ? { expectedBaseVersion: input.baseVersion }
        : current !== null
          ? { expectedBaseVersion: current.sha256 }
          : { createOnly: true }),
      ...(existingStripped.removedLines.length > 0 ? { actor: 'migration' as const } : actorInput),
    });
    return finalizeWriteResult(deps, scope, result, {
      ...preWrite,
      skippedAlreadyInInstructions: filtered.skippedLines,
    });
  }
  if (input.path === undefined) throw new HttpError(400, `memory ${input.op} requires path`);
  const relPath = canonicalMemoryDocumentPath(input.path);
  const current = readMemoryDocument(deps.dataDir, scope, relPath);
  if (input.op === 'create_file') {
    if (current !== null) throw new HttpError(409, `memory file ${relPath} already exists`);
    if (input.text === undefined) throw new HttpError(400, 'create_file requires text');
    if (
      relPath !== WORKSPACE_MARKERS.memoryIndex &&
      Buffer.byteLength(input.text, 'utf8') > MEMORY_TOPIC_MAX_BYTES
    ) {
      const plan = buildOversizedTopicGuidance(relPath, Buffer.byteLength(input.text, 'utf8'));
      throw new HttpError(400, plan.guidance, 'memory_topic_too_large', {
        code: 'MEMORY_TOPIC_TOO_LARGE',
      });
    }
    const filteredCreate =
      relPath === WORKSPACE_MARKERS.memoryIndex && projectInstructions !== null
        ? filterMemoryTextAgainstInstructions(input.text, projectInstructions)
        : { filteredText: input.text, skippedLines: [] };
    if (
      relPath === WORKSPACE_MARKERS.memoryIndex &&
      filteredCreate.skippedLines.length > 0 &&
      filteredCreate.filteredText === ''
    ) {
      return skippedWriteResult(scope, relPath, null, filteredCreate.skippedLines);
    }
    const result = writeMemoryDocumentAtomic(deps, {
      scope,
      relPath,
      content: filteredCreate.filteredText,
      createOnly: true,
      ...actorInput,
    });
    return finalizeWriteResult(deps, scope, result, {
      skippedAlreadyInInstructions: filteredCreate.skippedLines,
    });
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
    if (relPath === WORKSPACE_MARKERS.memoryIndex) {
      const result = writeMemoryDocumentAtomic(deps, {
        scope,
        relPath,
        content: '',
        expectedBaseVersion: input.baseVersion,
        ...actorInput,
      });
      return writeResult(scope, result);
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
      promptInjectionsSanitized: 0,
    };
  }
  if (input.op === 'rename' || input.op === 'move') {
    if (relPath === WORKSPACE_MARKERS.memoryIndex)
      throw new HttpError(400, 'MEMORY.md cannot move or rename');
    if (input.destination === undefined)
      throw new HttpError(400, `${input.op} requires destination`);
    const written = copyWithinScope(deps, scope, current, input.destination, input.actor);
    return {
      ...writeResult(scope, written),
      previousPath: relPath,
      previousVersion: current.sha256,
    };
  }
  if (input.op === 'replace' || input.op === 'insert' || input.op === 'append') {
    let content: string;
    let appendConflicts:
      | {
          superseded: readonly SupersededMemoryLine[];
          protectedConflicts: readonly ProtectedMemoryConflict[];
        }
      | undefined;
    let skippedAlreadyInInstructions: string[] = [];
    let removedExistingDoubles = false;
    if (input.op === 'append') {
      const text = input.text ?? input.newText;
      if (text === undefined) throw new HttpError(400, 'append requires text');
      const filtered =
        relPath === WORKSPACE_MARKERS.memoryIndex && projectInstructions !== null
          ? filterMemoryTextAgainstInstructions(text, projectInstructions)
          : { filteredText: text, skippedLines: [] };
      const existingStripped =
        relPath === WORKSPACE_MARKERS.memoryIndex && projectInstructions !== null
          ? stripDuplicateMemoryLines(current.content, projectInstructions)
          : { content: current.content, removedLines: [] };
      skippedAlreadyInInstructions = filtered.skippedLines;
      removedExistingDoubles = existingStripped.removedLines.length > 0;
      if (filtered.filteredText === '' && !removedExistingDoubles) {
        return skippedWriteResult(scope, relPath, current.sha256, skippedAlreadyInInstructions);
      }
      const scopeRoot = memoryScopeRoot(deps.dataDir, scope);
      const preWrite =
        filtered.filteredText !== ''
          ? resolvePreWriteConflicts({
              existingContent: existingStripped.content,
              incomingText: filtered.filteredText,
              relPath,
              protectedHashes: protectedMemoryLineHashes(scopeRoot, relPath),
            })
          : { content: existingStripped.content, superseded: [], protectedConflicts: [] };
      appendConflicts = preWrite;
      content =
        filtered.filteredText !== ''
          ? appended(preWrite.content, filtered.filteredText)
          : preWrite.content;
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
    if (
      relPath !== WORKSPACE_MARKERS.memoryIndex &&
      Buffer.byteLength(content, 'utf8') > MEMORY_TOPIC_MAX_BYTES
    ) {
      const plan = buildOversizedTopicGuidance(relPath, Buffer.byteLength(content, 'utf8'));
      throw new HttpError(400, plan.guidance, 'memory_topic_too_large', {
        code: 'MEMORY_TOPIC_TOO_LARGE',
      });
    }
    if (
      input.op !== 'append' &&
      relPath === WORKSPACE_MARKERS.memoryIndex &&
      projectInstructions !== null
    ) {
      const stripped = stripDuplicateMemoryLines(content, projectInstructions);
      if (stripped.removedLines.length > 0) {
        skippedAlreadyInInstructions = stripped.removedLines;
        content = stripped.content;
        if (content === current.content) {
          return skippedWriteResult(scope, relPath, current.sha256, skippedAlreadyInInstructions);
        }
      }
    }
    const result = writeMemoryDocumentAtomic(deps, {
      scope,
      relPath,
      content,
      expectedBaseVersion: input.baseVersion,
      ...(removedExistingDoubles ? { actor: 'migration' as const } : actorInput),
    });
    return finalizeWriteResult(deps, scope, result, {
      ...(appendConflicts ?? {}),
      skippedAlreadyInInstructions,
    });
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
