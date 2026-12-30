import {
  type StreamRecord,
  type StreamServerEvent,
  teamStreamClientFrameSchema,
} from '@cairn/shared';
import { sessionRow } from '../../routes/oar-streams/shared.js';
import { deviceStreamsOf, pairedDeviceExists } from '../../services/machines/paired-devices.js';
import { compactWorkerStreamRecords } from '../../services/oar/oar-stream-compact.js';
import { oarStreamStoreOf } from '../../services/oar/oar-worker-dispatch-context.js';
import type { AppContext } from '../../system/context.js';
import type { TeamStreamConnection } from '../../system/events.js';

const OAR_WS_MAX_RECORDS_PER_FRAME = 100;
const OAR_WS_REPLAY_PAGE_SIZE = 200;
const OAR_WS_MAX_REPLAY_BUFFER = 512;

export interface TeamOarMultiplexerTarget {
  readonly teamId: string;
  readonly deviceId: string | null;
  readonly conn: TeamStreamConnection<string>;
  readonly abort: () => void;
}

interface ActiveOarSubscription {
  readonly gen: number;
  unsubscribe: () => void;
}

export interface TeamOarMultiplexer {
  handleMessage(raw: string): void;
  closeAll(): void;
}

export function createTeamOarMultiplexer(
  ctx: AppContext,
  target: TeamOarMultiplexerTarget,
): TeamOarMultiplexer {
  const { teamId, deviceId, conn, abort } = target;
  const active = new Map<string, ActiveOarSubscription>();
  let closed = false;
  let nextGen = 0;

  const isDeviceValid = (): boolean => {
    if (deviceId === null) return true;
    return !deviceStreamsOf(ctx.db).isRevoked(deviceId) && pairedDeviceExists(ctx.db, deviceId);
  };

  const unsubscribeSession = (sessionId: string): void => {
    const existing = active.get(sessionId);
    if (existing === undefined) return;
    active.delete(sessionId);
    existing.unsubscribe();
  };

  const isCurrent = (sessionId: string, gen: number): boolean =>
    !closed && active.get(sessionId)?.gen === gen;

  const sendExpired = (sessionId: string, afterSeq?: number, latestGlobalSeq?: number): void => {
    const payload: Record<string, unknown> = { type: 'oar.expired', sessionId };
    if (afterSeq !== undefined) payload.afterSeq = afterSeq;
    if (latestGlobalSeq !== undefined) payload.latestGlobalSeq = latestGlobalSeq;
    void conn.send(JSON.stringify(payload));
  };

  const sendRecordsChunked = (
    sessionId: string,
    viewKind: 'coordinator' | 'worker',
    records: StreamRecord[],
  ): void => {
    const wireRecords = viewKind === 'worker' ? compactWorkerStreamRecords(records) : records;
    for (let i = 0; i < wireRecords.length; i += OAR_WS_MAX_RECORDS_PER_FRAME) {
      const chunk = wireRecords.slice(i, i + OAR_WS_MAX_RECORDS_PER_FRAME);
      if (chunk.length === 0) continue;
      void conn.send(JSON.stringify({ type: 'oar.records', sessionId, records: chunk }));
    }
  };

  const subscribeSession = (
    sessionId: string,
    afterSeq: number,
    requestedViewKind?: 'coordinator' | 'worker',
  ): void => {
    if (closed) return;
    if (!isDeviceValid()) {
      abort();
      return;
    }
    const row = sessionRow(ctx, sessionId);
    if (!row || row.teamId !== teamId) return;

    unsubscribeSession(sessionId);
    const gen = ++nextGen;
    const viewKind = requestedViewKind ?? (row.kind === 'coordinator' ? 'coordinator' : 'worker');
    const store = oarStreamStoreOf(ctx);
    let lastGlobalSeq = afterSeq;
    let replaying = true;
    let overflowed = false;
    const buffered: StreamServerEvent[] = [];

    const deliver = (event: StreamServerEvent): void => {
      if (!isCurrent(sessionId, gen)) return;
      if (event.type === 'records') {
        const fresh = event.records.filter((record) => record.globalSeq > lastGlobalSeq);
        if (fresh.length === 0) return;
        lastGlobalSeq = Math.max(...fresh.map((record) => record.globalSeq));
        sendRecordsChunked(sessionId, viewKind, fresh);
        return;
      }
      if (event.type === 'gap') {
        unsubscribeSession(sessionId);
        sendExpired(sessionId, event.afterSeq);
      }
    };

    const storeUnsubscribe = store.subscribe(sessionId, (event) => {
      if (!isCurrent(sessionId, gen)) return;
      if (!replaying) {
        deliver(event);
        return;
      }
      if (buffered.length >= OAR_WS_MAX_REPLAY_BUFFER) {
        overflowed = true;
        unsubscribeSession(sessionId);
        sendExpired(sessionId, lastGlobalSeq);
        return;
      }
      buffered.push(event);
    });

    active.set(sessionId, { gen, unsubscribe: storeUnsubscribe });

    void (async () => {
      try {
        if (afterSeq > 0) {
          const head = await store.read({ sessionId, viewKind, limit: 1 });
          if (!isCurrent(sessionId, gen)) return;
          if (afterSeq > head.latestGlobalSeq) {
            unsubscribeSession(sessionId);
            sendExpired(sessionId, afterSeq, head.latestGlobalSeq);
            return;
          }
        }
        let cursor = afterSeq;
        for (;;) {
          const page = await store.read({
            sessionId,
            viewKind,
            afterSeq: cursor,
            limit: OAR_WS_REPLAY_PAGE_SIZE,
          });
          if (!isCurrent(sessionId, gen) || overflowed) return;
          if (page.records.length === 0) break;
          deliver({ type: 'records', sessionId, records: page.records });
          const max = Math.max(...page.records.map((record) => record.globalSeq));
          if (max <= cursor) break;
          cursor = max;
          if (page.records.length < OAR_WS_REPLAY_PAGE_SIZE) break;
        }
        if (!isCurrent(sessionId, gen) || overflowed) return;
        replaying = false;
        for (const event of buffered) {
          if (!isCurrent(sessionId, gen) || overflowed) return;
          deliver(event);
        }
      } catch {
        if (isCurrent(sessionId, gen)) {
          unsubscribeSession(sessionId);
          sendExpired(sessionId, lastGlobalSeq);
        }
      }
    })();
  };

  return {
    handleMessage(raw: string): void {
      if (closed) return;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw);
      } catch {
        return;
      }
      const parsed = teamStreamClientFrameSchema.safeParse(parsedJson);
      if (!parsed.success) return;
      if (parsed.data.type === 'oar.unsubscribe') {
        unsubscribeSession(parsed.data.sessionId);
        return;
      }
      subscribeSession(parsed.data.sessionId, parsed.data.afterSeq ?? 0, parsed.data.viewKind);
    },
    closeAll(): void {
      closed = true;
      nextGen += 1;
      for (const sub of active.values()) sub.unsubscribe();
      active.clear();
    },
  };
}
