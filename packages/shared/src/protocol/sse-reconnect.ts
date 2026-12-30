export interface SseFrame {
  readonly id?: string;
  readonly event: string;
  readonly data: string;
  readonly retry?: number;
}

export type FastReconnectSseState = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface SseCursor {
  readonly lastEventId: string | null;
  readonly afterSeq: number | null;
}

export type SseRequestCredentials = 'omit' | 'same-origin' | 'include';

export type SseDocumentVisibilityState = 'hidden' | 'visible' | (string & {});

export interface WakeEventTarget {
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface WakeDocumentTarget extends WakeEventTarget {
  readonly visibilityState?: SseDocumentVisibilityState;
}

export interface FastReconnectSseOptions {
  readonly url: string | ((cursor: SseCursor) => string);
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentials?: SseRequestCredentials;
  readonly initialLastEventId?: string | null;
  readonly initialAfterSeq?: number | null;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly onOpen?: () => void;
  readonly onEvent: (frame: SseFrame) => void;
  readonly onHeartbeat?: () => void;
  readonly onCursorExpired?: () => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
  readonly onStateChange?: (state: FastReconnectSseState) => void;
  readonly fetchImpl?: typeof fetch;
  readonly windowTarget?: WakeEventTarget | null;
  readonly documentTarget?: WakeDocumentTarget | null;
}

export interface FastReconnectSseHandle {
  readonly close: () => void;
  readonly reconnectNow: () => void;
  readonly getLastEventId: () => string | null;
  readonly getAfterSeq: () => number | null;
}

const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 30_000;

function isWakeEventTarget(value: unknown): value is WakeEventTarget {
  return (
    typeof value === 'object' &&
    value !== null &&
    'addEventListener' in value &&
    typeof value.addEventListener === 'function' &&
    'removeEventListener' in value &&
    typeof value.removeEventListener === 'function'
  );
}

function isWakeDocumentTarget(value: unknown): value is WakeDocumentTarget {
  if (!isWakeEventTarget(value)) return false;
  if (!('visibilityState' in value)) return true;
  const visibility: unknown = Reflect.get(value, 'visibilityState');
  return visibility === undefined || typeof visibility === 'string';
}

function defaultGlobalWindow(): WakeEventTarget | null {
  if (!('window' in globalThis)) return null;
  const candidate: unknown = Reflect.get(globalThis, 'window');
  return isWakeEventTarget(candidate) ? candidate : null;
}

function defaultGlobalDocument(): WakeDocumentTarget | null {
  if (!('document' in globalThis)) return null;
  const candidate: unknown = Reflect.get(globalThis, 'document');
  return isWakeDocumentTarget(candidate) ? candidate : null;
}

function appendAfterSeq(rawUrl: string, afterSeq: number | null): string {
  if (afterSeq === null) return rawUrl;
  const hashIdx = rawUrl.indexOf('#');
  const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
  const qIdx = base.indexOf('?');
  if (qIdx < 0) {
    return `${base}?afterSeq=${afterSeq}${hash}`;
  }
  const path = base.slice(0, qIdx);
  const params = new URLSearchParams(base.slice(qIdx + 1));
  params.set('afterSeq', String(afterSeq));
  return `${path}?${params.toString()}${hash}`;
}

function stripLeadingSpace(value: string): string {
  return value.startsWith(' ') ? value.slice(1) : value;
}

async function readSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onFrame: (frame: SseFrame) => void,
  onComment?: () => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = 'message';
  let dataLines: string[] = [];
  let frameId: string | undefined;
  let retryMs: number | undefined;

  const flush = (): void => {
    if (dataLines.length === 0 && eventName === 'message' && frameId === undefined) {
      return;
    }
    if (dataLines.length > 0) {
      onFrame({
        ...(frameId !== undefined ? { id: frameId } : {}),
        event: eventName,
        data: dataLines.join('\n'),
        ...(retryMs !== undefined ? { retry: retryMs } : {}),
      });
    }
    eventName = 'message';
    dataLines = [];
    frameId = undefined;
    retryMs = undefined;
  };

  const processLine = (line: string): void => {
    if (line === '') {
      flush();
      return;
    }
    if (line.startsWith(':')) {
      onComment?.();
      return;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
    const rawValue = colonIdx >= 0 ? stripLeadingSpace(line.slice(colonIdx + 1)) : '';
    switch (field) {
      case 'event':
        eventName = rawValue || 'message';
        break;
      case 'data':
        dataLines.push(rawValue);
        break;
      case 'id':
        if (!rawValue.includes('\0')) {
          frameId = rawValue;
        }
        break;
      case 'retry': {
        if (/^\d+$/.test(rawValue)) {
          retryMs = Number(rawValue);
        }
        break;
      }
    }
  };

  const drainLines = (eof: boolean): void => {
    for (;;) {
      const match = /\r\n|\r|\n/.exec(buffer);
      if (!match) break;
      if (!eof && match[0] === '\r' && match.index + 1 === buffer.length) break;
      const line = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      processLine(line);
    }
  };

  try {
    for (;;) {
      if (signal.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      drainLines(false);
    }
    if (!signal.aborted) {
      buffer += decoder.decode();
      drainLines(true);
    }
  } finally {
    reader.releaseLock();
  }
}

export function openFastReconnectSse(options: FastReconnectSseOptions): FastReconnectSseHandle {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const win = options.windowTarget !== undefined ? options.windowTarget : defaultGlobalWindow();
  const doc =
    options.documentTarget !== undefined ? options.documentTarget : defaultGlobalDocument();

  let lastEventId: string | null = options.initialLastEventId ?? null;
  let afterSeq: number | null = options.initialAfterSeq ?? null;
  let disposed = false;
  let backoffAttempt = 0;
  let generation = 0;
  let activeAbort: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let state: FastReconnectSseState = 'connecting';

  const setState = (next: FastReconnectSseState): void => {
    if (state === next) return;
    state = next;
    options.onStateChange?.(next);
  };

  const clearRetryTimer = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const scheduleReconnect = (gen: number): void => {
    if (disposed || gen !== generation) return;
    clearRetryTimer();
    const delay = Math.min(baseBackoffMs * 2 ** backoffAttempt, maxBackoffMs);
    backoffAttempt += 1;
    setState('reconnecting');
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!disposed && gen === generation) {
        void connectOnce();
      }
    }, delay);
  };

  const resolveRequestUrl = (): string => {
    if (typeof options.url === 'function') {
      return options.url({ lastEventId, afterSeq });
    }
    return appendAfterSeq(options.url, afterSeq);
  };

  const handleFrame = (frame: SseFrame): void => {
    if (frame.id !== undefined && frame.id !== '') {
      lastEventId = frame.id;
      if (/^\d+$/.test(frame.id)) {
        afterSeq = Number(frame.id);
      }
    }
    options.onEvent(frame);
  };

  async function connectOnce(): Promise<void> {
    if (disposed) return;
    clearRetryTimer();
    activeAbort?.abort();
    const gen = ++generation;
    const controller = new AbortController();
    activeAbort = controller;
    setState(backoffAttempt > 0 ? 'reconnecting' : 'connecting');

    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      ...(options.headers ?? {}),
    };
    if (lastEventId !== null) {
      headers['Last-Event-ID'] = lastEventId;
    }

    try {
      const response = await fetchImpl(resolveRequestUrl(), {
        method: 'GET',
        headers,
        ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
        signal: controller.signal,
      });

      if (disposed || gen !== generation) return;

      if (response.status === 410) {
        lastEventId = null;
        afterSeq = null;
        disposeHandle();
        await options.onCursorExpired?.();
        return;
      }

      if (!response.ok) {
        throw new Error(`SSE HTTP ${response.status}`);
      }

      backoffAttempt = 0;
      setState('open');
      options.onOpen?.();

      if (response.body) {
        await readSseStream(
          response.body,
          controller.signal,
          (frame) => {
            if (!disposed && gen === generation) {
              handleFrame(frame);
            }
          },
          () => {
            if (!disposed && gen === generation) {
              options.onHeartbeat?.();
            }
          },
        );
      }

      if (!disposed && gen === generation) {
        scheduleReconnect(gen);
      }
    } catch (error) {
      if (disposed || gen !== generation || controller.signal.aborted) {
        return;
      }
      options.onError?.(error);
      scheduleReconnect(gen);
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
    }
  }

  const reconnectNow = (): void => {
    if (disposed) return;
    clearRetryTimer();
    backoffAttempt = 0;
    void connectOnce();
  };

  const handleOnline = (): void => {
    reconnectNow();
  };

  const handleVisibilityChange = (): void => {
    if (doc?.visibilityState === undefined || doc.visibilityState === 'visible') {
      reconnectNow();
    }
  };

  win?.addEventListener('online', handleOnline);
  doc?.addEventListener('visibilitychange', handleVisibilityChange);

  void connectOnce();

  const disposeHandle = (): void => {
    if (disposed) return;
    disposed = true;
    generation += 1;
    clearRetryTimer();
    activeAbort?.abort();
    activeAbort = null;
    win?.removeEventListener('online', handleOnline);
    doc?.removeEventListener('visibilitychange', handleVisibilityChange);
    setState('closed');
  };

  return {
    close: disposeHandle,
    reconnectNow,
    getLastEventId: () => lastEventId,
    getAfterSeq: () => afterSeq,
  };
}
