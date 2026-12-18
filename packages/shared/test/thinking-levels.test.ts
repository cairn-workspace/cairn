import { describe, expect, it } from 'vitest';
import {
  acpThoughtLevel,
  acpThoughtLevels,
  canonicalHarnessWireModel,
  claudeCodeThinkingDefault,
  claudeCodeThinkingLevels,
  devinCatalogFamilies,
  devinInferredThinking,
  devinVariantEffort,
  devinWireModel,
  devinWireModelAtEffort,
  distinctThinkingLevels,
  oarInferredThinking,
} from '../src/thinking-levels.js';

const FULL = ['low', 'medium', 'high', 'xhigh', 'max'];

describe('claudeCodeThinkingLevels', () => {
  it.each([
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-fable-5-2',
    'claude-fable-5-1',
    'claude-fable-5',
    'claude-sonnet-5',
    'claude-opus-5',
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-mythos-5',
    'claude-opus-6',
    'claude-opus-5-5[1m]',
  ])('offers every level on %s', (modelId) => {
    expect(claudeCodeThinkingLevels(modelId)).toEqual(FULL);
  });

  it.each(['claude-opus-4-6', 'claude-sonnet-4-6'])(
    'drops only xhigh on %s (the CLI denies xhigh there)',
    (modelId) => {
      expect(claudeCodeThinkingLevels(modelId)).toEqual(['low', 'medium', 'high', 'max']);
    },
  );

  it.each(['claude-opus-4-5', 'claude-opus-4-5-20251101'])(
    'drops xhigh and max on %s',
    (modelId) => {
      expect(claudeCodeThinkingLevels(modelId)).toEqual(['low', 'medium', 'high']);
    },
  );

  it.each([
    'claude-haiku-4-5',
    'claude-haiku-4-5-20251001',
    'claude-sonnet-4-5',
    'claude-sonnet-4-5-20250929',
    'claude-sonnet-4-0',
    'claude-opus-4-0',
    'claude-opus-4-1',
    'claude-opus-4-1-20250805',
    'claude-3-7-sonnet',
    'claude-3-5-haiku',
    'kimi-k3',
    'deepseek-v4-pro',
    'my-finetuned-model',
    'sonnet',
  ])('offers nothing on %s', (modelId) => {
    expect(claudeCodeThinkingLevels(modelId)).toEqual([]);
  });

  it('offers nothing on a custom backend, whatever the model', () => {
    expect(claudeCodeThinkingLevels('claude-opus-4-8', { customBackend: true })).toEqual([]);
  });
});

describe('claudeCodeThinkingDefault', () => {
  it.each([
    ['claude-opus-5-5', 'medium'],
    ['claude-sonnet-5-5', 'medium'],
    ['claude-haiku-5-5', 'medium'],
    ['claude-fable-5-2', 'medium'],
    ['claude-opus-4-7', 'xhigh'],
    ['claude-opus-4-8', 'high'],
    ['claude-opus-4-6', 'high'],
    ['claude-sonnet-4-6', 'high'],
    ['claude-opus-4-5', 'high'],
    ['claude-sonnet-5', 'high'],
    ['claude-opus-5-5[1m]', 'medium'],
  ] as const)('resolves %s to %s', (modelId, expected) => {
    expect(claudeCodeThinkingDefault(modelId)).toBe(expected);
  });

  it.each(['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-3-7-sonnet', 'kimi-k3'])(
    'has no default where effort is not supported: %s',
    (modelId) => {
      expect(claudeCodeThinkingDefault(modelId)).toBeUndefined();
    },
  );

  it('has no default on a custom backend', () => {
    expect(claudeCodeThinkingDefault('claude-opus-4-7', { customBackend: true })).toBeUndefined();
  });
});

describe('oarInferredThinking', () => {
  it('infers Hy4 flash effort when the harness reports no effort levels', () => {
    for (const id of ['hy4flash-free', 'hy4flash', 'hy4std', 'hy4-flash', 'hy4-flash-free']) {
      expect(oarInferredThinking(id)).toEqual({
        thinkingLevels: ['off', 'low', 'medium', 'high'],
        thinkingDefault: 'high',
      });
    }
  });

  it('does not infer effort for unrelated models or blank ids', () => {
    for (const id of ['', 'deepseek-v4.1-flash', 'hy4unknown', 'glm-5.4', 'step-5']) {
      expect(oarInferredThinking(id)).toEqual({});
    }
  });
});

describe('devinWireModel', () => {
  it.each([
    ['swe-2', 'high', 'swe-2-high'],
    ['swe-2', 'off', 'swe-2-high'],
    ['swe-2-flash', 'low', 'swe-2-flash-medium'],
    ['swe-2-1', null, 'swe-2-1-medium'],
    ['swe-2-1', 'high', 'swe-2-1-medium'],
    ['swe-2-high', null, 'swe-2-high'],
    ['swe-2-flash-low', undefined, 'swe-2-flash-medium'],
  ] as const)('resolves %s with effort %s to canonical ACP wire id %s', (id, effort, expected) => {
    expect(devinWireModel('devin', id, effort)).toBe(expected);
  });

  it('keeps canonical wire model regardless of effort', () => {
    expect(devinWireModel('devin', 'swe-2-high', 'off')).toBe('swe-2-high');
  });

  it('leaves other providers and unknown families alone', () => {
    expect(devinWireModel('claude', 'swe-2', 'high')).toBe('swe-2');
    expect(devinWireModel('devin', 'glm-5-high', 'low')).toBe('glm-5-high');
  });
});

describe('devinWireModelAtEffort', () => {
  it('resolves SWE families to their canonical ACP wire IDs without fabricating effort suffixes', () => {
    expect(devinWireModelAtEffort('devin', 'swe-2-1', 'xhigh')).toBe('swe-2-1-medium');
    expect(devinWireModelAtEffort('devin', 'swe-2', 'off')).toBe('swe-2-high');
  });

  it('normalizes legacy effort-suffixed SWE IDs to canonical ACP wire IDs', () => {
    expect(devinWireModelAtEffort('devin', 'swe-2-high', 'low')).toBe('swe-2-high');
    expect(devinWireModelAtEffort('devin', 'swe-2-flash-medium', 'max')).toBe('swe-2-flash-medium');
    expect(devinWireModelAtEffort('devin', 'swe-2-low', null)).toBe('swe-2-high');
    expect(devinWireModelAtEffort('devin', 'swe-2-flash', null)).toBe('swe-2-flash-medium');
  });

  it('leaves other providers and unknown families alone', () => {
    expect(devinWireModelAtEffort('claude', 'swe-2-high', 'low')).toBe('swe-2-high');
    expect(devinWireModelAtEffort('devin', 'glm-5-high', 'low')).toBe('glm-5-high');
  });
});

describe('canonicalHarnessWireModel', () => {
  it('normalizes pi, devin, and other harnesses idempotently', () => {
    expect(canonicalHarnessWireModel('pi', 'claude-opus-5-5', 'anthropic')).toBe(
      'anthropic/claude-opus-5-5',
    );
    expect(canonicalHarnessWireModel('pi', 'anthropic/claude-opus-5-5', 'anthropic')).toBe(
      'anthropic/claude-opus-5-5',
    );
    expect(canonicalHarnessWireModel('devin', 'swe-2-1', 'devin')).toBe('swe-2-1-medium');
    expect(canonicalHarnessWireModel('devin', 'swe-2-1-high')).toBe('swe-2-1-medium');
    expect(canonicalHarnessWireModel('codex', 'gpt-5.4', 'codex')).toBe('gpt-5.4');
  });
});

describe('acpThoughtLevels and distinctThinkingLevels', () => {
  it('maps ACP none to off and preserves canonical THINKING_LEVELS order', () => {
    expect(acpThoughtLevel('none')).toBe('off');
    expect(acpThoughtLevel('high')).toBe('high');
    expect(acpThoughtLevel('unknown')).toBeUndefined();
    expect(acpThoughtLevels(['high', 'none', 'low', 'invalid'])).toEqual(['off', 'low', 'high']);
  });

  it('drops levels whose wire alias collides with another supported level while keeping unique aliases', () => {
    expect(
      distinctThinkingLevels(['off', 'low', 'medium', 'high', 'max'], {
        off: 'none',
        max: 'high',
      }),
    ).toEqual(['off', 'low', 'medium', 'high']);
  });
});

describe('devinVariantEffort', () => {
  it('parses off, none, and standard effort suffixes and returns null without a suffix', () => {
    expect(devinVariantEffort('swe-2-off')).toEqual({ baseId: 'swe-2', level: 'off' });
    expect(devinVariantEffort('swe-2-none')).toEqual({ baseId: 'swe-2', level: 'off' });
    expect(devinVariantEffort('swe-2-high')).toEqual({ baseId: 'swe-2', level: 'high' });
    expect(devinVariantEffort('swe-2')).toBeNull();
  });
});

describe('devinCatalogFamilies', () => {
  it('merges SWE effort variants into one family and keeps the first entry for duplicate non-SWE models', () => {
    const result = devinCatalogFamilies([
      { id: 'claude-opus-5-5', name: 'Claude First' },
      { id: 'claude-opus-5-5', name: 'Claude Duplicate' },
      { id: 'swe-2-high', name: 'SWE-2 High' },
      { id: 'swe-2-low', name: 'SWE-2 Low' },
    ]);

    expect(result).toEqual([
      { id: 'claude-opus-5-5', name: 'Claude First' },
      {
        id: 'swe-2',
        name: 'SWE-2',
        thinkingLevels: ['low', 'high'],
        thinkingDefault: 'high',
      },
    ]);
  });
});

describe('devinInferredThinking', () => {
  it('returns empty for blank, adaptive, fusion, unsuffixed, and denied models', () => {
    expect(devinInferredThinking('')).toEqual({});
    expect(devinInferredThinking('adaptive')).toEqual({});
    expect(devinInferredThinking('fusion-pro')).toEqual({});
    expect(devinInferredThinking('gpt-6')).toEqual({});
    expect(devinInferredThinking('claude-haiku-4-5-high')).toEqual({});
    expect(devinInferredThinking('unknown-model-high')).toEqual({});
  });

  it('infers GLM-5, Claude, GPT-6, Gemini, and Kimi K3 effort ranges accurately', () => {
    expect(devinInferredThinking('glm-5-max')).toEqual({
      thinkingLevels: ['off', 'high', 'max'],
      thinkingDefault: 'max',
    });
    expect(devinInferredThinking('glm-5-high')).toEqual({
      thinkingLevels: ['off', 'high', 'max'],
      thinkingDefault: 'high',
    });
    expect(devinInferredThinking('claude-5-opus-high')).toEqual({
      thinkingLevels: FULL,
      thinkingDefault: 'high',
    });
    expect(devinInferredThinking('claude-opus-5-5-off')).toEqual({
      thinkingLevels: FULL,
    });
    expect(devinInferredThinking('gpt-6-xhigh')).toEqual({
      thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      thinkingDefault: 'xhigh',
    });
    expect(devinInferredThinking('gemini-3-pro-low')).toEqual({
      thinkingLevels: ['low', 'medium', 'high'],
      thinkingDefault: 'low',
    });
    expect(devinInferredThinking('gemini-3-pro-medium')).toEqual({
      thinkingLevels: ['low', 'medium', 'high'],
      thinkingDefault: 'medium',
    });
    expect(devinInferredThinking('gemini-3-pro-high')).toEqual({
      thinkingLevels: ['low', 'medium', 'high'],
      thinkingDefault: 'high',
    });
    expect(devinInferredThinking('gemini-3-pro-max')).toEqual({});
    expect(devinInferredThinking('kimi-k3-high')).toEqual({
      thinkingLevels: ['low', 'medium', 'high', 'max'],
      thinkingDefault: 'high',
    });
    expect(devinInferredThinking('kimi-k3-off')).toEqual({});
    expect(devinInferredThinking('kimi-k3-minimal')).toEqual({});
    expect(devinInferredThinking('kimi-k3-xhigh')).toEqual({});
  });
});
