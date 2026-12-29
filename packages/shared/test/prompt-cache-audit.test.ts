import { describe, expect, it } from 'vitest';
import {
  classifyPromptCacheTurn,
  computePromptPrefixSnapshot,
  createPromptCacheAuditLog,
} from '../src/node/prompt-cache-audit.js';
import {
  ANTHROPIC_LONG_TTL_MS,
  ANTHROPIC_SHORT_TTL_MS,
  cacheTtlMsFor,
  OPENAI_DEFAULT_TTL_MS,
  volatileReuseMsFor,
} from '../src/protocol/cold-slim.js';

describe('prompt-cache-audit', () => {
  it('canonicalizes key order across tool schemas and classifies warm hits vs layer drifts', () => {
    const toolsA = [
      {
        name: 'todos',
        description: 'Manage tasks',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'number' }, status: { type: 'string' } },
        },
      },
    ];
    const toolsB = [
      {
        description: 'Manage tasks',
        parameters: {
          properties: { status: { type: 'string' }, limit: { type: 'number' } },
          type: 'object',
        },
        name: 'todos',
      },
    ];

    const turn1 = computePromptPrefixSnapshot({
      sentAt: 1_000,
      modelKey: 'anthropic/claude-sonnet-5-5',
      effort: 'low',
      systemPrompt: 'System L0 instructions',
      tools: toolsA,
      messages: [{ role: 'user', content: 'hi', timestamp: 1_000 }],
    });
    const entry1 = classifyPromptCacheTurn({
      prev: null,
      curr: turn1,
      ttlMs: ANTHROPIC_LONG_TTL_MS,
      usage: { input: 2_500, cacheRead: 0, cacheWrite: 2_500 },
      scope: 'coordinator',
      conversationId: 'conv-1',
      threadId: 'thread-1',
      stepId: 'step-1',
    });
    expect(entry1.reason).toBe('FIRST_TURN');
    expect(entry1.expectedWarm).toBe(false);
    expect(entry1.unexpectedMiss).toBe(false);

    const turn2 = computePromptPrefixSnapshot({
      sentAt: 15_000,
      modelKey: 'anthropic/claude-sonnet-5-5',
      effort: 'low',
      systemPrompt: 'System L0 instructions',
      tools: toolsB,
      messages: [
        { role: 'user', content: 'hi', timestamp: 1_000 },
        { role: 'assistant', content: 'hello', timestamp: 2_000 },
        { role: 'user', content: 'next', timestamp: 15_000 },
      ],
    });
    const entry2 = classifyPromptCacheTurn({
      prev: turn1,
      curr: turn2,
      ttlMs: ANTHROPIC_LONG_TTL_MS,
      usage: { input: 100, cacheRead: 2_500, cacheWrite: 200 },
      scope: 'coordinator',
      conversationId: 'conv-1',
      threadId: 'thread-1',
      stepId: 'step-2',
    });
    expect(entry2.changedLayers).toEqual([]);
    expect(entry2.expectedWarm).toBe(true);
    expect(entry2.reason).toBe('HIT');
    expect(entry2.unexpectedMiss).toBe(false);
    expect(entry2.hitRate).toBeCloseTo(2500 / 2800, 4);

    const turn3SystemDrift = computePromptPrefixSnapshot({
      sentAt: 30_000,
      modelKey: 'anthropic/claude-sonnet-5-5',
      effort: 'low',
      systemPrompt: 'System L0 instructions v2',
      tools: toolsB,
      messages: [
        { role: 'user', content: 'hi', timestamp: 1_000 },
        { role: 'assistant', content: 'hello', timestamp: 2_000 },
        { role: 'user', content: 'next', timestamp: 15_000 },
        { role: 'user', content: 'again', timestamp: 30_000 },
      ],
    });
    const entry3 = classifyPromptCacheTurn({
      prev: turn2,
      curr: turn3SystemDrift,
      ttlMs: ANTHROPIC_LONG_TTL_MS,
      usage: { input: 2_900, cacheRead: 0, cacheWrite: 2_900 },
      scope: 'coordinator',
      conversationId: 'conv-1',
    });
    expect(entry3.reason).toBe('SYSTEM_DRIFT');
    expect(entry3.changedLayers).toEqual(['l0_system']);
    expect(entry3.unexpectedMiss).toBe(false);

    const turn4ToolsDrift = computePromptPrefixSnapshot({
      sentAt: 45_000,
      modelKey: 'anthropic/claude-sonnet-5-5',
      effort: 'low',
      systemPrompt: 'System L0 instructions v2',
      tools: [...toolsB, { name: 'projects', description: 'List projects', parameters: {} }],
      messages: [
        { role: 'user', content: 'hi', timestamp: 1_000 },
        { role: 'assistant', content: 'hello', timestamp: 2_000 },
        { role: 'user', content: 'next', timestamp: 15_000 },
        { role: 'user', content: 'again', timestamp: 30_000 },
      ],
    });
    const entry4 = classifyPromptCacheTurn({
      prev: turn3SystemDrift,
      curr: turn4ToolsDrift,
      ttlMs: ANTHROPIC_LONG_TTL_MS,
      usage: { input: 3_100, cacheRead: 0, cacheWrite: 3_100 },
      scope: 'coordinator',
      conversationId: 'conv-1',
    });
    expect(entry4.reason).toBe('TOOLS_DRIFT');
    expect(entry4.changedLayers).toEqual(['l1_tools']);

    const turn5PrefixRewrite = computePromptPrefixSnapshot({
      sentAt: 60_000,
      modelKey: 'anthropic/claude-sonnet-5-5',
      effort: 'low',
      systemPrompt: 'System L0 instructions v2',
      tools: [...toolsB, { name: 'projects', description: 'List projects', parameters: {} }],
      messages: [
        { role: 'user', content: '[shortened]', timestamp: 1_000 },
        { role: 'assistant', content: 'hello', timestamp: 2_000 },
        { role: 'user', content: 'next', timestamp: 15_000 },
        { role: 'user', content: 'again', timestamp: 30_000 },
        { role: 'user', content: 'rewritten', timestamp: 60_000 },
      ],
    });
    const entry5 = classifyPromptCacheTurn({
      prev: turn4ToolsDrift,
      curr: turn5PrefixRewrite,
      ttlMs: ANTHROPIC_LONG_TTL_MS,
      usage: { input: 3_000, cacheRead: 0, cacheWrite: 3_000 },
      scope: 'coordinator',
      conversationId: 'conv-1',
    });
    expect(entry5.reason).toBe('PREFIX_REWRITE');
    expect(entry5.changedLayers).toEqual(['l2_prefix']);
  });

  it('distinguishes TTL_EXPIRED, MODEL_SWITCH, EFFORT_SWITCH, PROVIDER_NO_CACHE, and UNKNOWN_MISS', () => {
    const base = computePromptPrefixSnapshot({
      sentAt: 10_000,
      modelKey: 'openai/gpt-6.1-sol',
      effort: 'medium',
      systemPrompt: 'sys',
      tools: [],
      messages: [{ role: 'user', content: 'q1', timestamp: 10_000 }],
    });
    const appendedMessages = [
      { role: 'user', content: 'q1', timestamp: 10_000 },
      { role: 'user', content: 'q2', timestamp: 10_000 + OPENAI_DEFAULT_TTL_MS },
    ];

    const ttlMiss = classifyPromptCacheTurn({
      prev: base,
      curr: computePromptPrefixSnapshot({
        sentAt: 10_000 + OPENAI_DEFAULT_TTL_MS,
        modelKey: 'openai/gpt-6.1-sol',
        effort: 'medium',
        systemPrompt: 'sys',
        tools: [],
        messages: appendedMessages,
      }),
      ttlMs: OPENAI_DEFAULT_TTL_MS,
      usage: { input: 2_000, cacheRead: 0, cacheWrite: 0 },
      scope: 'thread',
      conversationId: 'c1',
    });
    expect(ttlMiss.reason).toBe('TTL_EXPIRED');
    expect(ttlMiss.expectedWarm).toBe(false);
    expect(ttlMiss.unexpectedMiss).toBe(false);

    const unexpected = classifyPromptCacheTurn({
      prev: base,
      curr: computePromptPrefixSnapshot({
        sentAt: 20_000,
        modelKey: 'openai/gpt-6.1-sol',
        effort: 'medium',
        systemPrompt: 'sys',
        tools: [],
        messages: appendedMessages,
      }),
      ttlMs: OPENAI_DEFAULT_TTL_MS,
      usage: { input: 2_000, cacheRead: 0, cacheWrite: 2_000 },
      scope: 'coordinator',
      conversationId: 'c1',
    });
    expect(unexpected.reason).toBe('UNKNOWN_MISS');
    expect(unexpected.expectedWarm).toBe(true);
    expect(unexpected.unexpectedMiss).toBe(true);

    const modelSwitch = classifyPromptCacheTurn({
      prev: base,
      curr: computePromptPrefixSnapshot({
        sentAt: 20_000,
        modelKey: 'anthropic/claude-opus-5-5',
        effort: 'medium',
        systemPrompt: 'sys',
        tools: [],
        messages: appendedMessages,
      }),
      ttlMs: ANTHROPIC_LONG_TTL_MS,
      usage: { input: 2_000, cacheRead: 0, cacheWrite: 2_000 },
      scope: 'coordinator',
      conversationId: 'c1',
    });
    expect(modelSwitch.reason).toBe('MODEL_SWITCH');

    const effortSwitch = classifyPromptCacheTurn({
      prev: base,
      curr: computePromptPrefixSnapshot({
        sentAt: 20_000,
        modelKey: 'openai/gpt-6.1-sol',
        effort: 'high',
        systemPrompt: 'sys',
        tools: [],
        messages: appendedMessages,
      }),
      ttlMs: OPENAI_DEFAULT_TTL_MS,
      usage: { input: 2_000, cacheRead: 0, cacheWrite: 0 },
      scope: 'coordinator',
      conversationId: 'c1',
    });
    expect(effortSwitch.reason).toBe('EFFORT_SWITCH');

    const noCache = classifyPromptCacheTurn({
      prev: base,
      curr: computePromptPrefixSnapshot({
        sentAt: 20_000,
        modelKey: 'openai/gpt-6.1-sol',
        effort: 'medium',
        systemPrompt: 'sys',
        tools: [],
        messages: appendedMessages,
      }),
      ttlMs: null,
      usage: { input: 2_000, cacheRead: 0, cacheWrite: 0 },
      scope: 'coordinator',
      conversationId: 'c1',
    });
    expect(noCache.reason).toBe('PROVIDER_NO_CACHE');
  });

  it('tracks ring-buffered summaries and filters by threadId', () => {
    const log = createPromptCacheAuditLog(3);
    const snap = computePromptPrefixSnapshot({
      sentAt: 100,
      modelKey: 'anthropic/claude-opus-5-5',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi', timestamp: 100 }],
    });
    log.record(
      classifyPromptCacheTurn({
        prev: null,
        curr: snap,
        ttlMs: ANTHROPIC_LONG_TTL_MS,
        usage: { input: 500, cacheRead: 0, cacheWrite: 500 },
        scope: 'coordinator',
        conversationId: 'conv-a',
        threadId: 't-a',
      }),
    );
    log.record(
      classifyPromptCacheTurn({
        prev: snap,
        curr: snap,
        ttlMs: ANTHROPIC_LONG_TTL_MS,
        usage: { input: 50, cacheRead: 500, cacheWrite: 0 },
        scope: 'coordinator',
        conversationId: 'conv-a',
        threadId: 't-a',
      }),
    );
    log.record(
      classifyPromptCacheTurn({
        prev: snap,
        curr: snap,
        ttlMs: ANTHROPIC_LONG_TTL_MS,
        usage: { input: 1_500, cacheRead: 0, cacheWrite: 1_500 },
        scope: 'thread',
        conversationId: 'conv-b',
        threadId: 't-b',
      }),
    );
    const threadA = log.snapshot('t-a');
    expect(threadA.summary.totalTurns).toBe(2);
    expect(threadA.summary.hitTurns).toBe(1);
    expect(threadA.summary.warmExpectedTurns).toBe(1);
    expect(threadA.recent).toHaveLength(2);
    expect(threadA.recent[0]?.reason).toBe('HIT');
  });

  it('preserves provider TTLs in volatileReuseMsFor instead of clamping non-anthropic routes to 5m', () => {
    expect(volatileReuseMsFor('openai/gpt-6.1-sol', {})).toBe(OPENAI_DEFAULT_TTL_MS);
    expect(volatileReuseMsFor('anthropic/claude-opus-5-5', {})).toBe(ANTHROPIC_LONG_TTL_MS);
    expect(
      volatileReuseMsFor('anthropic-ultra/claude-opus-5-5', {}, { api: 'anthropic-messages' }),
    ).toBe(ANTHROPIC_LONG_TTL_MS);
    expect(
      cacheTtlMsFor('long', 'anthropic-ultra/claude-opus-5-5', { api: 'anthropic-messages' }),
    ).toBe(ANTHROPIC_LONG_TTL_MS);
    expect(
      volatileReuseMsFor(
        'anthropic-ultra/claude-opus-5-5',
        { CAIRN_PI_CACHE_RETENTION: 'short' },
        { api: 'anthropic-messages' },
      ),
    ).toBe(ANTHROPIC_SHORT_TTL_MS);
    expect(volatileReuseMsFor('deepseek/deepseek-v4.1-flash', {})).toBe(ANTHROPIC_SHORT_TTL_MS);
  });
});
