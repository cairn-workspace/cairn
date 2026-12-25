import {
  extractSpokenSummary,
  VOICE_CLOUD_TTS_PROVIDERS,
  VOICE_LOCAL_TTS_MODELS,
  type VoiceCloudTtsProvider,
  type VoiceStatusResponse,
  type VoiceSynthesisRequest,
  type VoiceTtsStreamEvent,
} from '@cairn/shared';
import type { Db } from '../../db/client.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import { listSecretsWithEnvValues } from '../integrations/secrets.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import { selectCapableRunner } from '../machines/transcribe-gateway.js';
import {
  CLOUD_TTS_PROVIDER_SPECS,
  type SynthesizedAudioChunk,
  synthesizeCloudChunk,
  VoiceTtsError,
} from './cloud-tts.js';
import {
  type LocalTtsRunnerCandidate,
  type LocalTtsSynthesizeInput,
  type LocalTtsSynthesizer,
  listLocalTtsRunners,
  selectLocalTtsRunner,
} from './local-tts.js';
import {
  createSystemTtsSynthesizer,
  detectSystemTtsEngine,
  type SystemTtsEngine,
  type SystemTtsSynthesizer,
} from './system-tts.js';

export type {
  LocalTtsRunnerCandidate,
  LocalTtsSynthesizeInput,
  LocalTtsSynthesizer,
  SynthesizedAudioChunk,
};
export {
  CLOUD_TTS_PROVIDER_SPECS,
  listLocalTtsRunners,
  selectLocalTtsRunner,
  synthesizeCloudChunk,
  VoiceTtsError,
};

export interface VoiceTtsServiceDeps {
  readonly db: Db;
  readonly teamId: string;
  readonly machineHub: MachineWakeHub;
  readonly secretBox: KeySecretBox;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: typeof fetch;
  readonly localSynthesize?: LocalTtsSynthesizer;
  readonly systemTtsEngine?: SystemTtsEngine | null;
  readonly systemSynthesize?: SystemTtsSynthesizer | null;
  readonly timeoutMs?: number;
}

function resolveTeamSecretMap(
  db: Db,
  secretBox: KeySecretBox,
  teamId: string,
  env: Readonly<Record<string, string | undefined>>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && v.trim().length > 0) map.set(k, v.trim());
  }
  for (const row of listSecretsWithEnvValues({ db, box: secretBox }, teamId)) {
    if (row.projectId === null && row.kind === 'env' && typeof row.value === 'string') {
      const trimmed = row.value.trim();
      if (trimmed.length > 0) map.set(row.name, trimmed);
    }
  }
  return map;
}

function resolveCloudApiKey(
  provider: VoiceCloudTtsProvider,
  secrets: ReadonlyMap<string, string>,
): string | null {
  const spec = CLOUD_TTS_PROVIDER_SPECS[provider];
  const primary = secrets.get(spec.envKey);
  if (primary) return primary;
  for (const key of spec.fallbackEnvKeys) {
    const val = secrets.get(key);
    if (val) return val;
  }
  return null;
}

function pickCloudProvider(
  requested: VoiceCloudTtsProvider | undefined,
  secrets: ReadonlyMap<string, string>,
): { provider: VoiceCloudTtsProvider; apiKey: string } | null {
  if (requested !== undefined) {
    const key = resolveCloudApiKey(requested, secrets);
    return key ? { provider: requested, apiKey: key } : null;
  }
  for (const provider of VOICE_CLOUD_TTS_PROVIDERS) {
    const key = resolveCloudApiKey(provider, secrets);
    if (key) return { provider, apiKey: key };
  }
  return null;
}

export function getVoiceStatus(deps: VoiceTtsServiceDeps): VoiceStatusResponse {
  const secrets = resolveTeamSecretMap(
    deps.db,
    deps.secretBox,
    deps.teamId,
    deps.env ?? process.env,
  );
  const sttRunner = selectCapableRunner(deps.db, deps.machineHub, deps.teamId);
  const localRunners = listLocalTtsRunners(deps.db, deps.machineHub, deps.teamId);
  const configuredCloud = VOICE_CLOUD_TTS_PROVIDERS.find(
    (provider) => resolveCloudApiKey(provider, secrets) !== null,
  );
  const readyLocalModel = localRunners.flatMap((r) => r.readyModels)[0] ?? null;
  const systemEngine =
    deps.systemTtsEngine !== undefined ? deps.systemTtsEngine : detectSystemTtsEngine();
  const activeVoice =
    configuredCloud !== undefined
      ? { backend: 'cloud' as const, provider: configuredCloud }
      : readyLocalModel !== null
        ? { backend: 'local' as const, provider: readyLocalModel }
        : systemEngine !== null
          ? { backend: 'system' as const, provider: systemEngine }
          : { backend: 'none' as const, provider: null };

  return {
    sttAvailable: sttRunner !== null,
    sttMachineId: sttRunner?.id ?? null,
    cloudProviders: VOICE_CLOUD_TTS_PROVIDERS.map((provider) => ({
      provider,
      configured: resolveCloudApiKey(provider, secrets) !== null,
      defaultModel: CLOUD_TTS_PROVIDER_SPECS[provider].defaultModel,
      envKey: CLOUD_TTS_PROVIDER_SPECS[provider].envKey,
    })),
    localModels: VOICE_LOCAL_TTS_MODELS.map((m) => ({
      ...m,
      languages: [...m.languages],
    })),
    localRunners: localRunners.map((r) => ({
      machineId: r.machineId,
      machineName: r.machineName,
      readyModels: [...r.readyModels],
      idleUnloadMs: r.idleUnloadMs,
    })),
    systemTts: { available: systemEngine !== null, engine: systemEngine },
    activeVoice,
  };
}

export async function* streamSpokenSummaryTts(
  deps: VoiceTtsServiceDeps,
  request: VoiceSynthesisRequest,
  signal?: AbortSignal,
): AsyncGenerator<VoiceTtsStreamEvent, void, void> {
  const summary =
    request.mode === 'verbatim'
      ? {
          spokenText: request.text.trim(),
          sentences: [request.text.trim()],
          chunks: [request.text.trim()],
          fullContentCard: request.text,
          strippedBlocks: 0,
        }
      : extractSpokenSummary(request.text, {
          ...(request.maxSentences !== undefined ? { maxSentences: request.maxSentences } : {}),
        });

  yield { type: 'summary', summary };

  if (signal?.aborted) {
    yield {
      type: 'error',
      code: 'aborted',
      message: 'Voice synthesis interrupted by client barge-in',
      fallback: 'none',
    };
    return;
  }

  const secrets = resolveTeamSecretMap(
    deps.db,
    deps.secretBox,
    deps.teamId,
    deps.env ?? process.env,
  );
  const cloud = pickCloudProvider(request.provider, secrets);
  const localSel = request.allowLocalFallback
    ? selectLocalTtsRunner(
        deps.db,
        deps.machineHub,
        deps.teamId,
        request.preferredMachineId,
        request.localModelId,
      )
    : null;

  const systemEngine =
    deps.systemTtsEngine !== undefined ? deps.systemTtsEngine : detectSystemTtsEngine();
  const systemSynthesize =
    deps.systemSynthesize !== undefined
      ? deps.systemSynthesize
      : createSystemTtsSynthesizer(systemEngine);
  const canUseSystem = request.allowLocalFallback && systemSynthesize !== null;

  if (!cloud && !localSel && !canUseSystem) {
    const runners = listLocalTtsRunners(deps.db, deps.machineHub, deps.teamId);
    yield {
      type: 'error',
      code: runners.length > 0 ? 'local_model_not_installed' : 'no_tts_backend',
      message:
        runners.length > 0
          ? 'No cloud BYOK TTS key configured and no opt-in local TTS model (CosyVoice 2 / Fish Speech) is installed.'
          : 'No cloud BYOK TTS provider configured and no local TTS runner is online.',
      fallback: runners.length > 0 ? 'local-opt-in' : 'configure-cloud-byok',
    };
    return;
  }

  const fetchFn = deps.fetchFn ?? fetch;
  let activeBackend: 'cloud' | 'local' | 'system' = cloud ? 'cloud' : localSel ? 'local' : 'system';
  let activeProvider = cloud
    ? cloud.provider
    : localSel
      ? localSel.modelId
      : (systemEngine ?? 'system');
  let activeMachineId = cloud ? undefined : localSel?.runner.machineId;
  let fallbackUsed = !cloud && (localSel !== null || canUseSystem);

  const synthesizeLocal = async (sentence: string): Promise<SynthesizedAudioChunk> => {
    if (!localSel || !deps.localSynthesize) {
      throw new VoiceTtsError(
        'no_tts_backend',
        'Local TTS runner adapter is not attached',
        'configure-cloud-byok',
      );
    }
    return deps.localSynthesize({
      machineId: localSel.runner.machineId,
      modelId: localSel.modelId,
      text: sentence,
      ...(request.voice !== undefined ? { voice: request.voice } : {}),
      ...(request.speed !== undefined ? { speed: request.speed } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  };

  for (let i = 0; i < summary.chunks.length; i += 1) {
    const sentence = summary.chunks[i];
    if (!sentence) continue;
    if (signal?.aborted) {
      yield {
        type: 'error',
        code: 'aborted',
        message: 'Voice synthesis interrupted by client barge-in',
        fallback: 'none',
      };
      return;
    }
    try {
      let synthesized: SynthesizedAudioChunk;
      if (activeBackend === 'cloud' && cloud) {
        try {
          synthesized = await synthesizeCloudChunk({
            provider: cloud.provider,
            apiKey: cloud.apiKey,
            text: sentence,
            ...(request.model !== undefined ? { model: request.model } : {}),
            ...(request.voice !== undefined ? { voice: request.voice } : {}),
            ...(request.speed !== undefined ? { speed: request.speed } : {}),
            fetchFn,
            ...(signal !== undefined ? { signal } : {}),
            ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
          });
        } catch (cloudError) {
          if (signal?.aborted || !localSel || !deps.localSynthesize) throw cloudError;
          activeBackend = 'local';
          activeProvider = localSel.modelId;
          activeMachineId = localSel.runner.machineId;
          fallbackUsed = true;
          synthesized = await synthesizeLocal(sentence);
        }
      } else if (activeBackend === 'local') {
        synthesized = await synthesizeLocal(sentence);
      } else {
        if (!systemSynthesize) {
          throw new VoiceTtsError(
            'no_tts_backend',
            'System TTS engine is unavailable',
            'configure-cloud-byok',
          );
        }
        synthesized = await systemSynthesize({
          text: sentence,
          ...(request.voice !== undefined ? { voice: request.voice } : {}),
          ...(request.speed !== undefined ? { speed: request.speed } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
      }

      yield {
        type: 'audio',
        chunkIndex: i,
        totalChunks: summary.chunks.length,
        sentence,
        mimeType: synthesized.mimeType,
        audioBase64: synthesized.audio.toString('base64'),
        backend: activeBackend,
        provider: activeProvider,
        ...(activeMachineId !== undefined ? { machineId: activeMachineId } : {}),
      };
    } catch (error) {
      if (error instanceof VoiceTtsError) {
        yield {
          type: 'error',
          code: error.code,
          message: error.message.slice(0, 500),
          fallback: error.fallback,
        };
        return;
      }
      yield {
        type: 'error',
        code: signal?.aborted ? 'aborted' : 'provider_error',
        message: (error instanceof Error ? error.message : 'TTS synthesis failed').slice(0, 500),
        fallback: 'none',
      };
      return;
    }
  }

  yield {
    type: 'done',
    totalChunks: summary.chunks.length,
    backend: activeBackend,
    provider: activeProvider,
    fallbackUsed,
    ...(activeMachineId !== undefined ? { machineId: activeMachineId } : {}),
  };
}
