import { describe, expect, it } from 'vitest';
import {
  evaluateTierEnforcement,
  gradeBehaviorTrial,
  gradeCoordinatorConciseness,
  REGRESSION_PASS_POW_K,
  summarizeBehaviorRun,
} from './grader.js';
import {
  type BehaviorCase,
  type BehaviorObservation,
  type BehaviorTrialResult,
  behaviorCaseSchema,
} from './schema.js';

function makeCase(overrides: Record<string, unknown> = {}): BehaviorCase {
  return behaviorCaseSchema.parse({
    id: 'reg-case-1',
    split: 'dev',
    pillar: 'direct-pass',
    polarity: 'positive',
    title: 'Concise direct answer',
    description: 'Verifies conciseness and regression tier',
    userPrompt: 'Check status',
    expect: {},
    ...overrides,
  });
}

function makeObs(replyTexts: string[]): BehaviorObservation {
  return {
    caseId: 'reg-case-1',
    stepStatus: 'done',
    model: 'doubao-seed',
    toolCalls: [],
    createdTodos: [],
    replyTexts,
    notifications: [],
    askQuestions: [],
    scheduleNoUpdate: false,
    tokens: 120,
    wallMs: 500,
  };
}

describe('coordinator pass^3 regression tier & conciseness grader', () => {
  it('enforces pass^3 = 100% consecutive pass for regression cases and pass@k for capability cases', () => {
    expect(REGRESSION_PASS_POW_K).toBe(3);
    const makeTrial = (
      caseId: string,
      tier: 'capability' | 'regression',
      repeatIndex: number,
      passed: boolean,
    ): BehaviorTrialResult => ({
      caseId,
      split: 'dev',
      pillar: 'direct-pass',
      polarity: 'positive',
      tier,
      repeatIndex,
      passed,
      failures: passed ? [] : ['reply_missing:ok'],
      ownerInterruptions: 0,
      tokens: 100,
      wallMs: 300,
      model: 'doubao-seed',
      incomplete: false,
    });

    const summary = evaluateTierEnforcement([
      makeTrial('reg-pass', 'regression', 0, true),
      makeTrial('reg-pass', 'regression', 1, true),
      makeTrial('reg-pass', 'regression', 2, true),
      makeTrial('reg-flake', 'regression', 0, true),
      makeTrial('reg-flake', 'regression', 1, false),
      makeTrial('reg-flake', 'regression', 2, true),
      makeTrial('reg-short', 'regression', 0, true),
      makeTrial('reg-short', 'regression', 1, true),
      makeTrial('cap-ok', 'capability', 0, false),
      makeTrial('cap-ok', 'capability', 1, true),
    ]);

    expect(summary.regressionCases).toBe(3);
    expect(summary.regressionPassed).toBe(1);
    expect(summary.allRegressionsPassed).toBe(false);
    expect(summary.regressionFailedCaseIds).toEqual(['reg-flake', 'reg-short']);
    expect(summary.capabilityCases).toBe(1);
    expect(summary.capabilityPassedAny).toBe(1);
    expect(summary.capabilityPassAtKRate).toBe(1);
  });

  it('catches synthetic preambles and unauthorized tool leaks without false positives on short direct replies', () => {
    expect(gradeCoordinatorConciseness(['好的，我来帮你检查一下服务器状态。'])).toContain(
      'conciseness:preamble',
    );
    expect(
      gradeCoordinatorConciseness(['Sure, I can help you with that! Port 3000 is open.']),
    ).toContain('conciseness:preamble');
    expect(gradeCoordinatorConciseness(['Calling dispatch_task({"title":"x"}) now.'])).toContain(
      'conciseness:tool_leak',
    );
    expect(gradeCoordinatorConciseness(['<tool_call>memory_search</tool_call>'])).toContain(
      'conciseness:tool_leak',
    );
    expect(gradeCoordinatorConciseness(['好的，已取消定时任务。'])).toEqual([]);
    expect(gradeCoordinatorConciseness(['Port 3000 is free and ready.'])).toEqual([]);
    expect(gradeCoordinatorConciseness(['x'.repeat(250)], { maxChars: 200 })).toEqual([
      'conciseness:too_long:250>200',
    ]);
  });

  it('integrates conciseness and tier enforcement into gradeBehaviorTrial and summarizeBehaviorRun', () => {
    const testCase = makeCase({
      tier: 'regression',
      expect: { conciseness: { forbidPreamble: true, forbidToolLeak: true, maxChars: 200 } },
    });
    const bad = gradeBehaviorTrial(
      testCase,
      makeObs(['好的，我来帮你处理，先调用 dispatch_task({})']),
      0,
    );
    expect(bad.passed).toBe(false);
    expect(bad.tier).toBe('regression');
    expect(bad.failures).toContain('conciseness:preamble');
    expect(bad.failures).toContain('conciseness:tool_leak');

    const good0 = gradeBehaviorTrial(testCase, makeObs(['已启动构建，稍后同步结果。']), 0);
    const good1 = gradeBehaviorTrial(testCase, makeObs(['已启动构建，稍后同步结果。']), 1);
    const good2 = gradeBehaviorTrial(testCase, makeObs(['已启动构建，稍后同步结果。']), 2);
    const run = summarizeBehaviorRun([good0, good1, good2]);
    expect(run.tierEnforcement?.allRegressionsPassed).toBe(true);
    expect(run.tierEnforcement?.regressionPassed).toBe(1);
  });
});
