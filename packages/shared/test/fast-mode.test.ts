import { describe, expect, test } from 'vitest';
import {
  CODEX_FAST_SERVICE_TIER,
  isFastModeServiceTier,
  machineOarWorkerEventSchema,
  modelSourceModelSchema,
  modelSupportsFastMode,
  oarRuntimeModelSchema,
  oarSessionSchema,
  oarWorkerDispatchRequestSchema,
  serviceTierSchema,
} from '../src/index.js';

describe('fast-mode shared metadata and schemas', () => {
  test('marks known GPT-6, GPT-5.6, and GPT-5.4 Codex model families as fast-mode capable', () => {
    expect(CODEX_FAST_SERVICE_TIER).toBe('fast');
    const supportedIds = [
      'gpt-6.3-astra',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6-astra',
      'gpt-6.1-sol',
      'gpt-6.1-terra',
      'gpt-6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.4-codex',
      'openai/gpt-6.1-sol',
      'openai-codex/gpt-6.2-astra',
      'gpt-6.1-sol-2026-11-01',
      'GPT-5.6-Sol',
    ];
    for (const id of supportedIds) {
      expect(modelSupportsFastMode(id), id).toBe(true);
    }

    const unsupportedIds = [
      '',
      'gpt-5',
      'gpt-5.1',
      'gpt-5.2',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-6-mini',
      'gpt-5.6-cyber',
      'gpt-oss-120b-medium',
      'claude-opus-5-5',
      'gemini-4-carbon',
      'swe-2-1-medium',
    ];
    for (const id of unsupportedIds) {
      expect(modelSupportsFastMode(id), id).toBe(false);
    }
  });

  test('scopes static fallback to OpenAI/Codex and lets live serviceTiers override', () => {
    expect(modelSupportsFastMode('gpt-6.1-sol', { runtime: 'codex' })).toBe(true);
    expect(modelSupportsFastMode('gpt-6.1-sol', { runtime: 'pi', provider: 'openai-codex' })).toBe(
      true,
    );
    expect(modelSupportsFastMode('gpt-6.1-sol', { runtime: 'pi', provider: 'openai' })).toBe(true);
    expect(modelSupportsFastMode('gpt-6.1-sol', { runtime: 'devin', provider: 'devin' })).toBe(
      false,
    );
    expect(modelSupportsFastMode('gpt-6.1-sol', { runtime: 'claude', provider: 'anthropic' })).toBe(
      false,
    );
    expect(modelSupportsFastMode('custom-model', { serviceTiers: ['fast'] })).toBe(true);
    expect(modelSupportsFastMode('custom-model', { serviceTiers: ['priority'] })).toBe(true);
    expect(modelSupportsFastMode('gpt-6.1-sol', { runtime: 'codex', serviceTiers: [] })).toBe(
      false,
    );
    expect(modelSupportsFastMode('gpt-6.1-sol', { runtime: 'codex', serviceTiers: ['flex'] })).toBe(
      false,
    );
  });

  test('validates serviceTier values and detects fast-mode tiers', () => {
    for (const tier of ['default', 'fast', 'priority', 'flex']) {
      expect(serviceTierSchema.safeParse(tier).success).toBe(true);
    }
    expect(serviceTierSchema.safeParse('turbo').success).toBe(false);
    expect(isFastModeServiceTier('fast')).toBe(true);
    expect(isFastModeServiceTier('priority')).toBe(true);
    expect(isFastModeServiceTier('default')).toBe(false);
    expect(isFastModeServiceTier('flex')).toBe(false);
    expect(isFastModeServiceTier(undefined)).toBe(false);
    expect(isFastModeServiceTier(null)).toBe(false);
  });

  test('carries supportsFastMode and serviceTier across model and worker wire schemas', () => {
    const runtimeModel = oarRuntimeModelSchema.parse({
      id: 'gpt-6.1-sol',
      name: 'GPT-6.1 Sol',
      supportsFastMode: true,
    });
    expect(runtimeModel.supportsFastMode).toBe(true);

    const sourceModel = modelSourceModelSchema.parse({
      id: 'gpt-6.1-sol',
      name: 'GPT-6.1 Sol',
      supportsFastMode: true,
    });
    expect(sourceModel.supportsFastMode).toBe(true);

    const dispatch = oarWorkerDispatchRequestSchema.parse({
      prompt: 'Run task fast',
      runtime: 'codex',
      serviceTier: 'fast',
    });
    expect(dispatch.serviceTier).toBe('fast');
    expect(
      oarWorkerDispatchRequestSchema.safeParse({
        prompt: 'Bad tier',
        serviceTier: 'invalid-tier',
      }).success,
    ).toBe(false);

    const event = machineOarWorkerEventSchema.parse({
      type: 'oar.worker',
      sessionId: 'sess-1',
      runtime: 'codex',
      prompt: 'go',
      runEpoch: 1,
      serviceTier: 'fast',
    });
    expect(event.serviceTier).toBe('fast');

    const session = oarSessionSchema.parse({
      id: 'sess-1',
      teamId: 'team-1',
      kind: 'worker',
      runtime: 'codex',
      runtimeSessionId: null,
      machineId: null,
      status: 'opening',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      disposeAfterIdleMs: null,
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
      serviceTier: 'fast',
      fastMode: true,
    });
    expect(session.serviceTier).toBe('fast');
    expect(session.fastMode).toBe(true);
  });
});
