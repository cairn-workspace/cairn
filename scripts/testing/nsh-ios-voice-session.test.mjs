import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIosVoiceInterruptionGuard,
  evaluateIosVoiceReadiness,
  normalizeAudioLevelToBar,
  pcm16ChunkDurationMs,
  shouldFlushRunnerPcmChunk,
} from '../../apps/nsh/src/lib/ios-voice-session.ts';

test('evaluates iOS voice readiness across permission states and runner/system engine fallback', () => {
  const denied = evaluateIosVoiceReadiness({
    platform: 'ios',
    micPermission: 'denied',
    speechPermission: 'granted',
    hasRunnerSpeechModel: true,
    hasNativeMicrophone: true,
  });
  assert.equal(denied.engine, 'blocked');
  assert.equal(denied.action, 'open_settings');

  const prompt = evaluateIosVoiceReadiness({
    platform: 'ios',
    micPermission: 'undetermined',
    speechPermission: 'undetermined',
    hasRunnerSpeechModel: false,
    hasNativeMicrophone: false,
  });
  assert.equal(prompt.engine, 'system');
  assert.equal(prompt.action, 'prompt_permission');

  const runnerReady = evaluateIosVoiceReadiness({
    platform: 'ios',
    micPermission: 'granted',
    speechPermission: 'denied',
    hasRunnerSpeechModel: true,
    hasNativeMicrophone: true,
  });
  assert.equal(runnerReady.engine, 'runner');
  assert.equal(runnerReady.action, 'none');

  const fallbackToSystem = evaluateIosVoiceReadiness({
    platform: 'ios',
    micPermission: 'granted',
    speechPermission: 'granted',
    hasRunnerSpeechModel: true,
    hasNativeMicrophone: false,
  });
  assert.equal(fallbackToSystem.engine, 'system');
  assert.equal(fallbackToSystem.fallbackReason, 'ios_microphone_unavailable');
});

test('handles incoming phone call audio session interruption cleanly without hanging in listening state', () => {
  const events = [];
  const guard = createIosVoiceInterruptionGuard({
    onPauseCapture: (reason) => events.push(`pause:${reason}`),
    onCommitPartial: () => events.push('commit'),
  });

  guard.markListening();
  assert.equal(guard.state(), 'listening');

  const began = guard.handleInterruptionBegan('phone_call');
  assert.equal(began.interrupted, true);
  assert.equal(began.shouldCommitPartial, true);
  assert.equal(guard.state(), 'interrupted');
  assert.deepEqual(events, ['commit', 'pause:phone_call']);

  const ended = guard.handleInterruptionEnded({ shouldResume: true });
  assert.equal(ended.canResume, true);
  assert.equal(guard.state(), 'resumable');

  guard.reset();
  assert.equal(guard.state(), 'idle');
});

test('normalizes dB waveform bars identically to microphone.rs and computes 16kHz PCM framing', () => {
  assert.equal(normalizeAudioLevelToBar(null), 0);
  assert.equal(normalizeAudioLevelToBar(-160), 0);
  assert.ok(normalizeAudioLevelToBar(-30) > 0.4);
  assert.equal(normalizeAudioLevelToBar(0), 1);

  assert.equal(pcm16ChunkDurationMs(32_000, 16_000), 1000);
  assert.equal(shouldFlushRunnerPcmChunk(32_000, 10), true);
  assert.equal(shouldFlushRunnerPcmChunk(3_200, 100), true);
  assert.equal(shouldFlushRunnerPcmChunk(1_600, 50), false);
});
