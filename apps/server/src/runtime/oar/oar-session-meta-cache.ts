import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type OarPreparing, oarPreparingSchema } from '@cairn/shared';
import { sameFileIdentity, statFingerprint } from './oar-stream-file-io.js';
import {
  type OarSessionStreamMetadata,
  oarSessionStreamMetadataSchema,
  type StreamFileFingerprint,
} from './oar-stream-store-types.js';

export interface OarSessionTodoMeta {
  readonly model: string | null;
  readonly accountId: string | null;
  readonly preparing: OarPreparing | undefined;
}

interface CachedSessionMetaEntry {
  readonly fingerprint: StreamFileFingerprint;
  readonly metadata: OarSessionStreamMetadata | null;
  readonly todoMeta: OarSessionTodoMeta;
}

const MAX_CACHED_SESSION_META = 1024;
const EMPTY_TODO_META: OarSessionTodoMeta = { model: null, accountId: null, preparing: undefined };
const metaCache = new Map<string, CachedSessionMetaEntry>();

function touchEntry(key: string, entry: CachedSessionMetaEntry): void {
  metaCache.delete(key);
  metaCache.set(key, entry);
  while (metaCache.size > MAX_CACHED_SESSION_META) {
    const oldest = metaCache.keys().next().value;
    if (oldest === undefined) break;
    metaCache.delete(oldest);
  }
}

function parseTodoMeta(raw: unknown): OarSessionTodoMeta {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return EMPTY_TODO_META;
  }
  const record = raw as Record<string, unknown>;
  const model =
    typeof record.model === 'string' && record.model.trim() !== '' ? record.model.trim() : null;
  const rawAccountId =
    typeof record.accountId === 'string' && record.accountId.trim() !== ''
      ? record.accountId.trim()
      : typeof record.nativeSessionAccountId === 'string' &&
          record.nativeSessionAccountId.trim() !== ''
        ? record.nativeSessionAccountId.trim()
        : null;
  const preparingParsed = oarPreparingSchema.safeParse(record.preparing);
  return {
    model,
    accountId: rawAccountId,
    preparing: preparingParsed.success ? preparingParsed.data : undefined,
  };
}

function readEntry(path: string): CachedSessionMetaEntry | null {
  const key = resolve(path);
  let fp: StreamFileFingerprint | null;
  try {
    fp = statFingerprint(key);
  } catch {
    metaCache.delete(key);
    return null;
  }
  if (fp === null) {
    metaCache.delete(key);
    return null;
  }
  const existing = metaCache.get(key);
  if (existing !== undefined && sameFileIdentity(existing.fingerprint, fp)) {
    touchEntry(key, existing);
    return existing;
  }
  try {
    const parsed = JSON.parse(readFileSync(key, 'utf8')) as unknown;
    const validated = oarSessionStreamMetadataSchema.safeParse(parsed);
    const entry: CachedSessionMetaEntry = {
      fingerprint: fp,
      metadata: validated.success ? validated.data : null,
      todoMeta: parseTodoMeta(parsed),
    };
    touchEntry(key, entry);
    return entry;
  } catch {
    metaCache.delete(key);
    return null;
  }
}

export function readCachedOarSessionMetadata(path: string): OarSessionStreamMetadata | null {
  return readEntry(path)?.metadata ?? null;
}

export function readCachedOarSessionMetaExecution(path: string): OarSessionTodoMeta {
  return readEntry(path)?.todoMeta ?? EMPTY_TODO_META;
}

export function seedOarSessionMetadataCache(path: string, rawWritten: unknown): void {
  const key = resolve(path);
  let fp: StreamFileFingerprint | null;
  try {
    fp = statFingerprint(key);
  } catch {
    metaCache.delete(key);
    return;
  }
  if (fp === null) {
    metaCache.delete(key);
    return;
  }
  const validated = oarSessionStreamMetadataSchema.safeParse(rawWritten);
  touchEntry(key, {
    fingerprint: fp,
    metadata: validated.success ? validated.data : null,
    todoMeta: parseTodoMeta(rawWritten),
  });
}
