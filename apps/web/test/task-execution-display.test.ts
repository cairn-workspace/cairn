import { describe, expect, test } from 'vitest';
import { todoGlanceOf } from '../src/coordinator/chief-task-refs.js';
import { harnessDisplayLabel, taskExecutionDisplay } from '../src/coordinator/task-execution-display.js';

describe('taskExecutionDisplay', () => {
  test('formats distinct model and harness cleanly', () => {
    expect(
      taskExecutionDisplay({
        runtime: 'antigravity',
        modelId: 'gemini-4-neon',
        provider: 'antigravity',
        machineId: 'm-1',
      }),
    ).toEqual({
      modelId: 'gemini-4-neon',
      provider: 'antigravity',
      runtime: 'antigravity',
      machineId: 'm-1',
      modelLabel: 'Gemini 4 Neon',
      harnessLabel: 'Antigravity',
      summary: 'Gemini 4 Neon · Antigravity',
      harnessDistinctFromModel: true,
    });

    expect(
      taskExecutionDisplay({
        runtime: 'devin',
        modelId: 'swe-2.1',
        provider: 'devin',
      }),
    ).toMatchObject({
      modelLabel: 'SWE-2.1',
      harnessLabel: 'Devin',
      summary: 'SWE-2.1 · Devin',
      harnessDistinctFromModel: true,
    });
  });

  test('normalizes Pi harness label and avoids duplicating identical model/harness names', () => {
    expect(harnessDisplayLabel('pi')).toBe('Pi');
    expect(harnessDisplayLabel('claude')).toBe('Claude Code');
    expect(
      taskExecutionDisplay({
        runtime: 'devin',
        modelId: 'Devin',
        provider: 'devin',
      }),
    ).toMatchObject({
      modelLabel: 'Devin',
      harnessLabel: 'Devin',
      summary: 'Devin',
      harnessDistinctFromModel: false,
    });
  });

  test('returns null when execution has no displayable fields', () => {
    expect(taskExecutionDisplay(null)).toBeNull();
    expect(taskExecutionDisplay({})).toBeNull();
  });
});

describe('todoGlanceOf execution and contextual fields', () => {
  test('carries execution, phaseAt, the failure cause copy, and routeOverride fallback', () => {
    const direct = todoGlanceOf({
      phase: 'failed',
      phaseAt: 1234,
      title: 'task a',
      failureCode: 'auth',
      execution: {
        runtime: 'pi',
        modelId: 'deepseek-reasoner',
        provider: 'deepseek',
        machineId: 'm-1',
      },
    });
    expect(direct.phaseAt).toBe(1234);
    expect(direct.failureCause).toBe('认证或登录已失效，请检查凭据后重试');
    expect(direct.execution).toEqual({
      runtime: 'pi',
      modelId: 'deepseek-reasoner',
      provider: 'deepseek',
      machineId: 'm-1',
    });

    const fromOverride = todoGlanceOf({
      phase: 'queued',
      title: 'task b',
      routeOverride: {
        model: { provider: 'devin', modelId: 'swe-2.1', thinkingLevel: null },
        machineId: 'm-2',
      },
    });
    expect(fromOverride.execution).toEqual({
      modelId: 'swe-2.1',
      provider: 'devin',
      machineId: 'm-2',
    });
  });
});
