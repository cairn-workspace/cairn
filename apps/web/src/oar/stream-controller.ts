import {
  type CapabilityState,
  foldStreamSummary,
  type OarSessionRecordsResponse,
  type StreamRecord,
  type StreamSummary,
  type StreamViewCheckpoint,
} from '@cairn/shared';
import type {
  StreamSource,
  StreamSourceSink,
  StreamTarget,
  StreamTransport,
} from '../api/sse-connection.js';
import { randomId } from '../lib/random-id.js';
import {
  type ReadOarSessionRecordsOptions,
  readOarSessionRecords,
  type SendOarWorkerInputOptions,
  type SendOarWorkerInputResponse,
  sendOarWorkerInput,
} from './api.js';
import { NEWEST_PAGE_QUERY, takePrefetchedNewestPage } from './newest-page.js';
import {
  type StreamCache,
  type StreamCacheSaveInput,
  type StreamCacheSnapshot,
  sharedStreamCache,
} from './stream-cache.js';
import {
  type OarStreamGap,
  type OarStreamTargetResolver,
  type OarWorkerStreamSubscription,
  resolveOarSessionEventsTarget,
  type SubscribeOarWorkerStreamOptions,
  subscribeOarWorkerStream,
} from './stream-client.js';
import {
  displayItemOfStreamRecord,
  isNonVisibleDisplay,
  isUsageLimitPayload,
  mergeStreamRecords,
  nextStreamAfterSeq,
  type OarStreamDisplayItem,
  type OarWorkerTerminalStatus,
  outlivesOutcome,
  terminalStatusValue,
} from './stream-model.js';

export type OarWorkerStreamStatus = 'loading' | 'live' | 'reconnecting' | 'error';

const TERMINAL_STATUS_KEYS = ['status', 'state', 'outcome', 'phase', 'failure', 'code'] as const;

function recordTerminalStatus(record: StreamRecord): OarWorkerTerminalStatus | null {
  if (record.kind !== 'error' && record.kind !== 'lifecycle') return null;
  const payload: unknown = record.payload;
  if (record.kind === 'error' && isUsageLimitPayload(payload)) return 'rate_limited';
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const object = payload as Record<string, unknown>;
  for (const key of TERMINAL_STATUS_KEYS) {
    const found = terminalStatusValue(object[key]);
    if (found !== null) return found;
  }
  const nested: unknown = object.outcome;
  if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
    for (const key of TERMINAL_STATUS_KEYS) {
      const found = terminalStatusValue((nested as Record<string, unknown>)[key]);
      if (found !== null) return found;
    }
  }
  return null;
}

/** The last terminal outcome carried by a worker stream, read from its records, until the worker goes on past it. */
export function terminalStatusOfRecords(
  records: readonly StreamRecord[],
): OarWorkerTerminalStatus | null {
  let latest: OarWorkerTerminalStatus | null = null;
  let latestEpoch = 0;
  for (const record of records) {
    if (latest !== null && outlivesOutcome(record, latestEpoch, latest)) latest = null;
    const found = recordTerminalStatus(record);
    if (found !== null) {
      latest = found;
      latestEpoch = record.runEpoch;
    }
  }
  return latest;
}

// Stop is not a runtime capability: the server stops any worker turn itself (`POST /api/oar/sessions/:id/stop`).
export const OAR_WORKER_CONTROL_OPERATIONS = ['steer', 'resume'] as const;
export type OarWorkerControlOperation = (typeof OAR_WORKER_CONTROL_OPERATIONS)[number];
/**
 * Session/runtime capability flags for the controls the worker panel can
 * offer. `unprobed` is not a denial: only `unsupported` disables a control.
 */
export type OarWorkerControlCapabilities = Partial<
  Record<OarWorkerControlOperation, CapabilityState>
>;

/** A typed control rejection relayed from the daemon as an `error` record. */
export interface OarWorkerControlRejection {
  code: string;
  reason: string;
  requestId: string | null;
  /** Plain source text, shown behind the notice's detail disclosure. */
  raw: string;
}

function plainString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Latest typed control rejection in a stream; other error records are ignored. */
export function controlRejectionOfRecords(
  records: readonly StreamRecord[],
): OarWorkerControlRejection | null {
  let latest: OarWorkerControlRejection | null = null;
  for (const record of records) {
    if (record.kind !== 'error') continue;
    const payload: unknown = record.payload;
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) continue;
    const object = payload as Record<string, unknown>;
    if (object.event !== 'control_rejected') continue;
    const code = plainString(object.code) || plainString(object.failure);
    const reason = plainString(object.reason);
    if (code === '' && reason === '') continue;
    const requestId = plainString(object.requestId);
    latest = {
      code,
      reason,
      requestId: requestId === '' ? null : requestId,
      raw: code === '' ? reason : reason === '' ? code : `${code}: ${reason}`,
    };
  }
  return latest;
}

export interface OarWorkerStreamState {
  sessionId: string;
  status: OarWorkerStreamStatus;
  afterSeq: number;
  /**
   * Optional so out-of-scope state literals (e.g. the worker panel's loading
   * placeholder) still typecheck; the controller always populates them.
   */
  hasOlder?: boolean;
  loadingOlder?: boolean;
  /** An older page has been loaded, so paged history should stay mounted. */
  olderLoaded?: boolean;
  /** Last `loadOlder` failure, ready to show as a retryable notice. */
  loadOlderError?: string | null;
  records: readonly StreamRecord[];
  items: readonly OarStreamDisplayItem[];
  error: Error | null;
  /** Session/runtime capability flags; absent means unprobed, never a denial. */
  capabilities?: OarWorkerControlCapabilities;
  /** Latest typed `control_rejected` error record, if the stream carries one. */
  controlRejection?: OarWorkerControlRejection | null;
  summary?: StreamSummary | null;
}

export interface OarWorkerStreamSendInputOptions {
  clientMessageId?: string;
}

export interface OarWorkerStreamSendInputResult {
  clientMessageId: string;
}

export interface OarWorkerStreamSubscribeOptions extends SubscribeOarWorkerStreamOptions {
  onStatus?: (status: 'live' | 'reconnecting') => void;
}

export type OarWorkerStreamSubscriber = (
  options: OarWorkerStreamSubscribeOptions,
) => OarWorkerStreamSubscription;

/**
 * IndexedDB snapshot cache used to paint the last known checkpoint/tail before
 * the initial network read resolves.
 */
export type OarStreamCache = StreamCache;

export interface OarWorkerStreamControllerOptions {
  sessionId: string;
  /** Injected from session/runtime flags; only `unsupported` disables a control. */
  capabilities?: OarWorkerControlCapabilities;
  afterSeq?: number;
  limit?: number;
  cache?: OarStreamCache;
  readWindow?: (
    sessionId: string,
    options: ReadOarSessionRecordsOptions,
  ) => Promise<OarSessionRecordsResponse>;
  subscribeStream?: OarWorkerStreamSubscriber;
  resolveTarget?: OarStreamTargetResolver;
  sendInput?: (
    sessionId: string,
    input: SendOarWorkerInputOptions,
  ) => Promise<SendOarWorkerInputResponse>;
  createClientMessageId?: () => string;
}

export interface OarWorkerStreamController {
  getState: () => OarWorkerStreamState;
  subscribe: (listener: (state: OarWorkerStreamState) => void) => () => void;
  sendInput: (
    text: string,
    options?: OarWorkerStreamSendInputOptions,
  ) => Promise<OarWorkerStreamSendInputResult>;
  /**
   * Reads one window of records older than the earliest loaded `globalSeq`
   * using `beforeSeq` backward paging. No-op while an older page is loading or
   * once `hasOlder` settles to false. Optional so the out-of-scope fake
   * controller in the worker panel tests still typechecks.
   */
  loadOlder?: () => Promise<void>;
  close: () => void;
  dispose: () => void;
}

function nonNegativeSeq(value: number | undefined): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
}

function browserEventSourceTransport(url: string, sink: StreamSourceSink): StreamSource {
  const source = new EventSource(url);
  source.onopen = () => sink.open();
  source.onmessage = (event) => sink.message(event.data, event.lastEventId);
  source.onerror = () => sink.error();
  return {
    get readyState() {
      return source.readyState;
    },
    close: () => source.close(),
  };
}

function observeTargetStatus(
  resolve: OarStreamTargetResolver,
  onStatus: ((status: 'live' | 'reconnecting') => void) | undefined,
): OarStreamTargetResolver {
  if (onStatus === undefined) return resolve;
  return async (request) => {
    const resolved = await resolve(request);
    const target: StreamTarget = typeof resolved === 'string' ? { url: resolved } : resolved;
    const transport: StreamTransport = target.transport ?? browserEventSourceTransport;
    return {
      url: target.url,
      transport: (url, sink) => {
        let opened = false;
        return transport(url, {
          open: () => {
            opened = true;
            onStatus('live');
            sink.open();
          },
          message: (data, lastEventId) => sink.message(data, lastEventId),
          error: (closeCode) => {
            if (opened) onStatus('reconnecting');
            sink.error(closeCode);
          },
          reconnecting: (failed) => {
            if (opened) onStatus('reconnecting');
            sink.reconnecting?.(failed);
          },
        });
      },
    };
  };
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function cachedJoiningPage(
  cached: readonly StreamRecord[],
  page: readonly StreamRecord[],
): readonly StreamRecord[] {
  const pageStart = page[0]?.globalSeq;
  const cachedEnd = cached[cached.length - 1]?.globalSeq;
  if (pageStart === undefined || cachedEnd === undefined) return cached;
  return cachedEnd >= pageStart - 1 ? cached : [];
}

export function createOarWorkerStreamController(
  options: OarWorkerStreamControllerOptions,
): OarWorkerStreamController {
  const { sessionId } = options;
  const readWindow = options.readWindow ?? readOarSessionRecords;
  const sendInputRequest = options.sendInput ?? sendOarWorkerInput;
  const createClientMessageId = options.createClientMessageId ?? randomId;
  const cache = options.cache ?? sharedStreamCache();

  let closed = false;
  let initialReadSettled = false;
  let subscription: OarWorkerStreamSubscription | null = null;
  let gapBackfillTarget = 0;
  let gapBackfillInFlight = false;
  let gapStartAfterSeq = 0;
  let gapBufferedRecords: StreamRecord[] = [];
  const displayItemCache = new WeakMap<StreamRecord, OarStreamDisplayItem>();
  const mapDisplayItems = (records: readonly StreamRecord[]): OarStreamDisplayItem[] => {
    const mapped = new Array<OarStreamDisplayItem>(records.length);
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (record === undefined) continue;
      let item = displayItemCache.get(record);
      if (item === undefined) {
        item = displayItemOfStreamRecord(record);
        displayItemCache.set(record, item);
      }
      mapped[index] = item;
    }
    return mapped;
  };
  let state: OarWorkerStreamState = {
    sessionId,
    status: 'loading',
    afterSeq: nonNegativeSeq(options.afterSeq),
    hasOlder: false,
    loadingOlder: false,
    olderLoaded: false,
    loadOlderError: null,
    records: [],
    items: [],
    error: null,
    capabilities: options.capabilities ?? {},
    controlRejection: null,
    summary: null,
  };
  const listeners = new Set<(next: OarWorkerStreamState) => void>();

  const emit = (): void => {
    for (const listener of listeners) listener(state);
  };

  const publish = (patch: Partial<OarWorkerStreamState>): void => {
    state = {
      ...state,
      ...patch,
      ...(patch.records === undefined || patch.controlRejection !== undefined
        ? {}
        : { controlRejection: controlRejectionOfRecords(patch.records) }),
    };
    emit();
  };

  const logCacheError = (error: unknown): void => {
    console.debug('cairn: recoverable operation failed', error);
  };

  const persistSnapshot = (input: StreamCacheSaveInput): void => {
    void cache.save(sessionId, input).catch(logCacheError);
  };

  const persistTail = (records: readonly StreamRecord[]): void => {
    void cache.mergeTail(sessionId, records).catch(logCacheError);
  };

  const hydrateFromCache = async (): Promise<void> => {
    let snapshot: StreamCacheSnapshot | null;
    try {
      snapshot = await cache.load(sessionId);
    } catch (error) {
      logCacheError(error);
      return;
    }
    if (closed || initialReadSettled || snapshot === null) return;
    const cached = snapshot.records.filter((record) => record.sessionId === sessionId);
    if (cached.length === 0 && snapshot.checkpoint === null) return;
    const records = mergeStreamRecords(cached, state.records);
    const latestCachedSeq = cached.reduce(
      (latest, record) => Math.max(latest, record.globalSeq),
      snapshot.checkpoint?.globalSeq ?? 0,
    );
    publish({
      records,
      items: mapDisplayItems(records),
      afterSeq: Math.max(state.afterSeq, latestCachedSeq),
    });
  };

  const applyRecords = (incoming: readonly StreamRecord[]): void => {
    const scoped = incoming.filter((record) => record.sessionId === sessionId);
    if (scoped.length === 0) return;
    const prevLastSeq = state.records[state.records.length - 1]?.globalSeq ?? 0;
    const records = mergeStreamRecords(state.records, scoped);
    const purelyAppended =
      records.length === state.records.length + scoped.length &&
      (scoped[0]?.globalSeq ?? 0) > prevLastSeq;
    const nextRejection = purelyAppended
      ? (controlRejectionOfRecords(scoped) ?? state.controlRejection ?? null)
      : controlRejectionOfRecords(records);
    publish({
      records,
      items: mapDisplayItems(records),
      controlRejection: nextRejection,
      summary: state.summary == null ? null : foldStreamSummary(state.summary, scoped),
      afterSeq: nextStreamAfterSeq({
        afterSeq: state.afterSeq,
        latestGlobalSeq: state.afterSeq,
        records,
      }),
    });
    persistTail(scoped);
  };

  const drainGapBackfill = async (): Promise<void> => {
    if (closed || gapBackfillInFlight || gapBackfillTarget <= 0) return;
    gapBackfillInFlight = true;
    try {
      let cursor = gapStartAfterSeq;
      let fetched: StreamRecord[] = [];
      for (let pageIndex = 0; pageIndex < 20 && cursor < gapBackfillTarget; pageIndex += 1) {
        const readOptions: ReadOarSessionRecordsOptions = {
          viewKind: 'worker',
          afterSeq: cursor,
          ...(options.limit === undefined ? {} : { limit: options.limit }),
        };
        const response = await readWindow(sessionId, readOptions);
        if (closed) return;
        const scoped = response.records.filter((record) => record.sessionId === sessionId);
        fetched = mergeStreamRecords(fetched, scoped);
        const nextCursor = nextStreamAfterSeq({
          afterSeq: cursor,
          latestGlobalSeq: cursor,
          records: scoped,
        });
        const bufferedHasTarget = gapBufferedRecords.some(
          (record) => record.globalSeq >= gapBackfillTarget,
        );
        if (
          scoped.length === 0 ||
          nextCursor <= cursor ||
          (bufferedHasTarget && nextCursor >= gapBackfillTarget - 1)
        )
          break;
        cursor = nextCursor;
      }
      if (closed) return;
      const combined = mergeStreamRecords(fetched, gapBufferedRecords);
      gapBufferedRecords = [];
      gapBackfillTarget = 0;
      gapStartAfterSeq = 0;
      if (combined.length > 0) applyRecords(combined);
    } catch (error) {
      if (!closed) {
        console.debug('cairn: gap backfill failed', error);
        publish({ status: 'reconnecting' });
      }
    } finally {
      gapBackfillInFlight = false;
    }
  };

  const handleGap = (gap: OarStreamGap): void => {
    if (closed) return;
    const fromSeq = Math.max(0, Math.min(state.afterSeq, gap.afterSeq));
    gapStartAfterSeq = gapBackfillTarget > 0 ? Math.min(gapStartAfterSeq, fromSeq) : fromSeq;
    gapBackfillTarget = Math.max(gapBackfillTarget, gap.expectedSeq, state.afterSeq);
    void drainGapBackfill();
  };

  const handleRecords = (records: StreamRecord[]): void => {
    if (closed) return;
    if (gapBackfillTarget > 0) {
      const scoped = records.filter((record) => record.sessionId === sessionId);
      if (scoped.length > 0) gapBufferedRecords = mergeStreamRecords(gapBufferedRecords, scoped);
      return;
    }
    applyRecords(records);
  };

  const handleCheckpoint = (checkpoint: StreamViewCheckpoint): void => {
    if (closed) return;
    persistSnapshot({ checkpoint });
  };

  const handleStatus = (status: 'live' | 'reconnecting'): void => {
    if (closed) return;
    publish({ status });
  };

  const subscribe =
    options.subscribeStream ??
    ((subscriberOptions: OarWorkerStreamSubscribeOptions) =>
      subscribeOarWorkerStream({
        sessionId: subscriberOptions.sessionId,
        afterSeq: subscriberOptions.afterSeq,
        resolveTarget: observeTargetStatus(
          subscriberOptions.resolveTarget ?? resolveOarSessionEventsTarget,
          subscriberOptions.onStatus,
        ),
        onRecords: subscriberOptions.onRecords,
        onCheckpoint: subscriberOptions.onCheckpoint,
        onGap: subscriberOptions.onGap,
      }));

  const readOlderPage = async (
    loaded: readonly StreamRecord[],
    beforeSeq: number,
  ): Promise<{ records: StreamRecord[]; hasOlder: boolean; added: boolean }> => {
    const readOptions: ReadOarSessionRecordsOptions = { viewKind: 'worker', beforeSeq };
    if (options.limit !== undefined) readOptions.limit = options.limit;
    const response = await readWindow(sessionId, readOptions);
    const scoped = response.records.filter((record) => record.sessionId === sessionId);
    return {
      records: mergeStreamRecords(loaded, scoped),
      hasOlder: response.nextBeforeSeq !== null && scoped.length > 0,
      added: scoped.length > 0,
    };
  };

  const initialize = async (): Promise<void> => {
    const readOptions: ReadOarSessionRecordsOptions = {
      ...NEWEST_PAGE_QUERY,
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.afterSeq === undefined ? {} : { afterSeq: options.afterSeq }),
    };

    try {
      const response = await (takePrefetchedNewestPage(sessionId) ??
        readWindow(sessionId, readOptions));
      if (closed) return;
      initialReadSettled = true;
      const page = response.records.filter((record) => record.sessionId === sessionId);
      let records = mergeStreamRecords(cachedJoiningPage(state.records, page), page);
      let hasOlder = response.nextBeforeSeq !== null;
      while (hasOlder && mapDisplayItems(records).every(isNonVisibleDisplay)) {
        const earliest = records[0]?.globalSeq;
        if (earliest === undefined) break;
        const older = await readOlderPage(records, earliest);
        if (closed) return;
        records = older.records;
        hasOlder = older.hasOlder;
      }
      const afterSeq = nextStreamAfterSeq({
        afterSeq: state.afterSeq,
        latestGlobalSeq: response.latestGlobalSeq,
        records,
      });
      publish({
        records,
        items: mapDisplayItems(records),
        afterSeq,
        hasOlder,
        summary: response.summary,
      });
      persistSnapshot({ checkpoint: response.checkpoint, records });
      if (closed) return;
      subscription = subscribe({
        sessionId,
        afterSeq,
        resolveTarget: options.resolveTarget,
        onRecords: handleRecords,
        onCheckpoint: handleCheckpoint,
        onGap: handleGap,
        onStatus: handleStatus,
      });
    } catch (error) {
      if (closed) return;
      publish({ status: 'error', error: asError(error) });
    }
  };

  const loadOlder = async (): Promise<void> => {
    if (closed || state.loadingOlder === true || state.hasOlder !== true) return;
    const earliest = state.records[0]?.globalSeq;
    if (typeof earliest !== 'number' || earliest <= 0) {
      publish({ hasOlder: false });
      return;
    }
    publish({ loadingOlder: true, loadOlderError: null });
    try {
      const older = await readOlderPage(state.records, earliest);
      if (closed) return;
      publish({
        records: older.records,
        items: mapDisplayItems(older.records),
        hasOlder: older.hasOlder,
        loadingOlder: false,
        olderLoaded: state.olderLoaded === true || older.added,
        loadOlderError: null,
      });
    } catch (error) {
      if (closed) return;
      publish({ loadingOlder: false, loadOlderError: asError(error).message });
      console.debug('cairn: older page read failed', error);
    }
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    subscription?.close();
    subscription = null;
    listeners.clear();
  };

  void hydrateFromCache();
  void initialize();

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sendInput: async (text, sendOptions = {}) => {
      const clientMessageId = sendOptions.clientMessageId ?? createClientMessageId();
      await sendInputRequest(sessionId, { text, clientMessageId });
      return { clientMessageId };
    },
    loadOlder,
    close,
    dispose: close,
  };
}
