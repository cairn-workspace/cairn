import {
  type OarSessionKind,
  type OarSessionListResponse,
  type OarSessionStatus,
  oarSessionListResponseSchema,
  type StreamReadResponse,
  streamReadResponseSchema,
  type TaskShipConflictReason,
  type TaskShipResponse,
  taskShipConflictReasonSchema,
  taskShipResponseSchema,
} from '@cairn/shared';
import { fetchWithSession } from '../api/auth.js';

export type OarStreamViewKind = 'coordinator' | 'worker';

export interface ListOarSessionsOptions {
  kind?: OarSessionKind;
  status?: OarSessionStatus;
  limit?: number;
}

export interface ReadOarSessionRecordsOptions {
  viewKind: OarStreamViewKind;
  afterSeq?: number;
  beforeSeq?: number;
  limit?: number;
}

export interface SendOarWorkerInputOptions {
  text: string;
  clientMessageId: string;
}

export interface SendOarWorkerInputResponse {
  ok: true;
}

export class OarApiError extends Error {
  readonly status: number;
  /** The server's machine-readable `reason`, when its error body names one. */
  readonly reason: string | null;

  constructor(status: number, message: string, reason: string | null = null) {
    super(message);
    this.name = 'OarApiError';
    this.status = status;
    this.reason = reason;
  }
}

type FetchWithSession = typeof fetchWithSession;

function queryString(
  entries: ReadonlyArray<readonly [string, string | number | undefined]>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value !== undefined) params.set(key, String(value));
  }
  const query = params.toString();
  return query === '' ? '' : `?${query}`;
}

function errorReasonOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const reason = (body as Record<string, unknown>).reason;
  return typeof reason === 'string' && reason !== '' ? reason : null;
}

function errorMessageOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  for (const key of ['error', 'message']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

async function responseJson(
  path: string,
  fetcher: FetchWithSession,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await fetcher(path, { cache: 'no-store', ...init });
  if (!response.ok) {
    let message: string | null = null;
    let reason: string | null = null;
    try {
      const body: unknown = await response.json();
      message = errorMessageOf(body);
      reason = errorReasonOf(body);
    } catch {
      message = null;
    }
    const fallback =
      response.statusText.trim() === ''
        ? `OAR request failed with status ${response.status}`
        : response.statusText;
    throw new OarApiError(response.status, message ?? fallback, reason);
  }
  return response.json();
}

export async function listOarSessions(
  options: ListOarSessionsOptions = {},
  fetcher: FetchWithSession = fetchWithSession,
): Promise<OarSessionListResponse> {
  const query = queryString([
    ['kind', options.kind],
    ['status', options.status],
    ['limit', options.limit],
  ]);
  const body = await responseJson(`/api/oar/sessions${query}`, fetcher);
  return oarSessionListResponseSchema.parse(body);
}

export async function readOarSessionRecords(
  sessionId: string,
  options: ReadOarSessionRecordsOptions,
  fetcher: FetchWithSession = fetchWithSession,
): Promise<StreamReadResponse> {
  const query = queryString([
    ['viewKind', options.viewKind],
    ['afterSeq', options.afterSeq],
    ['beforeSeq', options.beforeSeq],
    ['limit', options.limit],
  ]);
  const path = `/api/oar/sessions/${encodeURIComponent(sessionId)}/records${query}`;
  const body = await responseJson(path, fetcher);
  return streamReadResponseSchema.parse(body);
}

export async function sendOarWorkerInput(
  sessionId: string,
  input: SendOarWorkerInputOptions,
  fetcher: FetchWithSession = fetchWithSession,
): Promise<SendOarWorkerInputResponse> {
  const path = `/api/oar/sessions/${encodeURIComponent(sessionId)}/input`;
  const body = await responseJson(path, fetcher, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: input.text, clientMessageId: input.clientMessageId }),
  });
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    (body as Record<string, unknown>).ok !== true
  ) {
    throw new Error('Malformed OAR worker input response');
  }
  return { ok: true };
}

/** What `POST /api/oar/sessions/:id/stop` did: `aborted` is false when the turn had already settled or is stopping. */
export interface StopOarWorkerResponse {
  aborted: boolean;
  status: string;
}

export async function stopOarWorker(
  sessionId: string,
  fetcher: FetchWithSession = fetchWithSession,
): Promise<StopOarWorkerResponse> {
  const path = `/api/oar/sessions/${encodeURIComponent(sessionId)}/stop`;
  const body = await responseJson(path, fetcher, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const record =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  if (
    record === null ||
    record.ok !== true ||
    typeof record.aborted !== 'boolean' ||
    typeof record.status !== 'string'
  ) {
    throw new Error('Malformed OAR worker stop response');
  }
  return { aborted: record.aborted, status: record.status };
}

/** Why `POST /api/oar/sessions/:id/ship` refused (its 409 `reason`), or null for any other failure. */
export function taskShipConflictOf(error: unknown): TaskShipConflictReason | null {
  if (!(error instanceof OarApiError) || error.status !== 409) return null;
  const parsed = taskShipConflictReasonSchema.safeParse(error.reason);
  return parsed.success ? parsed.data : null;
}

/** Starts a finished task's ship turn (s133): its progress arrives as the task's `ship` on the team stream. */
export async function shipOarSession(
  sessionId: string,
  fetcher: FetchWithSession = fetchWithSession,
): Promise<TaskShipResponse> {
  const path = `/api/oar/sessions/${encodeURIComponent(sessionId)}/ship`;
  const body = await responseJson(path, fetcher, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  return taskShipResponseSchema.parse(body);
}

export interface ContextBreakdownCategory {
  readonly name: string;
  readonly tokens: number;
  readonly kind: 'used' | 'deferred' | 'reserved' | 'free' | 'unknown';
}

export interface OarContextBreakdown {
  readonly tokens: number;
  readonly contextWindow: number;
  readonly categories: readonly ContextBreakdownCategory[];
}

export type SideQuestionResult =
  | { readonly kind: 'ok'; readonly answer: string }
  | { readonly kind: 'failed'; readonly reason: string };

export async function compactOarSession(
  sessionId: string,
  fetcher: FetchWithSession = fetchWithSession,
): Promise<{ ok: boolean; error?: string }> {
  const path = `/api/oar/sessions/${encodeURIComponent(sessionId)}` + '/compact';
  const body = (await responseJson(path, fetcher, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })) as { ok?: boolean; error?: string };
  return { ok: body.ok === true, ...(body.error !== undefined ? { error: body.error } : {}) };
}

export async function fetchOarContextBreakdown(
  sessionId: string,
  fetcher: FetchWithSession = fetchWithSession,
): Promise<OarContextBreakdown | null> {
  const path = `/api/oar/sessions/${encodeURIComponent(sessionId)}` + '/context-breakdown';
  const body = (await responseJson(path, fetcher)) as { breakdown?: OarContextBreakdown | null };
  return body.breakdown ?? null;
}

export async function switchOarSessionModel(
  sessionId: string,
  input: { model?: string; effort?: string },
  fetcher: FetchWithSession = fetchWithSession,
): Promise<{ ok: boolean; results?: Record<string, unknown> }> {
  const path = `/api/oar/sessions/${encodeURIComponent(sessionId)}/model`;
  return (await responseJson(path, fetcher, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })) as { ok: boolean; results?: Record<string, unknown> };
}

export async function askOarSideQuestion(
  sessionId: string,
  input: { question: string; model?: string },
  fetcher: FetchWithSession = fetchWithSession,
): Promise<SideQuestionResult> {
  const path = `/api/oar/sessions/${encodeURIComponent(sessionId)}/side-question`;
  const body = (await responseJson(path, fetcher, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })) as { ok?: boolean; result?: SideQuestionResult; error?: string };
  if (body.ok && body.result) return body.result;
  return { kind: 'failed', reason: body.error ?? 'side_question_failed' };
}
