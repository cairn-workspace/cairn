import type { OarStreamRecord } from "../api/types";

const DEFAULT_RECONNECT_NOTICE_AFTER_MS = 3_000;

export interface RecordStreamHandlers {
  onRecords: (records: OarStreamRecord[]) => void;
  onReconnecting: (reconnecting: boolean) => void;
  onExpired: () => void;
}

export interface OarWsTransport {
  isConnected: () => boolean;
  send: (frame: string) => boolean;
  reconnectNow?: () => void;
}

interface SubscriberEntry {
  cursor: number;
  closed: boolean;
  reconnectingNotified: boolean;
  readonly handlers: RecordStreamHandlers;
}

interface SessionGroup {
  readonly subscribers: Set<SubscriberEntry>;
  subscribedOnWire: boolean;
  subscribedAfterSeq: number;
}

export interface OarWsMultiplexer {
  subscribe: (sessionId: string, afterSeq: number, handlers: RecordStreamHandlers) => { close: () => void };
  handleConnected: () => void;
  handleDisconnected: () => void;
  handleOarRecords: (sessionId: string, records: OarStreamRecord[]) => void;
  handleOarExpired: (sessionId: string) => void;
  activeSessionCount: () => number;
  dispose: () => void;
}

function dedupeAndSortFresh(records: OarStreamRecord[], afterSeq: number): OarStreamRecord[] {
  const bySeq = new Map<number, OarStreamRecord>();
  for (const r of records) {
    if (r.globalSeq > afterSeq) bySeq.set(r.globalSeq, r);
  }
  return bySeq.size === 0 ? [] : [...bySeq.values()].sort((a, b) => a.globalSeq - b.globalSeq);
}

export function createOarWsMultiplexer(
  transport: OarWsTransport,
  options?: { reconnectNoticeAfterMs?: number },
): OarWsMultiplexer {
  const noticeDelayMs = options?.reconnectNoticeAfterMs ?? DEFAULT_RECONNECT_NOTICE_AFTER_MS;
  const groups = new Map<string, SessionGroup>();
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const sendSubscribe = (sessionId: string, afterSeq: number, group: SessionGroup) => {
    if (disposed || !transport.isConnected()) return;
    if (transport.send(JSON.stringify({ type: "oar.subscribe", sessionId, afterSeq, viewKind: "worker" }))) {
      group.subscribedOnWire = true;
      group.subscribedAfterSeq = afterSeq;
    }
  };

  const clearNoticeTimer = () => {
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
  };

  const scheduleReconnectNotice = () => {
    if (disposed || noticeTimer !== undefined || groups.size === 0) return;
    noticeTimer = setTimeout(() => {
      noticeTimer = undefined;
      if (disposed || transport.isConnected()) return;
      for (const group of groups.values()) {
        for (const sub of [...group.subscribers]) {
          if (sub.closed || sub.reconnectingNotified) continue;
          sub.reconnectingNotified = true;
          sub.handlers.onReconnecting(true);
        }
      }
    }, noticeDelayMs);
  };

  const subscribe = (sessionId: string, afterSeq: number, handlers: RecordStreamHandlers) => {
    if (disposed) return { close: () => {} };
    let group = groups.get(sessionId);
    const isNewGroup = !group;
    if (!group) {
      group = { subscribers: new Set(), subscribedOnWire: false, subscribedAfterSeq: afterSeq };
      groups.set(sessionId, group);
    }
    const entry: SubscriberEntry = { cursor: afterSeq, closed: false, reconnectingNotified: false, handlers };
    group.subscribers.add(entry);
    if (transport.isConnected()) {
      if (isNewGroup || !group.subscribedOnWire || afterSeq < group.subscribedAfterSeq) {
        sendSubscribe(sessionId, afterSeq, group);
      }
    } else {
      scheduleReconnectNotice();
    }
    return {
      close: () => {
        if (entry.closed) return;
        entry.closed = true;
        const currentGroup = groups.get(sessionId);
        if (!currentGroup) return;
        currentGroup.subscribers.delete(entry);
        if (currentGroup.subscribers.size === 0) {
          groups.delete(sessionId);
          if (currentGroup.subscribedOnWire && !disposed && transport.isConnected()) {
            transport.send(JSON.stringify({ type: "oar.unsubscribe", sessionId }));
          }
          if (groups.size === 0) clearNoticeTimer();
        }
      },
    };
  };

  const handleConnected = () => {
    if (disposed) return;
    clearNoticeTimer();
    for (const [sessionId, group] of groups.entries()) {
      if (group.subscribers.size === 0) continue;
      let minCursor = Number.POSITIVE_INFINITY;
      for (const sub of [...group.subscribers]) {
        if (sub.closed) continue;
        if (sub.cursor < minCursor) minCursor = sub.cursor;
        if (sub.reconnectingNotified) {
          sub.reconnectingNotified = false;
          sub.handlers.onReconnecting(false);
        }
      }
      if (Number.isFinite(minCursor)) sendSubscribe(sessionId, minCursor, group);
    }
  };

  const handleDisconnected = () => {
    if (disposed) return;
    for (const group of groups.values()) group.subscribedOnWire = false;
    scheduleReconnectNotice();
  };

  const handleOarRecords = (sessionId: string, records: OarStreamRecord[]) => {
    if (disposed || records.length === 0) return;
    const group = groups.get(sessionId);
    if (!group) return;
    for (const sub of [...group.subscribers]) {
      if (sub.closed) continue;
      const fresh = dedupeAndSortFresh(records, sub.cursor);
      if (fresh.length === 0) continue;
      sub.cursor = fresh[fresh.length - 1].globalSeq;
      sub.handlers.onRecords(fresh);
    }
  };

  const handleOarExpired = (sessionId: string) => {
    if (disposed) return;
    const group = groups.get(sessionId);
    if (!group) return;
    const subs = [...group.subscribers];
    groups.delete(sessionId);
    if (groups.size === 0) clearNoticeTimer();
    for (const sub of subs) {
      if (sub.closed) continue;
      sub.closed = true;
      sub.handlers.onExpired();
    }
  };

  const dispose = () => {
    disposed = true;
    clearNoticeTimer();
    for (const group of groups.values()) {
      for (const sub of group.subscribers) sub.closed = true;
      group.subscribers.clear();
    }
    groups.clear();
  };

  return {
    subscribe,
    handleConnected,
    handleDisconnected,
    handleOarRecords,
    handleOarExpired,
    activeSessionCount: () => groups.size,
    dispose,
  };
}

interface PendingSubscription {
  readonly sessionId: string;
  readonly afterSeq: number;
  readonly handlers: RecordStreamHandlers;
  closed: boolean;
  detach: (() => void) | null;
}

const hostMultiplexers = new Map<string, OarWsMultiplexer>();
const pendingByHost = new Map<string, Set<PendingSubscription>>();
const hostKeyOf = (url: string): string => url.replace(/\/+$/, "");

export function registerHostOarMultiplexer(hostUrl: string, mux: OarWsMultiplexer): void {
  const key = hostKeyOf(hostUrl);
  hostMultiplexers.set(key, mux);
  const pending = pendingByHost.get(key);
  if (!pending) return;
  pendingByHost.delete(key);
  for (const item of pending) {
    if (item.closed) continue;
    item.detach = mux.subscribe(item.sessionId, item.afterSeq, item.handlers).close;
  }
}

export function unregisterHostOarMultiplexer(hostUrl: string, mux: OarWsMultiplexer): void {
  const key = hostKeyOf(hostUrl);
  if (hostMultiplexers.get(key) === mux) hostMultiplexers.delete(key);
  mux.dispose();
}

export function subscribeHostOarRecordStream(
  hostUrl: string,
  sessionId: string,
  afterSeq: number,
  handlers: RecordStreamHandlers,
): { close: () => void } {
  const key = hostKeyOf(hostUrl);
  const mux = hostMultiplexers.get(key);
  if (mux) return mux.subscribe(sessionId, afterSeq, handlers);
  let bucket = pendingByHost.get(key);
  if (!bucket) {
    bucket = new Set();
    pendingByHost.set(key, bucket);
  }
  const item: PendingSubscription = { sessionId, afterSeq, handlers, closed: false, detach: null };
  bucket.add(item);
  return {
    close: () => {
      if (item.closed) return;
      item.closed = true;
      bucket?.delete(item);
      if (bucket && bucket.size === 0) pendingByHost.delete(key);
      item.detach?.();
      item.detach = null;
    },
  };
}

export function resetHostOarMultiplexers(): void {
  for (const mux of hostMultiplexers.values()) mux.dispose();
  hostMultiplexers.clear();
  for (const bucket of pendingByHost.values()) {
    for (const item of bucket) item.closed = true;
    bucket.clear();
  }
  pendingByHost.clear();
}
