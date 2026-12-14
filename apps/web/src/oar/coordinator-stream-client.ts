import { type StreamRecord, streamRecordSchema } from '@cairn/shared';
import { fetchWithSession } from '../api/auth.js';
import { OarApiError } from './api.js';
import { displayItemOfStreamRecord, type OarStreamDisplayItem } from './stream-model.js';

export type CoordinatorThreadFetcher = (path: string, init?: RequestInit) => Promise<Response>;

type UnknownObject = Record<string, unknown>;

function isObject(value: unknown): value is UnknownObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessageOf(body: unknown): string | null {
  if (!isObject(body)) return null;
  for (const key of ['error', 'message']) {
    const value = body[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

export function coordinatorThreadRecordsPath(threadId: string): string {
  return `/api/oar/coordinator/threads/${encodeURIComponent(threadId)}/records`;
}

export function coordinatorSessionRecordsPath(sessionId: string): string {
  return `/api/oar/sessions/${encodeURIComponent(sessionId)}/records`;
}

export interface CoordinatorThreadPageOptions {
  /** Read records older than this `globalSeq` (backward paging). */
  beforeSeq?: number;
  /** Bounded page size; the server keeps its own 200-row default when omitted. */
  limit?: number;
  /** Real OAR `session.kind = 'coordinator'` id, when known. */
  sessionId?: string;
}

export interface CoordinatorThreadStreamPage {
  records: StreamRecord[];
  items: OarStreamDisplayItem[];
  /** Older history exists before the earliest record in this page. */
  hasMore: boolean;
  /** `globalSeq` to pass as `beforeSeq` on the next backward page, or `null`. */
  nextBeforeSeq: number | null;
}

function coordinatorThreadRecordsQuery(
  options: CoordinatorThreadPageOptions,
  viewKind?: 'coordinator',
): string {
  const params = new URLSearchParams();
  if (viewKind !== undefined) params.set('viewKind', viewKind);
  if (options.beforeSeq !== undefined) params.set('beforeSeq', String(options.beforeSeq));
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  const query = params.toString();
  return query === '' ? '' : `?${query}`;
}

function parseCoordinatorRecords(body: unknown): StreamRecord[] {
  if (
    !isObject(body) ||
    (typeof body.threadId !== 'string' && typeof body.sessionId !== 'string') ||
    !Array.isArray(body.records)
  ) {
    throw new Error('Malformed Coordinator stream response');
  }
  return body.records.map((record, index) => {
    const parsed = streamRecordSchema.safeParse(record);
    if (!parsed.success) {
      throw new Error(`Malformed Coordinator stream record at index ${index}`);
    }
    return parsed.data;
  });
}

async function fetchJsonOrThrow(path: string, fetcher: CoordinatorThreadFetcher): Promise<unknown> {
  const response = await fetcher(path, { cache: 'no-store' });
  if (!response.ok) {
    let message: string | null = null;
    try {
      message = errorMessageOf(await response.json());
    } catch {
      message = null;
    }
    const fallback =
      response.statusText.trim() === ''
        ? `Coordinator stream request failed with status ${response.status}`
        : response.statusText;
    throw new OarApiError(response.status, message ?? fallback);
  }
  try {
    return await response.json();
  } catch {
    throw new Error('Malformed Coordinator stream response');
  }
}

export async function fetchCoordinatorThreadStreamPage(
  threadId: string,
  options: CoordinatorThreadPageOptions = {},
  fetcher: CoordinatorThreadFetcher = fetchWithSession,
): Promise<CoordinatorThreadStreamPage> {
  if (threadId.trim() === '') {
    throw new Error('Coordinator thread id is required');
  }
  let body: unknown;
  if (options.sessionId !== undefined && options.sessionId.trim() !== '') {
    const sessionPath = `${coordinatorSessionRecordsPath(options.sessionId)}${coordinatorThreadRecordsQuery(options, 'coordinator')}`;
    body = await fetchJsonOrThrow(sessionPath, fetcher);
  } else {
    const threadPath = `${coordinatorThreadRecordsPath(threadId)}${coordinatorThreadRecordsQuery(options)}`;
    try {
      body = await fetchJsonOrThrow(threadPath, fetcher);
    } catch (error) {
      if (error instanceof OarApiError && error.status === 404) {
        const sessionPath = `${coordinatorSessionRecordsPath(threadId)}${coordinatorThreadRecordsQuery(options, 'coordinator')}`;
        body = await fetchJsonOrThrow(sessionPath, fetcher);
      } else {
        throw error;
      }
    }
  }
  const records = parseCoordinatorRecords(body);
  const nextBeforeFromBody =
    isObject(body) && typeof body.nextBeforeSeq === 'number' && Number.isFinite(body.nextBeforeSeq)
      ? body.nextBeforeSeq
      : null;
  const hasMore = isObject(body) && (body.hasMore === true || nextBeforeFromBody !== null);
  const nextBeforeSeq =
    nextBeforeFromBody ?? (hasMore && records[0] !== undefined ? records[0].globalSeq : null);
  return {
    records,
    items: coordinatorStreamItems(records),
    hasMore,
    nextBeforeSeq,
  };
}

// Plan B: coordinator records render through the same display pipeline as worker records.
export function coordinatorStreamItems(records: readonly StreamRecord[]): OarStreamDisplayItem[] {
  return records.map(displayItemOfStreamRecord);
}
