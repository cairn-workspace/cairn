import { type WorkspaceFileResult, workspaceFileResultSchema } from '@cairn/shared';
import { ApiError } from './api-error.js';
import { fetchWithSession } from './auth.js';
import { api } from './client.js';

export interface WorkspaceFileSource {
  conversationId: string;
  messageId: string;
}

export interface WorkspaceFileRef extends WorkspaceFileSource {
  path: string;
}

export type WorkspaceFileOutcome = WorkspaceFileResult | { status: 'offline' };
export type WorkspaceFileNotice = Exclude<WorkspaceFileOutcome['status'], 'ok'>;

/** A file a reply names opens in the file panel under this key; it carries the row the runner reads it from. */
const KEY_PREFIX = 'workspace:';

export function workspaceFileKey(source: WorkspaceFileSource, path: string): string {
  return `${KEY_PREFIX}${encodeURIComponent(source.conversationId)}/${encodeURIComponent(source.messageId)}/${encodeURIComponent(path)}`;
}

export function isWorkspaceFileKey(key: string): boolean {
  return key.startsWith(KEY_PREFIX);
}

export function workspaceFileOfKey(key: string): WorkspaceFileRef | null {
  if (!isWorkspaceFileKey(key)) return null;
  const parts = key.slice(KEY_PREFIX.length).split('/');
  if (parts.length !== 3 || parts.some((part) => part === '')) return null;
  try {
    const [conversationId, messageId, path] = parts.map(decodeURIComponent) as [
      string,
      string,
      string,
    ];
    return { conversationId, messageId, path };
  } catch {
    return null;
  }
}

function messageFileUrl(source: WorkspaceFileSource): string {
  return `/api/conversations/${encodeURIComponent(source.conversationId)}/messages/${encodeURIComponent(source.messageId)}/file`;
}

/** The file's bytes with their Content-Type, read through the runner (Range answers 206). */
export function workspaceFileRawUrl(ref: WorkspaceFileRef): string {
  return `${messageFileUrl(ref)}/raw?path=${encodeURIComponent(ref.path)}`;
}

const UNAVAILABLE: WorkspaceFileOutcome = { status: 'unavailable' };

function classify(body: unknown): WorkspaceFileOutcome {
  const result = workspaceFileResultSchema.safeParse(body);
  if (result.success) return result.data;
  const status = (body as { status?: unknown } | null)?.status;
  return status === 'offline' ? { status } : UNAVAILABLE;
}

export async function readWorkspaceFile(
  source: WorkspaceFileSource,
  path: string,
  signal: AbortSignal,
): Promise<WorkspaceFileOutcome> {
  try {
    return classify(await api.post<unknown>(messageFileUrl(source), { path }, signal));
  } catch (error) {
    return error instanceof ApiError ? classify(error.data) : UNAVAILABLE;
  }
}

export class WorkspaceFileProblem extends Error {
  constructor(readonly notice: WorkspaceFileNotice) {
    super(`workspace file ${notice}`);
  }
}

export async function readWorkspaceFileText(
  ref: WorkspaceFileRef,
  signal: AbortSignal,
): Promise<string> {
  const outcome = await readWorkspaceFile(ref, ref.path, signal);
  if (outcome.status === 'ok') return outcome.text;
  throw new WorkspaceFileProblem(outcome.status);
}

const NOTICE_BY_HTTP: Partial<Record<number, WorkspaceFileNotice>> = {
  410: 'gone',
  415: 'unsupported',
  503: 'offline',
};

/** Why a file's bytes did not play or draw: asks its URL once, for the first byte only. */
export async function mediaFileProblem(url: string): Promise<WorkspaceFileNotice> {
  try {
    const response = await fetchWithSession(url, { headers: { Range: 'bytes=0-0' } });
    if (response.ok) return 'unsupported';
    const body: unknown = await response.json().catch(() => null);
    const status = (body as { status?: unknown } | null)?.status;
    if (status === 'gone' || status === 'offline' || status === 'unsupported') return status;
    if (status === 'unavailable') return 'unavailable';
    return NOTICE_BY_HTTP[response.status] ?? 'unavailable';
  } catch {
    return 'unavailable';
  }
}
