import { readFileSync } from 'node:fs';
import { type OarPreparing, oarPreparingSchema } from '@cairn/shared';
import { sameFileIdentity, statFingerprint } from './oar-stream-file-io.js';
import {
  type OarSessionStreamMetadata,
  oarSessionStreamMetadataSchema,
  type StreamFileFingerprint,
} from './oar-stream-store-types.js';

export interface OarSessionMetaExecution {
  readonly model: string | null;
  readonly preparing: OarPreparing | undefined;
}

interface CachedSessionMetaEntry {
  readonly fingerprint: StreamFileFingerprint;
  readonly metadata: OarSessionStreamMetadata | null;
  readonly execution: OarSessionMetaExecution;
}

const MAX_CACHED_SESSION_META = 1024;
const EMPTY_EXECUTION: OarSessionMetaExecution = { model: null, preparing: undefined };
const cache = new Map<string, CachedSessionMetaEntry>();

function touchEntry(path: string, entry: CachedSessionMetaEntry): void {
  cache.delete(path);
  cache.set(path, entry);
  while (cache.size > MAX_CACHED_SESSION_META) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function parseMetaExecution(raw: unknown): OarSessionMetaExecution {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return EMPTY_EXECUTION;
  }
  const record = raw as Record<string, unknown>;
  const model =
    typeof record.model === 'string' && record.model.trim() !== '' ? record.model.trim() : null;
  const preparingParsed = oarPreparingSchema.safeParse(record.preparing);
  return {
    model,
    preparing: preparingParsed.success ? preparingParsed.data : undefined,
  };
}

function readEntry(path: string): CachedSessionMetaEntry | null {
  let fp: StreamFileFingerprint | null;
  try {
    fp = statFingerprint(path);
  } catch {
    cache.delete(path);
    return null;
  }
  if (fp === null) {
    cache.delete(path);
    return null;
  }
  const existing = cache.get(path);
  if (existing !== undefined && sameFileIdentity(existing.fingerprint, fp)) {
    touchEntry(path, existing);
    return existing;
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const validated = oarSessionStreamMetadataSchema.safeParse(parsed);
    const entry: CachedSessionMetaEntry = {
      fingerprint: fp,
      metadata: validated.success ? validated.data : null,
      execution: parseMetaExecution(parsed),
    };
    touchEntry(path, entry);
    return entry;
  } catch {
    cache.delete(path);
    return null;
  }
}

export function readCachedOarSessionMetadata(path: string): OarSessionStreamMetadata | null {
  return readEntry(path)?.metadata ?? null;
}

export function readCachedOarSessionMetaExecution(path: string): OarSessionMetaExecution {
  return readEntry(path)?.execution ?? EMPTY_EXECUTION;
}

export function seedOarSessionMetadataCache(path: string, rawWritten: unknown): void {
  let fp: StreamFileFingerprint | null;
  try {
    fp = statFingerprint(path);
  } catch {
    cache.delete(path);
    return;
  }
  if (fp === null) {
    cache.delete(path);
    return;
  }
  const validated = oarSessionStreamMetadataSchema.safeParse(rawWritten);
  touchEntry(path, {
    fingerprint: fp,
    metadata: validated.success ? validated.data : null,
    execution: parseMetaExecution(rawWritten),
  });
}
