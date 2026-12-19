import { createContext, type ReactNode, useCallback, useContext, useMemo, useRef } from 'react';
import { type WorkspaceFileSource, workspaceFileKey } from '../../api/workspace-file.js';
import { parseSentReply } from '../../coordinator/reply-source-highlight.js';
import { chiefStreamRowKey, type GroupedRow } from '../../coordinator/thread-activity.js';
import { fileReferenceParts, wholeFileReference } from '../../detail/segments.js';
import { type ChatBlock, parseChatMarkdown } from '../../lib/markdown.js';
import { parseAttachmentTokens, splitDraft } from '../../overlay/attachment-paste.js';
import type { DocSegment } from '../../types/records.js';
import {
  type FileTarget,
  type MediaGallery,
  mediaKindOf,
  normalizeMediaGallery,
  type OpenFile,
  OpenFileContext,
} from '../file-pane.js';

export { normalizeMediaGallery };

export interface MediaGalleryEntry extends FileTarget {
  scopeId?: string;
}

export type WorkspaceMediaSource = WorkspaceFileSource & { mentions: ReadonlySet<string> };

interface MediaGalleryResolver {
  openWithScope: (
    target: FileTarget,
    scopeId: string | undefined,
    fromThreadId?: string | null,
  ) => void;
}

const MediaGalleryResolverContext = createContext<MediaGalleryResolver | null>(null);

function toFileTarget(entry: FileTarget): FileTarget {
  return { name: entry.name, key: entry.key };
}

function makeEntry(target: FileTarget, scopeId?: string): MediaGalleryEntry {
  return scopeId === undefined
    ? { name: target.name, key: target.key }
    : { name: target.name, key: target.key, scopeId };
}

function pushMedia(
  out: MediaGalleryEntry[],
  seenKeys: Set<string>,
  target: FileTarget,
  scopeId?: string,
): void {
  if (target.key === '' || mediaKindOf(target) === null) return;
  if (seenKeys.has(target.key)) return;
  seenKeys.add(target.key);
  out.push(makeEntry(target, scopeId));
}

function collectSegmentsMedia(
  segments: readonly DocSegment[],
  fileSource: WorkspaceMediaSource | null,
  out: MediaGalleryEntry[],
  seenKeys: Set<string>,
  scopeId?: string,
): void {
  for (const seg of segments) {
    if (seg.workspaceFile && fileSource?.mentions.has(seg.workspaceFile.path)) {
      const path = seg.workspaceFile.path;
      pushMedia(out, seenKeys, { name: path, key: workspaceFileKey(fileSource, path) }, scopeId);
      continue;
    }
    if (
      seg.style === 'code' &&
      fileSource !== null &&
      wholeFileReference(seg.text, true) &&
      fileSource.mentions.has(seg.text)
    ) {
      pushMedia(
        out,
        seenKeys,
        { name: seg.text, key: workspaceFileKey(fileSource, seg.text) },
        scopeId,
      );
      continue;
    }
    if (seg.style === 'attachment' && seg.attachmentKey != null) {
      pushMedia(out, seenKeys, { name: seg.text, key: seg.attachmentKey }, scopeId);
      continue;
    }
    if ((seg.style == null || seg.style === 'strong') && fileSource !== null) {
      for (const part of fileReferenceParts(seg.text)) {
        if (part.path !== undefined && fileSource.mentions.has(part.path)) {
          pushMedia(
            out,
            seenKeys,
            { name: part.path, key: workspaceFileKey(fileSource, part.path) },
            scopeId,
          );
        }
      }
    }
  }
}

function collectBlocksMedia(
  blocks: readonly ChatBlock[],
  fileSource: WorkspaceMediaSource | null,
  out: MediaGalleryEntry[],
  seenKeys: Set<string>,
  scopeId?: string,
): void {
  for (const block of blocks) {
    switch (block.kind) {
      case 'attachment':
        pushMedia(out, seenKeys, { name: block.name, key: block.key }, scopeId);
        break;
      case 'image-compare':
        for (const item of block.items) {
          pushMedia(out, seenKeys, item, scopeId);
        }
        break;
      case 'images':
      case 'para':
      case 'head':
        collectSegmentsMedia(block.segments, fileSource, out, seenKeys, scopeId);
        break;
      case 'quote':
        collectBlocksMedia(block.blocks, fileSource, out, seenKeys, scopeId);
        break;
      case 'list':
        for (const item of block.items) {
          collectBlocksMedia(item.blocks, fileSource, out, seenKeys, scopeId);
        }
        break;
      case 'tasks':
        for (const item of block.items) {
          collectSegmentsMedia(item.segments, fileSource, out, seenKeys, scopeId);
          collectBlocksMedia(item.blocks, fileSource, out, seenKeys, scopeId);
        }
        break;
      case 'table':
        for (const cell of block.header) {
          collectSegmentsMedia(cell, fileSource, out, seenKeys, scopeId);
        }
        for (const row of block.rows) {
          for (const cell of row) {
            collectSegmentsMedia(cell, fileSource, out, seenKeys, scopeId);
          }
        }
        break;
      default:
        break;
    }
  }
}

export function extractSegmentsMedia(
  segments: readonly DocSegment[],
  fileSource: WorkspaceMediaSource | null = null,
  scopeId?: string,
): MediaGalleryEntry[] {
  const out: MediaGalleryEntry[] = [];
  collectSegmentsMedia(segments, fileSource, out, new Set<string>(), scopeId);
  return out;
}

export function extractMarkdownMedia(
  markdown: string,
  fileSource: WorkspaceMediaSource | null = null,
  scopeId?: string,
): MediaGalleryEntry[] {
  if (markdown === '' || (!markdown.includes('attachment:') && fileSource === null)) {
    return [];
  }
  const out: MediaGalleryEntry[] = [];
  collectBlocksMedia(parseChatMarkdown(markdown), fileSource, out, new Set<string>(), scopeId);
  return out;
}

export function extractChiefStreamMedia(
  rows: readonly GroupedRow[],
  conversationId: string | null,
): MediaGalleryEntry[] {
  const out: MediaGalleryEntry[] = [];
  for (const entry of rows) {
    const { item } = entry;
    const scopeId = String(chiefStreamRowKey(item, entry.i));
    if (item.kind === 'user') {
      const seenKeys = new Set<string>();
      const reply = parseSentReply(item.text);
      const shown = reply?.body ?? item.markdown;
      const split = splitDraft(shown ?? item.text);
      const sentFiles = parseAttachmentTokens(split.tokens.join('\n'));
      for (const file of sentFiles) {
        pushMedia(out, seenKeys, file, scopeId);
      }
      const bubbleText = sentFiles.length > 0 ? split.text.trim() : split.text;
      if (shown != null && bubbleText !== '') {
        collectBlocksMedia(parseChatMarkdown(bubbleText), null, out, seenKeys, scopeId);
      }
      continue;
    }
    if (item.kind === 'robot') {
      if (item.plain !== undefined || item.markdown == null) continue;
      const fileSource: WorkspaceMediaSource | null =
        item.workspaceFileLinks === true &&
        item.id != null &&
        conversationId !== null &&
        item.workspaceFilePaths !== undefined
          ? {
              conversationId,
              messageId: item.id,
              mentions: new Set(item.workspaceFilePaths),
            }
          : null;
      out.push(...extractMarkdownMedia(item.markdown, fileSource, scopeId));
      continue;
    }
    if (item.kind === 'question') {
      if (item.status !== 'answered' || item.answers === null) continue;
      const seenKeys = new Set<string>();
      for (const answer of item.answers) {
        for (const att of parseAttachmentTokens((answer.attachments ?? []).join('\n'))) {
          pushMedia(out, seenKeys, att, scopeId);
        }
      }
      continue;
    }
    if (
      item.kind === 'streaming' &&
      item.blocked !== true &&
      item.queueWait === undefined &&
      item.text != null &&
      item.text !== ''
    ) {
      out.push(...extractMarkdownMedia(item.text, null, scopeId));
    }
  }
  return out;
}

export function extractMarkdownListMedia(
  entries: readonly { scopeId: string; markdown: string }[],
): MediaGalleryEntry[] {
  const out: MediaGalleryEntry[] = [];
  for (const entry of entries) {
    out.push(...extractMarkdownMedia(entry.markdown, null, entry.scopeId));
  }
  return out;
}

export function resolveMediaGallery(
  entries: readonly MediaGalleryEntry[],
  target: FileTarget,
  scopeId?: string,
): MediaGallery {
  const mediaEntries = entries.filter((entry) => mediaKindOf(entry) !== null);
  const exactIndex =
    scopeId === undefined
      ? -1
      : mediaEntries.findIndex((entry) => entry.scopeId === scopeId && entry.key === target.key);
  const keyIndex =
    exactIndex >= 0 ? exactIndex : mediaEntries.findIndex((entry) => entry.key === target.key);
  if (keyIndex < 0) {
    return { items: [toFileTarget(target)], index: 0 };
  }
  return {
    items: mediaEntries.map(toFileTarget),
    index: keyIndex,
  };
}

export function MediaGalleryScope({
  getItems,
  mode = 'replace',
  children,
}: {
  getItems: () => readonly MediaGalleryEntry[];
  mode?: 'replace' | 'fallback';
  children: ReactNode;
}) {
  const outerResolver = useContext(MediaGalleryResolverContext);
  const parentOpenFile = useContext(OpenFileContext);
  const getItemsRef = useRef(getItems);
  getItemsRef.current = getItems;
  const parentOpenFileRef = useRef(parentOpenFile);
  parentOpenFileRef.current = parentOpenFile;

  const openWithScope = useCallback(
    (target: FileTarget, scopeId: string | undefined, fromThreadId?: string | null) => {
      const open = parentOpenFileRef.current;
      if (open === undefined) return;
      if (mediaKindOf(target) === null) {
        open(target, fromThreadId);
        return;
      }
      open(target, fromThreadId, resolveMediaGallery(getItemsRef.current(), target, scopeId));
    },
    [],
  );

  const openFile = useCallback<OpenFile>((target, fromThreadId, gallery, options) => {
    const open = parentOpenFileRef.current;
    if (open === undefined) return;
    if (gallery !== undefined || mediaKindOf(target) === null) {
      open(target, fromThreadId, gallery, options);
      return;
    }
    open(target, fromThreadId, resolveMediaGallery(getItemsRef.current(), target), options);
  }, []);

  const hasParent = parentOpenFile !== undefined;
  const resolverValue = useMemo<MediaGalleryResolver | null>(
    () => (hasParent ? { openWithScope } : null),
    [hasParent, openWithScope],
  );

  if (mode === 'fallback' && outerResolver !== null) {
    return <>{children}</>;
  }

  return (
    <MediaGalleryResolverContext.Provider value={resolverValue}>
      <OpenFileContext.Provider value={hasParent ? openFile : undefined}>
        {children}
      </OpenFileContext.Provider>
    </MediaGalleryResolverContext.Provider>
  );
}

export function MediaItemScope({ scopeId, children }: { scopeId: string; children: ReactNode }) {
  const resolver = useContext(MediaGalleryResolverContext);
  const parentOpenFile = useContext(OpenFileContext);
  const parentOpenFileRef = useRef(parentOpenFile);
  parentOpenFileRef.current = parentOpenFile;

  const openFile = useCallback<OpenFile>(
    (target, fromThreadId, gallery, options) => {
      if (resolver !== null && gallery === undefined && mediaKindOf(target) !== null) {
        resolver.openWithScope(target, scopeId, fromThreadId);
        return;
      }
      parentOpenFileRef.current?.(target, fromThreadId, gallery, options);
    },
    [resolver, scopeId],
  );

  if (resolver === null || parentOpenFile === undefined) {
    return <>{children}</>;
  }

  return <OpenFileContext.Provider value={openFile}>{children}</OpenFileContext.Provider>;
}
