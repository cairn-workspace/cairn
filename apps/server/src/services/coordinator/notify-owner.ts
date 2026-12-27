import type { HostToolDefinition } from '@cairn/oar-runtime';
import type { Db } from '../../db/client.js';
import { HttpError } from '../../lib/errors.js';

const OWNER_NOTIFY_DEDUPE_TTL_MS = 24 * 60 * 60_000;
const OWNER_NOTIFY_DEDUPE_MAX_ENTRIES = 1000;

interface OwnerNotifyState {
  readonly activeTurnNotifications: Map<string, string[]>;
  readonly seenDedupeKeys: Map<string, number>;
}

const stateByDb = new WeakMap<Db, OwnerNotifyState>();

function stateFor(db: Db): OwnerNotifyState {
  let state = stateByDb.get(db);
  if (state === undefined) {
    state = {
      activeTurnNotifications: new Map<string, string[]>(),
      seenDedupeKeys: new Map<string, number>(),
    };
    stateByDb.set(db, state);
  }
  return state;
}

function pruneExpiredDedupeKeys(seenDedupeKeys: Map<string, number>, now: number): void {
  for (const [key, expiresAt] of seenDedupeKeys) {
    if (expiresAt <= now) seenDedupeKeys.delete(key);
  }
  while (seenDedupeKeys.size > OWNER_NOTIFY_DEDUPE_MAX_ENTRIES) {
    const oldest = seenDedupeKeys.keys().next().value;
    if (oldest === undefined) break;
    seenDedupeKeys.delete(oldest);
  }
}

export function beginTurnOwnerNotifications(db: Db, threadId: string): void {
  stateFor(db).activeTurnNotifications.set(threadId, []);
}

export function drainTurnOwnerNotifications(db: Db, threadId: string): string[] {
  const { activeTurnNotifications } = stateFor(db);
  const collected = activeTurnNotifications.get(threadId) ?? [];
  activeTurnNotifications.delete(threadId);
  return collected;
}

export function recordTurnOwnerNotification(input: {
  readonly db: Db;
  readonly teamId: string;
  readonly threadId: string;
  readonly message: string;
  readonly dedupeKey?: string;
  readonly now?: number;
}): {
  readonly ok: true;
  readonly delivered: boolean;
  readonly deduplicated: boolean;
  readonly dedupeKey?: string;
} {
  const trimmedMessage = input.message.trim();
  if (trimmedMessage === '') {
    throw new HttpError(400, 'notify_owner requires a non-empty message');
  }
  const trimmedKey =
    typeof input.dedupeKey === 'string' && input.dedupeKey.trim() !== ''
      ? input.dedupeKey.trim()
      : undefined;
  const at = input.now ?? Date.now();
  const { activeTurnNotifications, seenDedupeKeys } = stateFor(input.db);
  pruneExpiredDedupeKeys(seenDedupeKeys, at);
  if (trimmedKey !== undefined) {
    const compositeKey = `${input.teamId}:${input.threadId}:${trimmedKey}`;
    const existingExpiry = seenDedupeKeys.get(compositeKey);
    if (existingExpiry !== undefined && existingExpiry > at) {
      return { ok: true, delivered: false, deduplicated: true, dedupeKey: trimmedKey };
    }
    seenDedupeKeys.set(compositeKey, at + OWNER_NOTIFY_DEDUPE_TTL_MS);
  }
  const bucket = activeTurnNotifications.get(input.threadId);
  if (bucket !== undefined) {
    bucket.push(trimmedMessage);
  } else {
    activeTurnNotifications.set(input.threadId, [trimmedMessage]);
  }
  return {
    ok: true,
    delivered: true,
    deduplicated: false,
    ...(trimmedKey !== undefined ? { dedupeKey: trimmedKey } : {}),
  };
}

export function notifyOwnerTool(deps: {
  readonly db: Db;
  readonly teamId: string;
  readonly threadId?: string | null;
}): HostToolDefinition {
  return {
    name: 'notify_owner',
    description:
      'Explicitly deliver an actionable alert or status update to the owner during a scheduled automation_wake turn. Automation wakes are silent by default; call notify_owner only when something needs the owner’s attention. Optional dedupeKey suppresses duplicate alerts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['message'],
      properties: {
        message: {
          type: 'string',
          description: 'Concise plain-text or Markdown alert/update to surface to the owner.',
        },
        dedupeKey: {
          type: 'string',
          description: 'Optional deduplication key to suppress repeated identical alerts.',
        },
      },
    },
    invoke: (args: Record<string, unknown>) => {
      if (deps.threadId == null || deps.threadId.trim() === '') {
        throw new HttpError(400, 'notify_owner requires a Coordinator thread');
      }
      const message = typeof args.message === 'string' ? args.message : '';
      const dedupeKey = typeof args.dedupeKey === 'string' ? args.dedupeKey : undefined;
      return Promise.resolve(
        recordTurnOwnerNotification({
          db: deps.db,
          teamId: deps.teamId,
          threadId: deps.threadId,
          message,
          ...(dedupeKey !== undefined ? { dedupeKey } : {}),
        }),
      );
    },
  };
}
