import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client.js';
import {
  computeRmsLevel,
  float32ToPcm16,
  isNoCapableRunnerError,
  mergeVoiceInsertion,
  selectTranscribeRunner,
} from '../src/lib/voice-input.js';

describe('voice input helpers', () => {
  it('downsamples float32 audio to 16 kHz mono s16le PCM and computes loudness level', () => {
    const input = new Float32Array(480);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((i / 48) * Math.PI * 2) * 0.5;
    }
    const pcm = float32ToPcm16(input, 48_000, 16_000);
    expect(pcm.byteLength).toBe(160 * 2);
    expect(computeRmsLevel(input)).toBeGreaterThan(0.2);
    expect(computeRmsLevel(new Float32Array(100))).toBe(0);
  });

  it('picks only online runners advertising available transcribe capability', () => {
    const machines = [
      {
        id: 'm1',
        name: 'Offline Mac',
        online: false,
        capabilities: {
          mcpServers: [],
          skills: [],
          transcribe: { supported: true as const, available: true },
        },
      },
      {
        id: 'm2',
        name: 'Linux Worker',
        online: true,
        capabilities: { mcpServers: [], skills: [] },
      },
      {
        id: 'm3',
        name: 'Mac mini',
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          computerName: 'Mac mini',
          transcribe: { supported: true as const, available: true, streaming: true },
        },
      },
    ];
    expect(selectTranscribeRunner(machines)?.id).toBe('m3');
    expect(selectTranscribeRunner(machines.slice(0, 2))).toBeNull();
  });

  it('inserts mixed Chinese, English, and project names cleanly with spacing at Latin boundaries', () => {
    const first = mergeVoiceInsertion({
      baseDraft: 'Check',
      rangeStart: 5,
      rangeEnd: 5,
      text: 'Cairn 的语音转写 PR',
    });
    expect(first.draft).toBe('Check Cairn 的语音转写 PR');

    const replaced = mergeVoiceInsertion({
      baseDraft: 'Check',
      rangeStart: 5,
      rangeEnd: 5,
      text: 'Cairn Web 的语音转写功能已完成',
    });
    expect(replaced.draft).toBe('Check Cairn Web 的语音转写功能已完成');
  });

  it('recognizes structured ApiError no_capable_runner responses for fallback notice', () => {
    expect(
      isNoCapableRunnerError(
        new ApiError(503, 'No online runner', undefined, {
          code: 'no_capable_runner',
          fallback: 'system-speech',
        }),
      ),
    ).toBe(true);
    expect(isNoCapableRunnerError(new ApiError(500, 'Boom', undefined, { code: 'failed' }))).toBe(
      false,
    );
    expect(isNoCapableRunnerError(new Error('network'))).toBe(false);
  });
});
