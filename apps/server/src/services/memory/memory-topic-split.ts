import { WORKSPACE_MARKERS } from '@cairn/shared';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  canonicalMemoryDocumentPath,
  type MemoryScope,
  splitMemoryLines,
} from './memory-file-layout.js';
import {
  type MemoryFileDeps,
  type MemoryWriteActor,
  readMemoryDocument,
  writeMemoryDocumentAtomic,
} from './memory-files.js';

export const MEMORY_TOPIC_MAX_BYTES = 64 * 1024;

export interface MemoryTopicSplitPlan {
  readonly relPath: string;
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly excessBytes: number;
  readonly suggestedArchivePath: string;
  readonly guidance: string;
}

export interface MemoryTopicSplitResult {
  readonly split: boolean;
  readonly activePath: string;
  readonly activeBytes: number;
  readonly activeVersion: string;
  readonly archivePaths: string[];
  readonly archiveVersions: ReadonlyArray<{ readonly relPath: string; readonly sha256: string }>;
  readonly archivedBytes: number;
}

function topicArchiveStem(relPath: string): string {
  const withoutPrefix = relPath.startsWith('memory/') ? relPath.slice('memory/'.length) : relPath;
  const stem = withoutPrefix.replace(/\.md$/i, '');
  return stem.replace(/-archive-\d{4}-\d{2}-\d{2}(?:-part-\d+)?$/i, '');
}

export function buildOversizedTopicGuidance(
  relPath: string,
  totalBytes: number,
  now = nowMs(),
  maxBytes = MEMORY_TOPIC_MAX_BYTES,
): MemoryTopicSplitPlan {
  const dateTag = new Date(now).toISOString().slice(0, 10);
  const stem = topicArchiveStem(relPath);
  const suggestedArchivePath = `memory/${stem}-archive-${dateTag}.md`;
  const excessBytes = Math.max(0, totalBytes - maxBytes);
  const guidance =
    `memory topic file ${relPath} is ${totalBytes} bytes (${excessBytes} bytes over ${maxBytes}-byte limit); ` +
    `archive older entries into ${suggestedArchivePath} or split into smaller topic files under memory/`;
  return { relPath, totalBytes, maxBytes, excessBytes, suggestedArchivePath, guidance };
}

function pickUniqueArchivePath(
  dataDir: string,
  scope: MemoryScope,
  stem: string,
  dateTag: string,
  startPart: number,
): { relPath: string; nextPart: number } {
  let part = startPart;
  for (;;) {
    const suffix = part === 1 ? '' : `-part-${part}`;
    const candidate = canonicalMemoryDocumentPath(`memory/${stem}-archive-${dateTag}${suffix}.md`);
    if (readMemoryDocument(dataDir, scope, candidate) === null) {
      return { relPath: candidate, nextPart: part + 1 };
    }
    part += 1;
  }
}

export function splitOversizedMemoryTopic(
  deps: MemoryFileDeps,
  options: {
    readonly scope: MemoryScope;
    readonly relPath: string;
    readonly content?: string;
    readonly maxBytes?: number;
    readonly now?: number;
    readonly actor?: MemoryWriteActor['actor'];
    readonly expectedBaseVersion?: string;
  },
): MemoryTopicSplitResult {
  const relPath = canonicalMemoryDocumentPath(options.relPath);
  if (relPath === WORKSPACE_MARKERS.memoryIndex) {
    throw new HttpError(400, 'splitOversizedMemoryTopic only applies to memory/<topic>.md files');
  }
  const maxBytes = options.maxBytes ?? MEMORY_TOPIC_MAX_BYTES;
  const now = options.now ?? nowMs();
  const actor = options.actor ?? 'coordinator';
  const existing = readMemoryDocument(deps.dataDir, options.scope, relPath);
  const sourceContent = options.content ?? existing?.content ?? '';
  const totalBytes = Buffer.byteLength(sourceContent, 'utf8');

  if (totalBytes <= maxBytes) {
    if (
      existing === null ||
      (options.content !== undefined && options.content !== existing.content)
    ) {
      const written = writeMemoryDocumentAtomic(deps, {
        scope: options.scope,
        relPath,
        content: sourceContent,
        ...(options.expectedBaseVersion !== undefined
          ? { expectedBaseVersion: options.expectedBaseVersion }
          : existing !== null
            ? { expectedBaseVersion: existing.sha256 }
            : { createOnly: true }),
        actor,
      });
      return {
        split: false,
        activePath: relPath,
        activeBytes: Buffer.byteLength(written.document.content, 'utf8'),
        activeVersion: written.document.sha256,
        archivePaths: [],
        archiveVersions: [],
        archivedBytes: 0,
      };
    }
    return {
      split: false,
      activePath: relPath,
      activeBytes: totalBytes,
      activeVersion: existing.sha256,
      archivePaths: [],
      archiveVersions: [],
      archivedBytes: 0,
    };
  }

  const rawLines = splitMemoryLines(sourceContent);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const heading =
    rawLines.length > 0 && rawLines[0]?.trim().startsWith('#') ? (rawLines.shift() ?? '') : null;

  const targetActiveBytes = Math.max(1024, Math.floor(maxBytes * 0.75));
  const keptTail: string[] = [];
  let keptBytes = heading !== null ? Buffer.byteLength(`${heading}\n`, 'utf8') + 256 : 256;
  let splitIndex = rawLines.length;
  for (let i = rawLines.length - 1; i >= 0; i -= 1) {
    const line = rawLines[i] ?? '';
    const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    if (keptTail.length > 0 && keptBytes + lineBytes > targetActiveBytes) break;
    keptTail.push(line);
    keptBytes += lineBytes;
    splitIndex = i;
  }
  keptTail.reverse();
  const overflowLines = rawLines.slice(0, splitIndex);
  if (overflowLines.length === 0 && keptTail.length > 1) {
    const first = keptTail.shift();
    if (first !== undefined) overflowLines.push(first);
  }

  const dateTag = new Date(now).toISOString().slice(0, 10);
  const stem = topicArchiveStem(relPath);
  const archivePaths: string[] = [];
  const archiveVersions: Array<{ relPath: string; sha256: string }> = [];
  let archivedBytes = 0;
  let nextPart = 1;
  const archiveHeader = `# Archive of ${relPath} (${dateTag})`;
  const chunkLimit = Math.max(1024, maxBytes - 512);
  let currentChunk: string[] = [];
  let currentChunkBytes = Buffer.byteLength(`${archiveHeader}\n`, 'utf8');

  const flushChunk = () => {
    if (currentChunk.length === 0) return;
    const picked = pickUniqueArchivePath(deps.dataDir, options.scope, stem, dateTag, nextPart);
    nextPart = picked.nextPart;
    const chunkContent = `${[archiveHeader, ...currentChunk].join('\n')}\n`;
    const writtenArchive = writeMemoryDocumentAtomic(deps, {
      scope: options.scope,
      relPath: picked.relPath,
      content: chunkContent,
      createOnly: true,
      actor,
    });
    archivePaths.push(picked.relPath);
    archiveVersions.push({ relPath: picked.relPath, sha256: writtenArchive.document.sha256 });
    archivedBytes += Buffer.byteLength(writtenArchive.document.content, 'utf8');
    currentChunk = [];
    currentChunkBytes = Buffer.byteLength(`${archiveHeader}\n`, 'utf8');
  };

  for (const line of overflowLines) {
    const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    if (currentChunk.length > 0 && currentChunkBytes + lineBytes > chunkLimit) {
      flushChunk();
    }
    currentChunk.push(line);
    currentChunkBytes += lineBytes;
  }
  flushChunk();

  const pointerLines = archivePaths.map(
    (ap) => `- Archived earlier notes (${dateTag}): [${ap}](${ap})`,
  );
  const activeLines = [...(heading !== null ? [heading] : []), ...pointerLines, ...keptTail];
  while (
    activeLines.length > (heading !== null ? 1 : 0) + pointerLines.length + 1 &&
    Buffer.byteLength(`${activeLines.join('\n')}\n`, 'utf8') > maxBytes
  ) {
    activeLines.splice((heading !== null ? 1 : 0) + pointerLines.length, 1);
  }
  const activeContent = `${activeLines.join('\n')}\n`;
  const writtenActive = writeMemoryDocumentAtomic(deps, {
    scope: options.scope,
    relPath,
    content: activeContent,
    ...(options.expectedBaseVersion !== undefined
      ? { expectedBaseVersion: options.expectedBaseVersion }
      : existing !== null
        ? { expectedBaseVersion: existing.sha256 }
        : { createOnly: true }),
    actor,
  });

  return {
    split: true,
    activePath: relPath,
    activeBytes: Buffer.byteLength(writtenActive.document.content, 'utf8'),
    activeVersion: writtenActive.document.sha256,
    archivePaths,
    archiveVersions,
    archivedBytes,
  };
}
