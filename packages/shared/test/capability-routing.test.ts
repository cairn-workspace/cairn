import { describe, expect, test } from 'vitest';
import { classifyDifficulty } from '../src/contracts/capability-routing.js';
import { stepAttributes } from '../src/node/genai-conventions.js';

describe('classifyDifficulty', () => {
  test('a stored request difficulty wins over markers and length', () => {
    for (const difficulty of ['easy', 'standard', 'hard'] as const) {
      expect(
        classifyDifficulty({
          title: 't',
          spec: 'x'.repeat(5000),
          request: { difficulty },
        }),
      ).toBe(difficulty);
    }
    expect(
      classifyDifficulty({ title: 't', spec: 'difficulty:hard', request: { difficulty: 'easy' } }),
    ).toBe('easy');
  });

  test('an explicit marker wins', () => {
    expect(classifyDifficulty({ title: 't', spec: 'difficulty:hard fix the typo' })).toBe('hard');
    expect(classifyDifficulty({ title: 't', spec: `difficulty:easy ${'x'.repeat(5000)}` })).toBe(
      'easy',
    );
  });

  test('long specs are hard, short are easy, the rest standard', () => {
    expect(classifyDifficulty({ title: 't', spec: 'x'.repeat(4000) })).toBe('hard');
    expect(classifyDifficulty({ title: 'Fix typo', spec: 'one line' })).toBe('easy');
    expect(classifyDifficulty({ title: 't', spec: 'x'.repeat(800) })).toBe('standard');
  });
});

describe('the decision reaches the step span', () => {
  test('stepAttributes carries harness, model, difficulty, reason and rejected candidates', () => {
    const attributes = stepAttributes({
      stepId: 's1',
      kind: 'session',
      checkpointCommit: null,
      route: {
        harness: 'pi',
        provider: 'openai-codex',
        modelId: 'gpt-6.1-sol',
        difficulty: 'hard',
        reason: 'hard: gpt-6.1-sol ranked first',
        rejected: [{ modelId: 'claude-opus-5-5', machineId: 'm1', why: 'quota' }],
      },
    });
    expect(attributes).toMatchObject({
      'cairn.route.harness': 'pi',
      'cairn.route.model': 'gpt-6.1-sol',
      'cairn.route.difficulty': 'hard',
      'cairn.route.reason': 'hard: gpt-6.1-sol ranked first',
      'cairn.route.rejected': '[{"modelId":"claude-opus-5-5","machineId":"m1","why":"quota"}]',
    });
  });
});
