import {
  type OarSessionKind,
  type OarSessionListResponse,
  type OarSessionStatus,
  oarSessionListResponseSchema,
  type StreamReadResponse,
  streamReadResponseSchema,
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

  constructor(status: number, message: string) {
    super(message);
    this.name = 'OarApiError';
    this.status = status;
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
    try {
      message = errorMessageOf(await response.json());
    } catch {
      message = null;
    }
    const fallback =
      response.statusText.trim() === ''
        ? `OAR request failed with status ${response.status}`
        : response.statusText;
    throw new OarApiError(response.status, message ?? fallback);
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
