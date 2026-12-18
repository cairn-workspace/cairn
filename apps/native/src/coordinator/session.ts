import { signal } from 'nsh';
import {
  type BootstrapPayload,
  type CairnClient,
  createCairnClient,
  SseParser,
  type StreamEvent,
} from '../core/api.js';
import { invalidationFor, type SnapshotKey } from '../core/invalidation.js';

export type Connection = 'connecting' | 'live' | 'offline';

export type ConversationEvent = { type: string; [key: string]: unknown };

export interface ConversationSink {
  onEvent(event: ConversationEvent): void;
  onResync(): void;
}

export interface Session {
  readonly client: CairnClient;
  readonly bootstrap: () => BootstrapPayload | null;
  readonly connection: () => Connection;
  readonly lastError: () => string | null;
  onInvalidate(listener: (keys: readonly SnapshotKey[]) => void): () => void;
  follow(conversationId: string, sink: ConversationSink): () => void;
  stop(): void;
}

const RECONNECT_STEPS_MS = [1_000, 2_000, 5_000, 10_000];
const FOLLOW_RETRY_MS = 2_000;
const FOLLOW_DEADLINE_MS = 10_000;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

export function startSession(options: {
  origin: string;
  deviceToken: string | null;
  fetch?: typeof fetch;
}): Session {
  const client = createCairnClient({
    origin: options.origin,
    deviceToken: options.deviceToken,
    fetch: options.fetch ?? fetch,
  });
  const bootstrap = signal<BootstrapPayload | null>(null);
  const connection = signal<Connection>('connecting');
  const lastError = signal<string | null>(null);
  const invalidateListeners = new Set<(keys: readonly SnapshotKey[]) => void>();
  const sinks = new Map<string, Set<ConversationSink>>();
  const life = new AbortController();
  let attachment: AbortController | null = null;
  let connectionId: string | null = null;
  let revision = 0;
  let applied = -1;
  let syncing = false;
  let followRetry: ReturnType<typeof setTimeout> | undefined;
  let syncQueued = false;

  const invalidate = (keys: readonly SnapshotKey[]) => {
    if (keys.length === 0) return;
    for (const listener of invalidateListeners) listener(keys);
  };

  const resyncAll = () => {
    for (const set of sinks.values()) for (const sink of set) sink.onResync();
  };

  const replaceConnection = () => attachment?.abort();

  async function putFollowSet(
    id: string,
    ids: string[],
    sent: number,
  ): Promise<'ack' | 'retry' | 'replace'> {
    const attempt = new AbortController();
    const deadline = setTimeout(() => attempt.abort(), FOLLOW_DEADLINE_MS);
    try {
      const ack = await client.sendJson<{ revision?: number } | undefined>(
        'PUT',
        `/api/streams/${encodeURIComponent(id)}/conversations`,
        { conversationIds: ids, revision: sent },
        attempt.signal,
      );
      return ack === undefined || ack.revision === undefined || ack.revision === sent
        ? 'ack'
        : 'replace';
    } catch (error) {
      const status = (error as { status?: number }).status;
      return status === 404 ? 'replace' : 'retry';
    } finally {
      clearTimeout(deadline);
    }
  }

  async function syncFollow(): Promise<void> {
    const id = connectionId;
    if (id === null || syncing || applied === revision) return;
    clearTimeout(followRetry);
    syncing = true;
    try {
      while (id === connectionId && applied !== revision) {
        const sent = revision;
        const ids = [...sinks.keys()];
        const result = await putFollowSet(id, ids, sent);
        if (id !== connectionId) return;
        if (result === 'replace') {
          replaceConnection();
          return;
        }
        if (result === 'retry') {
          followRetry = setTimeout(() => void syncFollow(), FOLLOW_RETRY_MS);
          return;
        }
        applied = sent;
        invalidate(ids.map((conversation) => `messages:${conversation}` as const));
      }
    } finally {
      syncing = false;
    }
  }

  const scheduleFollowSync = () => {
    if (syncQueued) return;
    syncQueued = true;
    queueMicrotask(() => {
      syncQueued = false;
      void syncFollow();
    });
  };

  function onEvent(event: StreamEvent): void {
    if (event.type === 'hello') {
      if (typeof event.connectionId !== 'string') return;
      connectionId = event.connectionId;
      applied = -1;
      connection.set('live');
      lastError.set(null);
      resyncAll();
      void syncFollow();
      return;
    }
    if (event.type === 'conversation') {
      const id = event.conversationId;
      const inner = event.event as ConversationEvent | undefined;
      if (typeof id !== 'string' || inner === undefined) return;
      for (const sink of sinks.get(id) ?? []) {
        if (inner.type === 'preview_reset') sink.onResync();
        else sink.onEvent(inner);
      }
      return;
    }
    invalidate(invalidationFor(event).keys);
  }

  async function readStream(res: Response, signal: AbortSignal): Promise<void> {
    const body = res.body;
    if (body === null) return;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    signal.addEventListener('abort', () => void reader.cancel().catch(() => undefined));
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      parser.push(decoder.decode(value, { stream: true }), onEvent);
    }
  }

  async function run(): Promise<void> {
    let failures = 0;
    let everLive = false;
    while (!life.signal.aborted) {
      const current = new AbortController();
      attachment = current;
      life.signal.addEventListener('abort', () => current.abort());
      try {
        const snapshot = await client.bootstrap();
        if (life.signal.aborted) return;
        bootstrap.set(snapshot);
        if (everLive) invalidate(['bootstrap']);
        const { ticket } = await client.streamTicket();
        const res = await client.openTeamStream(snapshot.teamId, ticket, current.signal);
        everLive = true;
        failures = 0;
        await readStream(res, current.signal);
      } catch (error) {
        if (life.signal.aborted) return;
        lastError.set(error instanceof Error ? error.message : String(error));
      }
      connectionId = null;
      clearTimeout(followRetry);
      if (life.signal.aborted) return;
      connection.set('offline');
      const wait = RECONNECT_STEPS_MS[Math.min(failures, RECONNECT_STEPS_MS.length - 1)] ?? 10_000;
      failures += 1;
      await sleep(wait, life.signal);
      if (!life.signal.aborted) connection.set('connecting');
    }
  }

  void run();

  return {
    client,
    bootstrap,
    connection,
    lastError,
    onInvalidate(listener) {
      invalidateListeners.add(listener);
      return () => invalidateListeners.delete(listener);
    },
    follow(conversationId, sink) {
      let set = sinks.get(conversationId);
      if (set === undefined) {
        set = new Set();
        sinks.set(conversationId, set);
        revision += 1;
        scheduleFollowSync();
      }
      set.add(sink);
      sink.onResync();
      return () => {
        const current = sinks.get(conversationId);
        if (current === undefined || !current.delete(sink) || current.size > 0) return;
        sinks.delete(conversationId);
        revision += 1;
        scheduleFollowSync();
      };
    },
    stop() {
      life.abort();
      clearTimeout(followRetry);
    },
  };
}
