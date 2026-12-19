import { QUEUED_MESSAGE_CANCELLED } from '@cairn/shared';
import { ApiError } from '../api/client.js';
import { onConnectionRestored } from '../api/connection-state.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import { randomId } from '../lib/random-id.js';
import { SendTimeoutError, ServerUnreachableError } from '../lib/send-errors.js';
import type { ChiefStreamItem } from '../types/records.js';

export type OutboxState = 'sending' | 'failed' | 'sent';

export type TaskSendMode = 'reply' | 'queue' | 'stop-and-send';

export interface TaskSend {
  todoId: string;
  mode: TaskSendMode;
}

export interface OutboxEntry {
  key: string;
  scope: string | null;
  threadId: string | null;
  projectId: string | null;
  text: string;
  designCommentIds?: readonly string[];
  task?: TaskSend;
  state: OutboxState;
  messageId: string | null;
  createdAt: number;
  unsaved?: true;
  noticeDone?: true;
}

export interface StoredOutboxEntry {
  key: string;
  scope: string;
  owner: string;
  threadId: string | null;
  projectId: string | null;
  text: string;
  designCommentIds?: readonly string[];
  task?: TaskSend;
  state: 'sending' | 'failed';
  createdAt: number;
}

export interface OutboxStore {
  put(entry: StoredOutboxEntry): Promise<void>;
  putIfPresent(entry: StoredOutboxEntry): Promise<void>;
  remove(key: string): Promise<void>;
  load(): Promise<readonly StoredOutboxEntry[]>;
}

export interface OutboxOwner {
  id: string;
  live(): Promise<ReadonlySet<string>>;
}

export interface Delivered {
  threadId: string;
  messageId: string | null;
}

export type Deliver = (entry: OutboxEntry, signal?: AbortSignal) => Promise<Delivered>;

export type SendFailed = (entry: OutboxEntry, error: unknown) => void;

export interface UnsentSends {
  failed: readonly OutboxEntry[];
  retry: (outboxKey: string) => void;
  discard: (outboxKey: string) => string | null;
  acknowledge?: (outboxKey: string) => void;
}

export interface Outbox {
  subscribe(listener: () => void): () => void;
  entries(): readonly OutboxEntry[];
  enqueue(
    input: {
      scope: string | null;
      threadId: string | null;
      projectId: string | null;
      text: string;
      designCommentIds?: readonly string[];
      task?: TaskSend;
    },
    deliver: Deliver,
    options?: { awaitRefetch?: boolean; onFailed?: SendFailed },
  ): string;
  retry(key: string): void;
  discard(key: string): OutboxEntry | null;
  acknowledge(key: string): void;
  land(key: string, messageId: string): void;
  landKnown(loaded: ReadonlyMap<string, string>): void;
  markRefetched(key: string): void;
  sentKey(messageId: string): string | null;
  settle(
    threadId: string | null,
    known: ReadonlySet<string>,
    belongs?: (entry: OutboxEntry) => boolean,
  ): void;
  resume(
    scope: string,
    deliver: Deliver,
    options?: { onFailed?: SendFailed; awaitRefetch?: (entry: OutboxEntry) => boolean },
  ): Promise<void>;
}

export function reportedByOutbox(error: unknown): never {
  markErrorSurfaced(error);
  throw error;
}

export const RESEND_WINDOW_MS = 10 * 60_000;

export const SEND_TIMEOUT_MS = 30_000;

const RETRY_BASE_MS = 500;

const RETRY_MAX_MS = 10_000;

const LOAD_TIMEOUT_MS = 5_000;

const KNOWN_LOADED_LIMIT = 500;

const unstored: OutboxStore = {
  put: () => Promise.resolve(),
  putIfPresent: () => Promise.resolve(),
  remove: () => Promise.resolve(),
  load: () => Promise.resolve([]),
};

const solitary: OutboxOwner = { id: 'page', live: () => Promise.resolve(new Set()) };

function settled<T>(request: IDBRequest<T> | IDBTransaction): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    if (request instanceof IDBTransaction) {
      request.oncomplete = () => resolve(undefined);
      request.onabort = request.onerror = () => reject(request.error);
    } else {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }
  });
}

export function indexedDbOutboxStore(name = 'cairn-chief-outbox'): OutboxStore {
  let opened: Promise<IDBDatabase> | null = null;
  const database = () => {
    if (opened !== null) return opened;
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('entries', { keyPath: 'key' });
    opened = new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () => reject(request.error);
    });
    opened.then(
      (db) => {
        db.onclose = () => {
          opened = null;
        };
      },
      () => {
        opened = null;
      },
    );
    return opened;
  };
  const write = async (change: (entries: IDBObjectStore) => void) => {
    const tx = (await database()).transaction('entries', 'readwrite');
    change(tx.objectStore('entries'));
    await settled(tx);
  };
  return {
    put: (entry) => write((entries) => entries.put(entry)),
    putIfPresent: (entry) =>
      write((entries) => {
        const read = entries.getKey(entry.key);
        read.onsuccess = () => {
          if (read.result !== undefined) entries.put(entry);
        };
      }),
    remove: (key) => write((entries) => entries.delete(key)),
    load: async () => {
      const read = (await database()).transaction('entries').objectStore('entries').getAll();
      return ((await settled(read)) ?? []) as StoredOutboxEntry[];
    },
  };
}

const OWNER_LOCK = 'cairn-chief-outbox:';

export function pageLockOwner(): OutboxOwner {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (locks === undefined) return solitary;
  const id = randomId();
  void locks
    .request(`${OWNER_LOCK}${id}`, () => new Promise<never>(() => {}))
    .catch((error) => {
      console.debug('cairn: recoverable operation failed', error);
    });
  return {
    id,
    live: async () =>
      new Set(
        ((await locks.query()).held ?? []).flatMap((lock) =>
          lock.name?.startsWith(OWNER_LOCK) ? [lock.name.slice(OWNER_LOCK.length)] : [],
        ),
      ),
  };
}

function withdrawnFromQueue(error: unknown): boolean {
  return error instanceof ApiError && error.reason === QUEUED_MESSAGE_CANCELLED;
}

const OUTAGE_STATUSES = new Set([502, 503, 504]);

function isOutage(error: unknown): boolean {
  if (error instanceof ServerUnreachableError) return true;
  return (
    error instanceof ApiError &&
    OUTAGE_STATUSES.has(error.status) &&
    (error.reason === undefined || error.reason === '')
  );
}

function isRetryable(error: unknown): boolean {
  return error instanceof SendTimeoutError || isOutage(error);
}

function conversationOf(
  entry: Pick<OutboxEntry, 'scope' | 'threadId' | 'projectId' | 'task'>,
): string {
  if (entry.task !== undefined) return `task:${entry.task.todoId}`;
  return entry.threadId === null
    ? `new:${entry.scope}:${entry.projectId}`
    : `thread:${entry.scope}:${entry.threadId}`;
}

export function createOutbox({
  now = Date.now,
  mintKey = randomId,
  store = unstored,
  owner = solitary,
  writeTimeoutMs = 1000,
  sendTimeoutMs = SEND_TIMEOUT_MS,
  retryBaseMs = RETRY_BASE_MS,
  retryMaxMs = RETRY_MAX_MS,
  reconnect,
}: {
  now?: () => number;
  mintKey?: () => string;
  store?: OutboxStore;
  owner?: OutboxOwner;
  writeTimeoutMs?: number;
  sendTimeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  reconnect?: (retry: () => void) => () => void;
} = {}): Outbox {
  let list: readonly OutboxEntry[] = [];
  let loading: Promise<unknown> | null = null;
  const lanes = new Map<string, Promise<void>>();
  const laneAliases = new Map<string, string>();
  const resumed = new Map<string, Promise<void>>();
  const sentKeys = new Map<string, string>();
  const pendingRefetchKeys = new Set<string>();
  const retryWaits = new Map<string, { timer: ReturnType<typeof setTimeout>; wake: () => void }>();
  const plans = new Map<string, { deliver: Deliver; onFailed: SendFailed | undefined }>();
  const knownLoaded = new Map<string, string>();
  const recordKnownLoaded = (key: string, messageId: string) => {
    if (knownLoaded.has(key)) knownLoaded.delete(key);
    knownLoaded.set(key, messageId);
    if (knownLoaded.size > KNOWN_LOADED_LIMIT) {
      const oldest = knownLoaded.keys().next().value;
      if (oldest !== undefined) knownLoaded.delete(oldest);
    }
  };
  const listeners = new Set<() => void>();
  const rowOf = (entry: OutboxEntry, state: StoredOutboxEntry['state']) =>
    entry.scope === null
      ? null
      : {
          key: entry.key,
          scope: entry.scope,
          owner: owner.id,
          threadId: entry.threadId,
          projectId: entry.projectId,
          text: entry.text,
          ...(entry.designCommentIds !== undefined
            ? { designCommentIds: entry.designCommentIds }
            : {}),
          ...(entry.task !== undefined ? { task: entry.task } : {}),
          state,
          createdAt: entry.createdAt,
        };
  const unwritten = new Set<string>();
  const bounded = (write: Promise<void>) =>
    Promise.race([
      write.then(
        () => true,
        (error) => {
          console.debug('cairn: recoverable operation failed', error);
          return false;
        },
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), writeTimeoutMs)),
    ]);
  const keep = async (entry: OutboxEntry, state: StoredOutboxEntry['state']) => {
    const row = rowOf(entry, state);
    if (row === null) return;
    if (await bounded(store.put(row))) unwritten.delete(entry.key);
    else unwritten.add(entry.key);
  };
  const amend = async (entry: OutboxEntry, state: StoredOutboxEntry['state']) => {
    const row = rowOf(entry, state);
    if (row === null) return true;
    return (await bounded(store.putIfPresent(row))) && !unwritten.has(entry.key);
  };
  const forget = (key: string) => {
    void store.remove(key).catch((error) => {
      console.debug('cairn: recoverable operation failed', error);
    });
  };
  const replace = (next: readonly OutboxEntry[]) => {
    list = next;
    for (const listener of listeners) listener();
  };
  const drop = (key: string) => {
    cancelRetry(key);
    plans.delete(key);
    pendingRefetchKeys.delete(key);
    replace(list.filter((candidate) => candidate.key !== key));
    forget(key);
  };
  const sendingEntry = (key: string) => {
    const entry = list.find((candidate) => candidate.key === key);
    return entry?.state === 'sending' ? entry : null;
  };
  const laneOf = (entry: OutboxEntry) => {
    const own = conversationOf(entry);
    return laneAliases.get(own) ?? own;
  };
  const withinTimeout = async (entry: OutboxEntry, deliver: Deliver) => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new SendTimeoutError();
        controller.abort(error);
        reject(error);
      }, sendTimeoutMs);
    });
    try {
      return await Promise.race([deliver(entry, controller.signal), expired]);
    } finally {
      clearTimeout(timer);
    }
  };
  const fail = async (key: string, error: unknown, onFailed: SendFailed | undefined) => {
    const failing = sendingEntry(key);
    if (failing === null) return;
    const saved = await amend(failing, 'failed');
    const current = sendingEntry(key);
    if (current === null) return;
    const failed: OutboxEntry = {
      ...current,
      state: 'failed',
      ...(saved ? {} : { unsaved: true as const }),
    };
    replace(list.map((other) => (other === current ? failed : other)));
    onFailed?.(failed, error);
  };
  const accept = (entry: OutboxEntry, delivered: Delivered) => {
    const key = entry.key;
    const lane = laneOf(entry);
    if (delivered.threadId !== entry.threadId)
      laneAliases.set(conversationOf({ ...entry, threadId: delivered.threadId }), lane);
    replace(
      list.map((other) =>
        other.key === key
          ? {
              ...other,
              state: 'sent',
              threadId: delivered.threadId,
              messageId: delivered.messageId ?? other.messageId,
            }
          : other.state !== 'sent' &&
              other.threadId === null &&
              entry.threadId === null &&
              other.projectId === entry.projectId &&
              other.scope === entry.scope
            ? { ...other, threadId: delivered.threadId }
            : other,
      ),
    );
    plans.delete(key);
    forget(key);
  };
  const send = async (key: string, deliver: Deliver, onFailed?: SendFailed) => {
    for (let attempt = 0; ; attempt += 1) {
      const entry = sendingEntry(key);
      if (entry === null) return;
      try {
        const delivered = await withinTimeout(entry, deliver);
        if (delivered.messageId !== null) sentKeys.set(delivered.messageId, key);
        accept(entry, delivered);
        return;
      } catch (error) {
        if (isRetryable(error)) {
          await keep(entry, 'sending');
          await pauseBeforeRetry(key, attempt);
          continue;
        }
        if (withdrawnFromQueue(error)) drop(key);
        else await fail(key, error, onFailed);
        return;
      }
    }
  };
  const chain = (lane: string, work: () => Promise<void>) => {
    lanes.set(
      lane,
      (lanes.get(lane) ?? Promise.resolve()).then(work).catch((error) => {
        console.debug('cairn: recoverable operation failed', error);
      }),
    );
  };
  const cancelRetry = (key: string) => {
    const waiting = retryWaits.get(key);
    if (waiting === undefined) return;
    clearTimeout(waiting.timer);
    waiting.wake();
  };
  const pauseBeforeRetry = (key: string, attempt: number) =>
    new Promise<void>((resolve) => {
      const wake = () => {
        retryWaits.delete(key);
        resolve();
      };
      const delay = Math.min(retryBaseMs * 2 ** attempt, retryMaxMs);
      retryWaits.set(key, { timer: setTimeout(wake, delay), wake });
    });
  const retryPending = () => {
    for (const key of [...retryWaits.keys()]) cancelRetry(key);
  };
  reconnect?.(retryPending);
  const landEntry = (key: string, messageId: string) => {
    cancelRetry(key);
    plans.delete(key);
    recordKnownLoaded(key, messageId);
    pendingRefetchKeys.delete(key);
    const entry = list.find((candidate) => candidate.key === key);
    if (entry === undefined) return;
    sentKeys.set(messageId, key);
    replace(
      list.map((other) => (other === entry ? { ...other, state: 'sent', messageId } : other)),
    );
    forget(key);
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    entries: () => list,
    enqueue(input, deliver, options) {
      const key = mintKey();
      if (options?.awaitRefetch === true) pendingRefetchKeys.add(key);
      const entry: OutboxEntry = {
        ...input,
        key,
        state: 'sending',
        messageId: null,
        createdAt: now(),
      };
      plans.set(key, { deliver, onFailed: options?.onFailed });
      replace([...list, entry]);
      const written = keep(entry, 'sending');
      const start = () => {
        const lane = laneOf(entry);
        chain(lane, async () => {
          await written;
          await send(key, deliver, options?.onFailed);
        });
      };
      if (loading === null) start();
      else void loading.then(start);
      return key;
    },
    retry(key) {
      const entry = list.find((candidate) => candidate.key === key);
      const plan = plans.get(key);
      if (entry?.state !== 'failed' || plan === undefined) return;
      const revived: OutboxEntry = { ...entry, state: 'sending' };
      delete revived.noticeDone;
      replace(list.map((other) => (other === entry ? revived : other)));
      void keep(revived, 'sending');
      const lane = laneOf(revived);
      chain(lane, async () => {
        await send(key, plan.deliver, plan.onFailed);
      });
    },
    acknowledge(key) {
      const entry = list.find((candidate) => candidate.key === key);
      if (entry?.state !== 'failed' || entry.noticeDone === true) return;
      replace(
        list.map((other) => (other === entry ? { ...other, noticeDone: true as const } : other)),
      );
    },
    discard(key) {
      const entry = list.find((candidate) => candidate.key === key);
      if (entry?.state !== 'failed') return null;
      drop(key);
      return entry;
    },
    land: landEntry,
    landKnown(loaded) {
      for (const [key, messageId] of loaded) {
        recordKnownLoaded(key, messageId);
        if (list.some((candidate) => candidate.key === key)) landEntry(key, messageId);
      }
    },
    markRefetched(key) {
      if (!pendingRefetchKeys.delete(key)) return;
      for (const listener of listeners) listener();
    },
    sentKey: (messageId) => sentKeys.get(messageId) ?? null,
    settle(threadId, known, belongs) {
      const kept = list.filter(
        (entry) =>
          (belongs !== undefined && !belongs(entry)) ||
          entry.state !== 'sent' ||
          pendingRefetchKeys.has(entry.key) ||
          (entry.threadId === threadId && entry.messageId !== null && !known.has(entry.messageId)),
      );
      if (kept.length !== list.length) replace(kept);
    },
    resume(scope, deliver, options) {
      const started = resumed.get(scope);
      if (started !== undefined) return started;
      const place = async () => {
        const [rows, live] = await Promise.all([store.load(), owner.live()]);
        const held = new Set(list.map((entry) => entry.key));
        const orphaned = rows.filter(
          (row) => row.scope === scope && !held.has(row.key) && !live.has(row.owner),
        );
        const resendable = (row: StoredOutboxEntry) =>
          row.state === 'sending' || row.state === 'failed';
        for (const row of orphaned) if (!resendable(row)) forget(row.key);
        const restored = orphaned.filter(resendable).toSorted((a, b) => a.createdAt - b.createdAt);
        const entryOf = ({ owner: _owner, state, ...row }: StoredOutboxEntry): OutboxEntry => {
          const tooOld = state === 'sending' && now() - row.createdAt > RESEND_WINDOW_MS;
          return {
            ...row,
            state: state === 'sending' && !tooOld ? 'sending' : 'failed',
            messageId: null,
          };
        };
        const onRecord = new Set(
          restored.filter((row) => row.state === 'failed').map((row) => row.key),
        );
        const unsent: OutboxEntry[] = [];
        const writes: Promise<void>[] = [];
        for (const row of restored) {
          const entry = entryOf(row);
          const knownMessageId = knownLoaded.get(row.key);
          if (knownMessageId !== undefined) {
            sentKeys.set(knownMessageId, row.key);
            forget(row.key);
            continue;
          }
          unsent.push(entry);
          writes.push(keep(entry, entry.state === 'sending' ? 'sending' : 'failed'));
        }
        const written = Promise.all(writes);
        for (const entry of unsent) {
          plans.set(entry.key, { deliver, onFailed: options?.onFailed });
          if (entry.state !== 'sending') continue;
          if (options?.awaitRefetch?.(entry) === true) pendingRefetchKeys.add(entry.key);
          const lane = laneOf(entry);
          chain(lane, async () => {
            await written;
            await send(entry.key, deliver, options?.onFailed);
          });
        }
        if (unsent.length > 0)
          replace([
            ...unsent.map((entry) =>
              onRecord.has(entry.key) ? { ...entry, noticeDone: true as const } : entry,
            ),
            ...list,
          ]);
      };
      const run = place().catch((error) => {
        console.debug('cairn: recoverable operation failed', error);
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited: Promise<void> = Promise.race([
        run,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, LOAD_TIMEOUT_MS);
        }),
      ]).then(() => {
        clearTimeout(timer);
        if (loading === waited) loading = null;
      });
      loading = waited;
      resumed.set(scope, run);
      return run;
    },
  };
}

export function hasPendingSend(entries: readonly OutboxEntry[]): boolean {
  return entries.some(
    (entry) =>
      entry.state === 'sending' ||
      (entry.state === 'failed' &&
        entry.noticeDone !== true &&
        (entry.task !== undefined || entry.scope === null || entry.unsaved === true)),
  );
}

export function failedOutboxForChannel(
  entries: readonly OutboxEntry[],
  activeThreadId: string | null,
  channel: string | null,
): OutboxEntry[] {
  return entries.filter((entry) => {
    if (entry.state !== 'failed') return false;
    if (entry.threadId !== null) {
      return activeThreadId !== null && entry.threadId === activeThreadId;
    }
    return entry.projectId === channel;
  });
}

export function unlandedItems(
  entries: readonly OutboxEntry[],
  threadId: string | null,
  known: ReadonlySet<string>,
  globalThreadId: string | null = null,
  channel: string | null = null,
  knownClientIds?: ReadonlyMap<string, string> | ReadonlySet<string>,
): ChiefStreamItem[] {
  return entries.flatMap((entry) =>
    knownClientIds?.has(entry.key) === true ||
    (entry.threadId !== null
      ? entry.threadId !== threadId
      : !(
          (threadId === null && entry.projectId === channel) ||
          (threadId !== null && threadId === globalThreadId && entry.projectId === null)
        )) ||
    (entry.messageId !== null && known.has(entry.messageId))
      ? []
      : [
          {
            kind: 'user' as const,
            text: entry.text,
            markdown: entry.text,
            outboxKey: entry.key,
            createdAt: entry.createdAt,
            ...(entry.projectId !== null ? { projectId: entry.projectId } : {}),
            ...(entry.state === 'sending'
              ? { delivery: 'sending' as const }
              : entry.state === 'failed'
                ? { delivery: 'failed' as const }
                : {}),
          },
        ],
  );
}

export function keepSentKeys(
  stream: readonly ChiefStreamItem[],
  outbox: Pick<Outbox, 'sentKey'>,
): ChiefStreamItem[] {
  return stream.map((item) => {
    if (item.kind !== 'user' || item.id == null || item.outboxKey != null) return item;
    const key = outbox.sentKey(item.id);
    return key === null ? item : { ...item, outboxKey: key };
  });
}

export const chiefOutbox = createOutbox({
  store: indexedDbOutboxStore(),
  owner: pageLockOwner(),
  reconnect: onConnectionRestored,
});
