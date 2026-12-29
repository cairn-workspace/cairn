import { describe, expect, it } from 'vitest';
import {
  COORDINATOR_COMPACT_AT,
  compactAtForModel,
  WORKER_COMPACT_AT,
} from '../src/models/agent-backend.js';
import { agentTurnPolicyFor } from '../src/protocol/agent-turn.js';

describe('compactAtForModel', () => {
  it('scales compaction threshold uniformly by model context window without per-model Haiku hardcoding', () => {
    expect(
      compactAtForModel({
        kind: 'coordinator',
        contextWindow: 1_000_000,
        modelId: 'anthropic/claude-opus-5-5',
      }),
    ).toBe(367_000);
    expect(
      compactAtForModel({
        kind: 'task',
        contextWindow: 1_000_000,
        modelId: 'anthropic/claude-sonnet-5-5',
      }),
    ).toBe(320_000);
    expect(
      compactAtForModel({
        kind: 'coordinator',
        contextWindow: 1_000_000,
        modelId: 'anthropic/claude-haiku-5-5',
      }),
    ).toBe(367_000);
    expect(
      compactAtForModel({
        kind: 'task',
        contextWindow: 1_000_000,
        modelId: 'claude-haiku-5.5',
      }),
    ).toBe(320_000);
    expect(
      compactAtForModel({
        kind: 'coordinator',
        contextWindow: 272_000,
        modelId: 'openai/gpt-6.1-sol',
      }),
    ).toBe(231_200);
    expect(
      compactAtForModel({
        kind: 'task',
        contextWindow: 272_000,
        modelId: 'openai/gpt-6.1-sol',
      }),
    ).toBe(217_600);
    expect(
      compactAtForModel({
        kind: 'coordinator',
        contextWindow: 400_000,
        modelId: 'custom/wide-model',
      }),
    ).toBe(300_000);
    expect(
      compactAtForModel({
        kind: 'coordinator',
        contextWindow: 200_000,
        modelId: 'anthropic/claude-sonnet-4-6',
      }),
    ).toBe(COORDINATOR_COMPACT_AT);
    expect(
      compactAtForModel({
        kind: 'task',
        contextWindow: 200_000,
        modelId: 'anthropic/claude-sonnet-4-6',
      }),
    ).toBe(WORKER_COMPACT_AT);
  });

  it('threads optional contextWindow and modelId through agentTurnPolicyFor', () => {
    expect(
      agentTurnPolicyFor({
        stepKind: 'chief',
        conversationId: 'chief-1',
        contextWindow: 1_000_000,
        modelId: 'anthropic/claude-opus-5-5',
      }).compactAt,
    ).toBe(367_000);
    expect(
      agentTurnPolicyFor({
        stepKind: 'build',
        conversationId: 'build-1',
        contextWindow: 1_000_000,
        modelId: 'anthropic/claude-haiku-5-5',
      }).compactAt,
    ).toBe(320_000);
  });
});
