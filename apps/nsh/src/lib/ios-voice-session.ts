export type IosPermissionState = 'undetermined' | 'granted' | 'denied' | 'restricted';

export type IosAudioInterruptionReason = 'phone_call' | 'siri' | 'alarm' | 'route_change';

export type IosVoiceInterruptionState = 'idle' | 'listening' | 'interrupted' | 'resumable';

export interface IosVoiceReadinessInput {
  platform: string;
  micPermission: IosPermissionState;
  speechPermission: IosPermissionState;
  hasRunnerSpeechModel: boolean;
  hasNativeMicrophone: boolean;
}

export interface IosVoiceReadinessResult {
  engine: 'runner' | 'system' | 'blocked';
  action: 'none' | 'prompt_permission' | 'open_settings';
  fallbackReason?: 'ios_microphone_unavailable' | 'runner_model_unavailable';
  message?: string;
}

export interface IosVoiceInterruptionCallbacks {
  onPauseCapture: (reason: IosAudioInterruptionReason) => void;
  onCommitPartial: () => void;
}

export interface IosVoiceInterruptionGuard {
  state(): IosVoiceInterruptionState;
  markListening(): void;
  handleInterruptionBegan(reason: IosAudioInterruptionReason): {
    interrupted: boolean;
    reason: IosAudioInterruptionReason;
    shouldCommitPartial: boolean;
  };
  handleInterruptionEnded(input: { shouldResume: boolean }): {
    canResume: boolean;
  };
  reset(): void;
}

const DEFAULT_QUIET_DB = -50;
const DEFAULT_LOUD_DB = -12;
const RUNNER_FRAME_BYTES = 32_000;
const RUNNER_TAKE_MS = 100;

export function evaluateIosVoiceReadiness(
  input: IosVoiceReadinessInput,
): IosVoiceReadinessResult {
  if (input.micPermission === 'denied' || input.micPermission === 'restricted') {
    return {
      engine: 'blocked',
      action: 'open_settings',
      message: '请先在系统设置中允许 Cairn 使用麦克风',
    };
  }

  const canUseRunner = input.hasRunnerSpeechModel && input.hasNativeMicrophone;
  if (canUseRunner) {
    return {
      engine: 'runner',
      action: input.micPermission === 'undetermined' ? 'prompt_permission' : 'none',
    };
  }

  if (input.speechPermission === 'denied' || input.speechPermission === 'restricted') {
    return {
      engine: 'blocked',
      action: 'open_settings',
      message: '请先在系统设置中允许 Cairn 使用语音识别',
    };
  }

  const needsPrompt =
    input.micPermission === 'undetermined' || input.speechPermission === 'undetermined';
  const fallbackReason =
    input.hasRunnerSpeechModel && !input.hasNativeMicrophone
      ? 'ios_microphone_unavailable'
      : undefined;

  return {
    engine: 'system',
    action: needsPrompt ? 'prompt_permission' : 'none',
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
  };
}

export function createIosVoiceInterruptionGuard(
  callbacks: IosVoiceInterruptionCallbacks,
): IosVoiceInterruptionGuard {
  let current: IosVoiceInterruptionState = 'idle';

  return {
    state: () => current,
    markListening(): void {
      current = 'listening';
    },
    handleInterruptionBegan(reason: IosAudioInterruptionReason) {
      if (current !== 'listening') {
        return { interrupted: false, reason, shouldCommitPartial: false };
      }
      current = 'interrupted';
      callbacks.onCommitPartial();
      callbacks.onPauseCapture(reason);
      return { interrupted: true, reason, shouldCommitPartial: true };
    },
    handleInterruptionEnded(input: { shouldResume: boolean }) {
      if (current !== 'interrupted') {
        return { canResume: false };
      }
      current = input.shouldResume ? 'resumable' : 'idle';
      return { canResume: input.shouldResume };
    },
    reset(): void {
      current = 'idle';
    },
  };
}

/**
 * Normalizes a dBFS audio meter reading to [0, 1] using the same [-50, -12] dB
 * curve as `apps/nsh/native/src/microphone.rs` (`loudness()`).
 */
export function normalizeAudioLevelToBar(
  decibels: number | null,
  bounds?: { quietDb?: number; loudDb?: number },
): number {
  if (decibels === null || !Number.isFinite(decibels)) return 0;
  const quiet = bounds?.quietDb ?? DEFAULT_QUIET_DB;
  const loud = bounds?.loudDb ?? DEFAULT_LOUD_DB;
  if (loud <= quiet) return 0;
  return Math.max(0, Math.min(1, (decibels - quiet) / (loud - quiet)));
}

export function pcm16ChunkDurationMs(byteLength: number, sampleRateHz = 16_000): number {
  if (byteLength <= 0 || sampleRateHz <= 0) return 0;
  const samples = byteLength / 2;
  return Math.round((samples / sampleRateHz) * 1000);
}

export function shouldFlushRunnerPcmChunk(bufferedBytes: number, elapsedMs: number): boolean {
  if (bufferedBytes <= 0) return false;
  return bufferedBytes >= RUNNER_FRAME_BYTES || elapsedMs >= RUNNER_TAKE_MS;
}
