import {
  type MachineSpeechModel,
  type MachineTranscribeCapability,
  TRANSCRIBE_CHANNELS,
  TRANSCRIBE_DEFAULT_IDLE_UNLOAD_MS,
  TRANSCRIBE_MAX_AUDIO_BYTES,
  TRANSCRIBE_SAMPLE_RATE,
  type TranscribeErrorCode,
  type TranscribeRunnerFrame,
  transcribeClientFrameSchema,
} from '@cairn/shared';

export interface TranscribePartial {
  readonly stable: string;
  readonly tentative: string;
}

export interface TranscribeSessionInput {
  readonly sampleRate: number;
  readonly channels: number;
  readonly language?: string;
  readonly model?: string;
  readonly hints: readonly string[];
}

export interface TranscribeSession {
  pushAudio(pcm: Buffer): Promise<TranscribePartial | null>;
  finish(rest: Buffer): Promise<string>;
  cancel(): void;
}

export interface TranscribeEngine {
  readonly name: string;
  readonly model?: string;
  readonly languages?: readonly string[];
  readonly streaming?: boolean;
  models?(): MachineSpeechModel[];
  isAvailable(model?: string): boolean;
  load(model?: string): Promise<void>;
  unload(): Promise<void>;
  createSession(input: TranscribeSessionInput): TranscribeSession;
}

export class TranscribeError extends Error {
  constructor(
    readonly code: TranscribeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TranscribeError';
  }
}

export interface TranscribeSocketLike {
  readonly readyState: number;
  addEventListener(
    event: 'message' | 'close' | 'error',
    fn: (ev: { data?: unknown }) => void,
  ): void;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface LocalTranscribeService {
  capability(): MachineTranscribeCapability | undefined;
  status(): {
    readonly available: boolean;
    readonly loaded: boolean;
    readonly busy: boolean;
    readonly engine: string;
  };
  attach(socket: TranscribeSocketLike, input: TranscribeSessionInput): Promise<void>;
  dispose(): Promise<void>;
}

export function createUnavailableTranscribeEngine(): TranscribeEngine {
  return {
    name: 'unconfigured',
    isAvailable: () => false,
    async load() {
      throw new TranscribeError(
        'engine_unavailable',
        'No local transcription engine is configured on this runner',
      );
    },
    async unload() {},
    createSession() {
      throw new TranscribeError(
        'engine_unavailable',
        'No local transcription engine is configured on this runner',
      );
    },
  };
}

function toPcmBuffer(raw: unknown): Buffer | null {
  if (typeof raw === 'string') return null;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

export function createLocalTranscribeService(options?: {
  readonly engine?: TranscribeEngine;
  readonly idleUnloadMs?: number;
  readonly log?: (line: string) => void;
}): LocalTranscribeService {
  const engine = options?.engine ?? createUnavailableTranscribeEngine();
  const idleUnloadMs = options?.idleUnloadMs ?? TRANSCRIBE_DEFAULT_IDLE_UNLOAD_MS;
  const log = options?.log;
  const warn = (line: string): void => {
    if (log !== undefined) {
      log(line);
    } else {
      console.warn(line);
    }
  };
  const sendFrame = (socket: TranscribeSocketLike, frame: TranscribeRunnerFrame): void => {
    if (socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warn(`[transcribe] failed to send frame (${frame.type}): ${detail}`);
    }
  };

  let loaded = false;
  let loadedModel: string | undefined;
  let busy = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let activeSession: TranscribeSession | null = null;
  let loadPromise: Promise<void> | null = null;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const scheduleIdleUnload = () => {
    clearIdleTimer();
    if (!loaded || busy || idleUnloadMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (busy || !loaded) return;
      void unload();
    }, idleUnloadMs);
    idleTimer.unref?.();
  };

  const unload = async () => {
    loaded = false;
    await engine.unload().catch(() => {
      log?.('transcribe model unload failed');
    });
  };

  const ensureLoaded = async (model: string | undefined) => {
    clearIdleTimer();
    if (loadPromise !== null) await loadPromise.catch(() => {});
    if (loaded && loadedModel === model) return;
    if (loaded) await unload();
    loadedModel = model;
    loadPromise = engine.load(model).then(() => {
      loaded = true;
    });
    try {
      await loadPromise;
    } finally {
      loadPromise = null;
    }
  };

  return {
    capability() {
      const available = engine.isAvailable();
      const models = engine.models?.() ?? [];
      if (!available && models.length === 0) return undefined;
      return {
        supported: true,
        engine: engine.name,
        ...(engine.model !== undefined ? { model: engine.model } : {}),
        sampleRate: TRANSCRIBE_SAMPLE_RATE,
        ...(engine.languages !== undefined ? { languages: [...engine.languages] } : {}),
        ...(engine.streaming !== undefined ? { streaming: engine.streaming } : {}),
        ...(models.length > 0 ? { models } : {}),
        available,
      };
    },
    status() {
      return {
        available: engine.isAvailable(),
        loaded,
        busy,
        engine: engine.name,
      };
    },
    async attach(socket, input) {
      if (!engine.isAvailable(input.model)) {
        sendFrame(socket, {
          type: 'error',
          code: 'engine_unavailable',
          message: 'No local transcription engine is configured on this runner',
        });
        socket.close(1011, 'engine_unavailable');
        return;
      }
      if (input.sampleRate !== TRANSCRIBE_SAMPLE_RATE || input.channels !== TRANSCRIBE_CHANNELS) {
        sendFrame(socket, {
          type: 'error',
          code: 'invalid_audio',
          message: 'Expected 16 kHz mono PCM audio',
        });
        socket.close(1003, 'invalid_audio');
        return;
      }
      if (busy) {
        sendFrame(socket, {
          type: 'error',
          code: 'busy',
          message: 'Runner is already transcribing another recording',
        });
        socket.close(1013, 'busy');
        return;
      }

      busy = true;
      let closed = false;
      let totalBytes = 0;
      let session: TranscribeSession | null = null;
      let queue: Promise<void> = Promise.resolve();
      let waiting: Buffer[] = [];
      let committed = false;

      const release = (cancelSession: boolean) => {
        if (closed) return;
        closed = true;
        if (cancelSession) {
          try {
            session?.cancel();
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            warn(`[transcribe] failed to cancel session on release: ${detail}`);
          }
        }
        if (activeSession === session) activeSession = null;
        session = null;
        busy = false;
        scheduleIdleUnload();
      };

      const fail = (code: TranscribeErrorCode, message: string, closeCode = 1011) => {
        if (closed) return;
        sendFrame(socket, { type: 'error', code, message });
        if (code === 'failed') void unload();
        release(true);
        socket.close(closeCode, code);
      };

      socket.addEventListener('message', (ev) => {
        if (closed) return;
        if (typeof ev.data === 'string') {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(ev.data);
          } catch {
            fail('invalid_audio', 'Invalid control frame', 1003);
            return;
          }
          const parsed = transcribeClientFrameSchema.safeParse(parsedJson);
          if (!parsed.success) {
            fail('invalid_audio', 'Unsupported control frame', 1003);
            return;
          }
          if (parsed.data.type === 'cancel') {
            release(true);
            socket.close(1000, 'cancelled');
            return;
          }
          committed = true;
          queue = queue.then(async () => {
            const current = session;
            if (closed || current === null) return;
            try {
              const rest = Buffer.concat(waiting);
              waiting = [];
              const text = await current.finish(rest);
              sendFrame(socket, { type: 'final', text });
              release(false);
              socket.close(1000, 'done');
            } catch (error) {
              const code = error instanceof TranscribeError ? error.code : 'failed';
              log?.(`transcribe finish failed: ${code}`);
              fail(code, 'Transcription failed');
            }
          });
          return;
        }

        const pcm = toPcmBuffer(ev.data);
        if (pcm === null || pcm.byteLength % 2 !== 0) {
          fail('invalid_audio', 'Expected signed 16-bit PCM frames', 1003);
          return;
        }
        totalBytes += pcm.byteLength;
        if (totalBytes > TRANSCRIBE_MAX_AUDIO_BYTES) {
          fail('invalid_audio', 'Recording exceeds maximum audio size', 1009);
          return;
        }
        waiting.push(pcm);
        if (waiting.length > 1) return;
        queue = queue.then(async () => {
          if (committed || waiting.length === 0) return;
          const spoken = Buffer.concat(waiting);
          waiting = [];
          const current = session;
          if (closed || current === null) return;
          try {
            const partial = await current.pushAudio(spoken);
            if (partial !== null && !closed) {
              sendFrame(socket, {
                type: 'partial',
                stable: partial.stable,
                tentative: partial.tentative,
              });
            }
          } catch (error) {
            const code = error instanceof TranscribeError ? error.code : 'failed';
            log?.(`transcribe chunk failed: ${code}`);
            fail(code, 'Transcription failed');
          }
        });
      });

      socket.addEventListener('close', () => release(true));
      socket.addEventListener('error', () => release(true));
      queue = (async () => {
        try {
          await ensureLoaded(input.model);
          if (closed) {
            scheduleIdleUnload();
            return;
          }
          session = engine.createSession(input);
          activeSession = session;
          sendFrame(socket, { type: 'ready' });
        } catch (error) {
          const code = error instanceof TranscribeError ? error.code : 'failed';
          const message =
            error instanceof Error && error.message !== ''
              ? error.message.slice(0, 500)
              : 'Transcription engine failed to start';
          log?.(`transcribe session failed: ${code}`);
          fail(code, message);
        }
      })();
      await queue;
    },
    async dispose() {
      clearIdleTimer();
      try {
        activeSession?.cancel();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        warn(`[transcribe] failed to cancel active session on dispose: ${detail}`);
      }
      activeSession = null;
      busy = false;
      if (loaded) {
        loaded = false;
        await engine.unload().catch(() => {});
      }
    },
  };
}
