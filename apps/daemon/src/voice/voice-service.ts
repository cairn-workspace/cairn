import {
  type MachineTtsCapability,
  type MachineVoiceSpeakEvent,
  type MachineVoiceSpeakResult,
  VOICE_TTS_DEFAULT_IDLE_UNLOAD_MS,
} from '@cairn/shared';
import { type EngineWorker, startEngineWorker } from '../transcribe/engine-worker.js';
import { createModelLibrary, type ModelLibrary } from '../transcribe/speech-library.js';
import {
  VOICE_ENGINE_VERSION,
  VOICE_MODELS,
  type VoiceModel,
  voiceEnginePackages,
} from './voice-models.js';
import { type VoiceWorkerReply, voiceWorkerReplySchema } from './voice-worker.js';

export type VoiceLibrary = ModelLibrary<
  VoiceModel,
  Pick<VoiceModel, 'id' | 'label' | 'sizeBytes'> & { voices: { id: string; label: string }[] }
>;

export const createVoiceLibrary = (options: {
  readonly root: string;
  readonly log?: (line: string) => void;
  readonly onChange?: () => void;
}): VoiceLibrary =>
  createModelLibrary({
    ...options,
    catalog: VOICE_MODELS,
    packages: voiceEnginePackages(),
    engineVersion: VOICE_ENGINE_VERSION,
    factsOf: ({ id, label, sizeBytes, voices }) => ({ id, label, sizeBytes, voices: [...voices] }),
  });

export function wavOf(samples: Float32Array, sampleRate: number): Buffer {
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples.length * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((sample, at) => {
    wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), 44 + at * 2);
  });
  return wav;
}

const READABLE = /[\p{L}\p{N}]/u;
const PAUSE_SAMPLES = 1_600;

const spokenOf = (samples: Float32Array, sampleRate: number): MachineVoiceSpeakResult => ({
  status: 'spoken',
  mimeType: 'audio/wav',
  audioBase64: wavOf(samples, sampleRate).toString('base64'),
});

export interface LocalVoiceService {
  capability(): MachineTtsCapability | undefined;
  speak(
    request: Pick<MachineVoiceSpeakEvent, 'modelId' | 'text' | 'voice' | 'speed'>,
  ): Promise<MachineVoiceSpeakResult>;
  dispose(): void;
}

export function createLocalVoiceService(options: {
  readonly library: VoiceLibrary;
  readonly command: string;
  readonly args: readonly string[];
  readonly idleUnloadMs?: number;
}): LocalVoiceService {
  const { library } = options;
  const idleUnloadMs = options.idleUnloadMs ?? VOICE_TTS_DEFAULT_IDLE_UNLOAD_MS;
  let loaded: { readonly modelId: string; readonly worker: EngineWorker<VoiceWorkerReply> } | null =
    null;
  let speaking = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;

  const unload = () => {
    clearTimeout(idle);
    loaded?.worker.stop();
    loaded = null;
  };
  const workerFor = (model: VoiceModel) => {
    if (loaded?.modelId === model.id) return loaded.worker;
    unload();
    const worker = startEngineWorker<VoiceWorkerReply>({
      command: options.command,
      args: [...options.args, library.engineDir(), model.kind, library.modelPath(model)],
      replySchema: voiceWorkerReplySchema,
      errorOf: (message) => new Error(message),
    });
    loaded = { modelId: model.id, worker };
    return worker;
  };

  return {
    capability() {
      const models = library.models();
      if (models.length === 0) return undefined;
      return {
        supported: true,
        available: models.some((model) => model.state === 'ready'),
        idleUnloadMs,
        models,
      };
    },
    async speak(request) {
      const model = library.pick(request.modelId);
      if (model === null) return { status: 'failed', error: 'This voice is not downloaded' };
      if (!READABLE.test(request.text)) return spokenOf(new Float32Array(PAUSE_SAMPLES), 16_000);
      const voice = model.voices.find((one) => one.id === request.voice) ?? model.voices[0];
      clearTimeout(idle);
      speaking += 1;
      const worker = workerFor(model);
      try {
        await worker.ready;
        const { samples, sampleRate } = await worker.ask({
          text: request.text,
          sid: Number(voice?.id ?? 0),
          speed: request.speed ?? 1,
        });
        if (!samples?.length || !sampleRate) {
          return { status: 'failed', error: 'The voice made no sound' };
        }
        return spokenOf(samples, sampleRate);
      } catch (error) {
        if (loaded?.worker === worker) unload();
        const message = error instanceof Error ? error.message : String(error);
        return { status: 'failed', error: message.slice(0, 500) };
      } finally {
        speaking -= 1;
        if (speaking === 0 && loaded) {
          idle = setTimeout(unload, idleUnloadMs);
          idle.unref?.();
        }
      }
    },
    dispose: unload,
  };
}
