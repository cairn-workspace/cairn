import {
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
  readonly hints: readonly string[];
}

export interface TranscribeSession {
  pushAudio(pcm: Buffer): Promise<TranscribePartial | null>;
  finish(): Promise<string>;
  cancel(): void;
}

export interface TranscribeEngine {
  readonly name: string;
  readonly model?: string;
  readonly languages?: readonly string[];
  readonly streaming?: boolean;
  isAvailable(): boolean;
  load(): Promise<void>;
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

function sendFrame(socket: TranscribeSocketLike, frame: TranscribeRunnerFrame): void {
  if (socket.readyState !== 1) return;
  try {
    socket.send(JSON.stringify(frame));
  } catch {}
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

  let loaded = false;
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
      loaded = false;
      void engine.unload().catch(() => {
        log?.('transcribe model idle unload failed');
      });
    }, idleUnloadMs);
    idleTimer.unref?.();
  };

  const ensureLoaded = async () => {
    clearIdleTimer();
    if (loaded) return;
    if (loadPromise === null) {
      loadPromise = engine.load().then(
        () => {
          loaded = true;
          loadPromise = null;
        },
        (error: unknown) => {
          loadPromise = null;
          throw error;
        },
      );
    }
    await loadPromise;
  };

  return {
    capability() {
      if (!engine.isAvailable()) return undefined;
      return {
        supported: true,
        engine: engine.name,
        ...(engine.model !== undefined ? { model: engine.model } : {}),
        sampleRate: TRANSCRIBE_SAMPLE_RATE,
        ...(engine.languages !== undefined ? { languages: [...engine.languages] } : {}),
        ...(engine.streaming !== undefined ? { streaming: engine.streaming } : {}),
        available: true,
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
      if (!engine.isAvailable()) {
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

      const release = (cancelSession: boolean) => {
        if (closed) return;
        closed = true;
        if (cancelSession) {
          try {
            session?.cancel();
          } catch {}
        }
        if (activeSession === session) activeSession = null;
        session = null;
        busy = false;
        scheduleIdleUnload();
      };

      const fail = (code: TranscribeErrorCode, message: string, closeCode = 1011) => {
        if (closed) return;
        sendFrame(socket, { type: 'error', code, message });
        release(true);
        socket.close(closeCode, code);
      };

      try {
        await ensureLoaded();
        session = engine.createSession(input);
        activeSession = session;
      } catch (error) {
        const code = error instanceof TranscribeError ? error.code : 'failed';
        const message =
          error instanceof Error && error.message !== ''
            ? error.message.slice(0, 500)
            : 'Transcription engine failed to start';
        log?.(`transcribe session failed: ${code}`);
        fail(code, message);
        return;
      }

      sendFrame(socket, { type: 'ready' });

      socket.addEventListener('message', (ev) => {
        if (closed || session === null) return;
        const current = session;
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
          queue = queue.then(async () => {
            if (closed || session !== current) return;
            try {
              const text = await current.finish();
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
        queue = queue.then(async () => {
          if (closed || session !== current) return;
          try {
            const partial = await current.pushAudio(pcm);
            if (partial !== null && !closed && session === current) {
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
    },
    async dispose() {
      clearIdleTimer();
      try {
        activeSession?.cancel();
      } catch {}
      activeSession = null;
      busy = false;
      if (loaded) {
        loaded = false;
        await engine.unload().catch(() => {});
      }
    },
  };
}
