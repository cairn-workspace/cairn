import { STREAM_RESTART_CLOSE_CODE } from '@cairn/shared';
import { openFastReconnectSse } from './sse-reconnect.js';

export const SSE_SILENCE_WATCHDOG_MS = 30_000;

export const SSE_ALIVE_MS = 20_000;

export const SSE_BIZ_SILENCE_BASE_MS = 20_000;

export const SSE_BIZ_SILENCE_MAX_MS = 300_000;

export const SSE_RETRY_BASE_MS = 1_000;

export const SSE_RETRY_CAP_MS = 2_000;

export const SSE_RETRY_MAX_MS = 30_000;

export const SSE_PLANNED_RETRY_MS = 500;

export const SSE_RESOLVE_TIMEOUT_MS = 30_000;

export interface StreamGuards {
  inFlight: () => boolean;
  reconcile: () => void | Promise<void>;
  onTransportLost?: () => void;
  onReconnecting?: (reconnecting: boolean) => void;
  onAttemptFailed?: () => void;
  onPlannedRestart?: () => void;
}

export interface StreamAttachment {
  establish: () => void;
  acknowledge: (
    isCurrent: () => boolean,
    recover: (signal: AbortSignal) => Promise<void>,
  ) => boolean;
  replace: () => void;
}

export interface StreamSourceSink {
  open: () => void;
  message: (data: string, lastEventId: string) => void;
  error: (closeCode?: number) => void;
  reconnecting?: (failed?: boolean) => void;
}

export interface StreamSource {
  readonly readyState: number;
  close: () => void;
  reconnectNow?: () => void;
}

export type StreamTransport = (url: string, sink: StreamSourceSink) => StreamSource;

export interface StreamTarget {
  url: string;
  transport?: StreamTransport;
}

export interface StreamConnectionOptions {
  onConnectionChange?: (connected: boolean) => void;
  onWakeHint?: (wake: (forced: boolean) => void) => () => void;
}

function eventSourceTransport(url: string, sink: StreamSourceSink): StreamSource {
  const es = new EventSource(url);
  es.onopen = () => sink.open();
  es.onmessage = (e) => sink.message(e.data as string, e.lastEventId);
  es.onerror = () => sink.error();
  return {
    get readyState() {
      return es.readyState;
    },
    close: () => es.close(),
  };
}

export function fastReconnectSseTransport(
  url: string,
  sink: StreamSourceSink,
  onCursorExpired?: () => void | Promise<void>,
): StreamSource {
  let state = 0;
  let sawError = false;
  const handle = openFastReconnectSse({
    url,
    credentials: 'include',
    onOpen: () => {
      state = 1;
      sawError = false;
      sink.open();
    },
    onEvent: (frame) => {
      sink.message(frame.data, frame.id ?? '');
    },
    onStateChange: (next) => {
      if (next === 'open') {
        state = 1;
        return;
      }
      if (next === 'closed') {
        state = 2;
        return;
      }
      const wasOpen = state === 1;
      state = 0;
      if (next === 'reconnecting') {
        if (sawError) {
          sawError = false;
        } else {
          sink.reconnecting?.(false);
        }
      } else if (wasOpen) {
        sink.reconnecting?.(false);
      }
    },
    onCursorExpired: async () => {
      await onCursorExpired?.();
      state = 2;
      sink.error();
    },
    onError: () => {
      if (sink.reconnecting) {
        sawError = true;
        state = 0;
        sink.reconnecting(true);
        return;
      }
      state = 2;
      sink.error();
    },
  });
  return {
    get readyState() {
      return state;
    },
    close: () => {
      state = 2;
      handle.close();
    },
    reconnectNow: () => {
      handle.reconnectNow();
    },
  };
}

export const SOCKET_HANDSHAKE_TIMEOUT_MS = 30_000;

function socketUrl(url: string): string {
  return url.startsWith('/')
    ? `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${url}`
    : url;
}

export function webSocketTransport(url: string, sink: StreamSourceSink): StreamSource {
  const ws = new WebSocket(socketUrl(url));
  let failed = false;
  const fail = (closeCode?: number) => {
    if (failed) return;
    failed = true;
    clearTimeout(handshake);
    ws.close();
    sink.error(closeCode);
  };
  const handshake = setTimeout(fail, SOCKET_HANDSHAKE_TIMEOUT_MS);
  ws.onopen = () => {
    clearTimeout(handshake);
    sink.open();
  };
  ws.onmessage = (event) => {
    let frame: unknown;
    try {
      frame = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (frame === null || typeof frame !== 'object') return;
    const { id, data } = frame as { id?: unknown; data?: unknown };
    if (typeof data !== 'string') return;
    sink.message(data, String(id));
  };
  ws.onclose = (event) => fail(event?.code);
  ws.onerror = () => fail();
  return {
    get readyState() {
      if (ws.readyState === 0) return 0;
      return ws.readyState === 1 ? 1 : 2;
    },
    close: () => {
      failed = true;
      clearTimeout(handshake);
      ws.close();
    },
  };
}

export function connect(
  path: string | (() => Promise<string | StreamTarget>),
  onEvent: (ev: Record<string, unknown>, attachment: StreamAttachment) => void,
  guards: StreamGuards,
  options?: StreamConnectionOptions,
): () => void {
  let es: StreamSource | null = null;
  let disposed = false;
  let everEstablished = false;
  let reconnecting = false;
  let needsRecovery = false;
  let recovery: AbortController | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let bizTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveTimer: ReturnType<typeof setTimeout> | undefined;
  let resolving = false;
  let openGeneration = 0;
  let retryDelay = SSE_RETRY_BASE_MS;
  let lastFrameAt = 0;
  let replaceCurrent: (() => void) | null = null;

  const setReconnecting = (value: boolean) => {
    if (reconnecting === value || disposed) return;
    reconnecting = value;
    guards.onReconnecting?.(value);
  };

  const deviceOnline = (): boolean =>
    typeof navigator === 'undefined' || navigator.onLine !== false;

  const scheduleRetry = () => {
    if (disposed || retryTimer !== undefined) return;
    const delay = deviceOnline() ? Math.min(retryDelay, SSE_RETRY_CAP_MS) : retryDelay;
    retryDelay = Math.min(retryDelay * 2, SSE_RETRY_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!disposed) open();
    }, delay);
  };

  const retryNow = (forced = false) => {
    if (disposed) return;
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      retryDelay = SSE_RETRY_BASE_MS;
      open();
      return;
    }
    if (es === null) {
      if (resolving && !forced) return;
      retryDelay = SSE_RETRY_BASE_MS;
      open();
      return;
    }
    if (
      es.readyState !== 1 ||
      forced ||
      !deviceOnline() ||
      Date.now() - lastFrameAt > SSE_ALIVE_MS
    ) {
      retryDelay = SSE_RETRY_BASE_MS;
      if (typeof path === 'string' && es.reconnectNow) {
        es.reconnectNow();
      } else {
        replaceCurrent?.();
      }
    }
  };

  function open(): void {
    if (disposed) return;
    const gen = ++openGeneration;
    clearTimeout(resolveTimer);
    resolveTimer = undefined;
    resolving = false;
    const resolved = typeof path === 'function' ? path() : path;
    if (typeof resolved !== 'string') {
      resolving = true;
      let settled = false;
      const fail = () => {
        if (settled || disposed || gen !== openGeneration) return;
        settled = true;
        resolving = false;
        clearTimeout(resolveTimer);
        resolveTimer = undefined;
        needsRecovery = true;
        options?.onConnectionChange?.(false);
        guards.onAttemptFailed?.();
        scheduleRetry();
      };
      resolveTimer = setTimeout(fail, SSE_RESOLVE_TIMEOUT_MS);
      void resolved.then((target) => {
        if (settled || gen !== openGeneration) return;
        settled = true;
        resolving = false;
        clearTimeout(resolveTimer);
        resolveTimer = undefined;
        if (disposed) return;
        attach(target);
      }, fail);
      return;
    }
    attach(resolved);
  }

  function attach(target: string | StreamTarget): void {
    if (disposed) return;
    if (es !== null) {
      const prev = es;
      es = null;
      replaceCurrent = null;
      clearTimeout(watchdog);
      clearTimeout(bizTimer);
      prev.close();
    }
    const defaultTransport: StreamTransport =
      typeof fetch === 'function' &&
      (typeof EventSource === 'undefined' || String(EventSource).includes('[native code]'))
        ? (targetUrl, targetSink) =>
            fastReconnectSseTransport(targetUrl, targetSink, () => guards.reconcile())
        : eventSourceTransport;
    const { url, transport = defaultTransport } =
      typeof target === 'string' ? { url: target } : target;
    let source: StreamSource;
    let established = false;
    let acknowledged = false;
    let openedOnce = false;
    let bizWindow = SSE_BIZ_SILENCE_BASE_MS;
    let lastFrameId = 0;

    const replace = (backoff: boolean, transportLost: boolean, planned = false) => {
      if (es !== source) return;
      es = null;
      replaceCurrent = null;
      recovery?.abort();
      recovery = undefined;
      clearTimeout(watchdog);
      clearTimeout(bizTimer);
      source.close();
      options?.onConnectionChange?.(false);
      guards.onTransportLost?.();
      if (transportLost && planned) guards.onPlannedRestart?.();
      else if (transportLost) guards.onAttemptFailed?.();
      needsRecovery = true;
      if (everEstablished && transportLost) setReconnecting(true);
      if (backoff) scheduleRetry();
      else open();
    };
    replaceCurrent = () => replace(false, true);
    const armWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => replace(false, true), SSE_SILENCE_WATCHDOG_MS);
    };
    const armBusinessTimer = () => {
      clearTimeout(bizTimer);
      bizTimer = setTimeout(() => {
        if (es !== source || source.readyState !== 1) return;
        if (guards.inFlight()) {
          void guards.reconcile();
          bizWindow = Math.min(bizWindow * 2, SSE_BIZ_SILENCE_MAX_MS);
        }
        armBusinessTimer();
      }, bizWindow);
    };
    const attachment: StreamAttachment = {
      establish() {
        if (es !== source) return;
        everEstablished = true;
        established = true;
        bizWindow = SSE_BIZ_SILENCE_BASE_MS;
        armBusinessTimer();
      },
      acknowledge(isCurrent, recover) {
        if (es !== source) return false;
        established = true;
        acknowledged = true;
        retryDelay = SSE_RETRY_BASE_MS;
        bizWindow = SSE_BIZ_SILENCE_BASE_MS;
        armBusinessTimer();
        if (!needsRecovery) return false;
        recovery?.abort();
        const attempt = new AbortController();
        recovery = attempt;
        const onSettled = (succeeded: boolean) => {
          if (recovery !== attempt) return;
          recovery = undefined;
          if (!succeeded || es !== source || !isCurrent()) return;
          needsRecovery = false;
          setReconnecting(false);
        };
        void recover(attempt.signal).then(
          () => onSettled(true),
          () => onSettled(false),
        );
        return true;
      },
      replace: () => replace(typeof path === 'function', false),
    };

    const sink: StreamSourceSink = {
      open() {
        if (es !== source) return;
        const reopened = openedOnce;
        openedOnce = true;
        lastFrameId = 0;
        if (reopened) {
          acknowledged = false;
          needsRecovery = true;
        }
        lastFrameAt = Date.now();
        options?.onConnectionChange?.(true);
        armWatchdog();
      },
      error(closeCode) {
        const planned = closeCode === STREAM_RESTART_CLOSE_CODE;
        if (planned) retryDelay = Math.min(retryDelay, SSE_PLANNED_RETRY_MS);
        replace(typeof path === 'function', true, planned);
      },
      reconnecting(failed = false) {
        if (es !== source) return;
        recovery?.abort();
        recovery = undefined;
        clearTimeout(watchdog);
        clearTimeout(bizTimer);
        established = false;
        acknowledged = false;
        lastFrameId = 0;
        options?.onConnectionChange?.(false);
        guards.onTransportLost?.();
        if (failed) guards.onAttemptFailed?.();
        needsRecovery = true;
        if (everEstablished) setReconnecting(true);
      },
      message(data, lastEventId) {
        if (es !== source || source.readyState !== 1) return;
        lastFrameAt = Date.now();
        armWatchdog();
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          return;
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const ev = parsed as Record<string, unknown>;
        const frameId = Number(lastEventId);
        if (Number.isSafeInteger(frameId) && frameId > 0) {
          if (frameId <= lastFrameId) return;
          if (lastFrameId > 0 && frameId > lastFrameId + 1) {
            if (!acknowledged) needsRecovery = true;
            if (established) {
              bizWindow = SSE_BIZ_SILENCE_BASE_MS;
              armBusinessTimer();
              void guards.reconcile();
            }
          }
          lastFrameId = frameId;
        }
        if (acknowledged && ev.type !== 'ping') {
          bizWindow = SSE_BIZ_SILENCE_BASE_MS;
          armBusinessTimer();
        }
        onEvent(ev, attachment);
      },
    };

    source = transport(url, sink);
    es = source;
    armWatchdog();
  }

  const stopWakeHint = options?.onWakeHint?.((forced) => retryNow(forced));
  open();

  return () => {
    disposed = true;
    openGeneration += 1;
    resolving = false;
    stopWakeHint?.();
    recovery?.abort();
    recovery = undefined;
    replaceCurrent = null;
    clearTimeout(watchdog);
    clearTimeout(bizTimer);
    clearTimeout(retryTimer);
    clearTimeout(resolveTimer);
    resolveTimer = undefined;
    const source = es;
    es = null;
    source?.close();
  };
}
