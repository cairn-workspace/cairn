import { resolveScenario } from '@fixtures/scenario.js';
import {
  type QueryClient,
  type UseQueryResult,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useLocation } from 'react-router';
import { fetchWithSession } from '../api/auth.js';
import { useLiveData } from '../api/provider.js';
import {
  isWorkspaceFileKey,
  readWorkspaceFileText,
  workspaceFileOfKey,
  workspaceFileRawUrl,
} from '../api/workspace-file.js';
import { attachmentIdFromKey } from '../detail/attachment-chip.js';
import { isInlineArtifactKey } from './artifact/inline-artifact.js';
import {
  type DocumentPreview,
  type FileViewerKind,
  fileExtOf,
  kindFor,
} from './artifact/viewers/file-kind.js';
import { attachmentUrl } from './file-pane.js';

export type { DocumentPreview };

const TILE_PREVIEW_LINES = 8;

export class DocumentPreviewUnavailable extends Error {}

async function fetchAttachmentText(url: string, fallbackText?: string): Promise<string> {
  try {
    const res = await fetchWithSession(url);
    if (!res.ok) throw new Error(`attachment read failed: ${res.status}`);
    return res.text();
  } catch (error) {
    if (fallbackText !== undefined) return fallbackText;
    throw error;
  }
}

const DOCUMENT_UNAVAILABLE_STATUSES = new Set([413, 415, 422]);

async function fetchDocumentPreview(url: string): Promise<DocumentPreview> {
  const res = await fetchWithSession(`${url}/document-preview`);
  if (DOCUMENT_UNAVAILABLE_STATUSES.has(res.status))
    throw new DocumentPreviewUnavailable(`document preview unavailable: ${res.status}`);
  if (!res.ok) throw new Error(`document preview failed: ${res.status}`);
  return (await res.json()) as DocumentPreview;
}

async function fetchAttachmentSize(url: string): Promise<number | null> {
  const res = await fetchWithSession(url, { method: 'HEAD' });
  const length = res.ok ? Number(res.headers.get('content-length')) : Number.NaN;
  return Number.isFinite(length) && length > 0 ? length : null;
}

/** The prefix of a file's text query: resetting it makes the next view read the file again. */
export function fileTextQueryKey(key: string): readonly unknown[] {
  return ['attachment-text', key];
}

export function findCachedAttachmentText(qc: QueryClient, key: string): string | undefined {
  if (isInlineArtifactKey(key) || isWorkspaceFileKey(key)) return undefined;
  const targetId = attachmentIdFromKey(key);
  if (targetId === '') return undefined;
  for (const [queryKey, data] of qc.getQueriesData<string>({ queryKey: ['attachment-text'] })) {
    if (typeof data !== 'string') continue;
    const entryKey = queryKey[1];
    if (typeof entryKey !== 'string') continue;
    if (isInlineArtifactKey(entryKey) || isWorkspaceFileKey(entryKey)) continue;
    if (attachmentIdFromKey(entryKey) === targetId) return data;
  }
  return undefined;
}

export interface AttachmentFiles {
  kind: FileViewerKind;
  live: boolean;
  url: string;
  src: string;
  fixture: { text?: string; src?: string; document?: DocumentPreview } | undefined;
  downloadHref: string;
  text: UseQueryResult<string>;
  document: UseQueryResult<DocumentPreview>;
  readsText: boolean;
  readsDocument: boolean;
}

export function useAttachmentFiles(
  key: string,
  {
    size = false,
    tile = false,
    fallbackText,
    name,
  }: { size?: boolean; tile?: boolean; fallbackText?: string; name?: string } = {},
): AttachmentFiles & { size: number | undefined } {
  const qc = useQueryClient();
  const { live } = useLiveData();
  const { search } = useLocation();
  const inline = isInlineArtifactKey(key);
  const workspace = workspaceFileOfKey(key);
  const keyKind = kindFor(key);
  const kind =
    keyKind === 'binary' && name !== undefined
      ? kindFor(name)
      : // A runner file without an extension (Makefile, bin/setup) is read as text, and says so when it is not.
        workspace !== null && keyKind === 'binary' && fileExtOf(workspace.path) === ''
        ? 'text'
        : keyKind;
  const fixture =
    live || workspace !== null
      ? undefined
      : resolveScenario(new URLSearchParams(search)).attachments?.[attachmentIdFromKey(key)];
  const url = workspace !== null ? workspaceFileRawUrl(workspace) : attachmentUrl(key);
  const fixtureText = fixture?.text;
  const readsText =
    (kind === 'markdown' || kind === 'text' || (kind === 'svg' && !tile)) &&
    (!tile || live || fixtureText !== undefined);
  const cachedStoredText =
    live && !inline && workspace === null ? findCachedAttachmentText(qc, key) : undefined;
  const resolvedFallbackText = fallbackText ?? cachedStoredText;
  const text = useQuery({
    queryKey: [
      ...fileTextQueryKey(key),
      fixtureText ?? null,
      inline ? (fallbackText ?? null) : null,
    ],
    queryFn: ({ signal }) => {
      if (fixtureText !== undefined) return Promise.resolve(fixtureText);
      if (workspace !== null) return readWorkspaceFileText(workspace, signal);
      if (inline) {
        return fallbackText !== undefined
          ? Promise.resolve(fallbackText)
          : Promise.reject(new Error('inline document unavailable'));
      }
      if (cachedStoredText !== undefined) return Promise.resolve(cachedStoredText);
      return fetchAttachmentText(url, resolvedFallbackText);
    },
    ...(cachedStoredText !== undefined
      ? { initialData: cachedStoredText }
      : fallbackText !== undefined
        ? { placeholderData: fallbackText }
        : {}),
    enabled: readsText,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    retryOnMount: false,
  });
  const fixtureDocument = fixture?.document;
  const readsDocument =
    kind === 'document' && workspace === null && !inline && (live || fixtureDocument !== undefined);
  const document = useQuery({
    queryKey: ['attachment-document-preview', key, fixtureDocument ?? null],
    queryFn: () =>
      fixtureDocument !== undefined ? Promise.resolve(fixtureDocument) : fetchDocumentPreview(url),
    enabled: readsDocument,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    retryOnMount: false,
  });
  const sizeQ = useQuery({
    queryKey: ['attachment-size', key],
    queryFn: () => fetchAttachmentSize(url),
    enabled: size && live && !inline && workspace === null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    retryOnMount: false,
  });
  const inlineText = fixtureText ?? (inline ? fallbackText : undefined);
  const downloadHref =
    fixture?.src ??
    (inlineText !== undefined
      ? `data:text/plain;charset=utf-8,${encodeURIComponent(inlineText)}`
      : inline
        ? ''
        : workspace !== null
          ? url
          : `${url}?download=1`);
  return {
    kind,
    live,
    url,
    src: fixture?.src ?? url,
    fixture,
    downloadHref,
    text,
    document,
    readsText,
    readsDocument,
    size: sizeQ.data ?? undefined,
  };
}

export function useFilePreviewLines(key: string): string[] | undefined {
  const files = useAttachmentFiles(key, { tile: true });
  if (files.kind === 'markdown' || files.kind === 'text') {
    const text = files.text.data;
    return text === undefined
      ? undefined
      : text
          .split('\n')
          .filter((line) => line.trim() !== '')
          .slice(0, TILE_PREVIEW_LINES);
  }
  if (files.kind === 'document') {
    const preview = files.document.data;
    if (preview === undefined) return undefined;
    const lines = [
      ...(preview.kind === 'spreadsheet' ? [] : [preview.title]),
      ...preview.sections.flatMap((section) => section.lines),
    ];
    return lines.filter((line) => line.trim() !== '').slice(0, TILE_PREVIEW_LINES);
  }
  return undefined;
}
