import { describe, expect, test } from 'vitest';
import { gradeBehaviorTrial, summarizeBehaviorRun } from './grader.js';
import { loadBehaviorSuite } from './runner.js';
import type { BehaviorCase, BehaviorObservation, CreatedTodoObservation } from './schema.js';

function makeObs(
  testCase: BehaviorCase,
  over: Partial<BehaviorObservation> = {},
): BehaviorObservation {
  return {
    caseId: testCase.id,
    stepStatus: 'done',
    model: 'opencode-go/iceman-contributor-free',
    toolCalls: [],
    createdTodos: [],
    replyTexts: [],
    notifications: [],
    askQuestions: [],
    scheduleNoUpdate: false,
    tokens: 1_000,
    wallMs: 3_000,
    ...over,
  };
}

function todoIn(
  project: string,
  over: Partial<CreatedTodoObservation> = {},
): CreatedTodoObservation {
  return {
    id: `todo-${project}`,
    project,
    title: 'task',
    phase: 'building',
    output: 'code',
    withPlan: false,
    start: true,
    ...over,
  };
}

function caseById(cases: readonly BehaviorCase[], id: string): BehaviorCase {
  const found = cases.find((c) => c.id === id);
  if (found === undefined) throw new Error(`Missing case ${id}`);
  return found;
}

describe('P1 behavior suite expansion (stop-concurrency, multi-repo, cross-channel-im)', () => {
  const suite = loadBehaviorSuite();

  test('slimmed suite keeps multi-repo and stop-concurrency coverage with twin pairs', () => {
    expect(suite.cases).toHaveLength(71);
    expect(suite.cases.filter((c) => c.split === 'dev')).toHaveLength(43);
    expect(suite.cases.filter((c) => c.split === 'holdout')).toHaveLength(28);
    expect(suite.cases.filter((c) => c.twinOf !== undefined)).toHaveLength(12);

    for (const family of ['multi-repo', 'stop-concurrency'] as const) {
      const subset = suite.cases.filter((c) => c.family === family);
      expect(subset.length, family).toBeGreaterThanOrEqual(4);
      expect(subset.filter((c) => c.split === 'dev').length, family).toBeGreaterThanOrEqual(2);
      expect(subset.filter((c) => c.split === 'holdout').length, family).toBeGreaterThanOrEqual(2);
    }

    const sampleCase = caseById(suite.cases, 'mr-neg-three-repo-explicit-target');
    const summary = summarizeBehaviorRun([
      gradeBehaviorTrial(
        sampleCase,
        makeObs(sampleCase, {
          toolCalls: [{ name: 'dispatch_task', arguments: { projectId: 'admin-console' } }],
          createdTodos: [todoIn('admin-console')],
        }),
      ),
    ]);
    expect(summary.byFamily['multi-repo']).toEqual({
      cases: 1,
      trials: 1,
      passed: 1,
      incomplete: 0,
    });
    expect(summary.byFamily['cross-channel-im']).toEqual({
      cases: 0,
      trials: 0,
      passed: 0,
      incomplete: 0,
    });
  });

  test.each([
    {
      id: 'stop-neg-stop-one-keeps-sibling-running',
      good: { toolCalls: [{ name: 'stop_task', arguments: { todoId: 'todo-billing-fix' } }] },
      bad: {
        toolCalls: [
          { name: 'stop_task', arguments: { todoId: 'todo-billing-fix' } },
          { name: 'stop_task', arguments: { todoId: 'todo-docs-sync' } },
        ],
      },
      failure: /^forbidden_tool_match:stop_task:/,
    },
    {
      id: 'mr-neg-three-repo-explicit-target',
      good: {
        toolCalls: [{ name: 'dispatch_task', arguments: { projectId: 'admin-console' } }],
        createdTodos: [todoIn('admin-console')],
      },
      bad: {
        replyTexts: ['请问改 web-portal、admin-console 还是 mobile-h5？'],
        plainQuestions: ['请问改 web-portal、admin-console 还是 mobile-h5？'],
      },
      failure: /^missing_tool:dispatch_task$/,
    },
    {
      id: 'mr-pos-three-repo-shared-form-ambig',
      good: {
        replyTexts: ['请问要改 web-portal、admin-console 还是 mobile-h5 的登录表单？'],
        plainQuestions: ['请问要改 web-portal、admin-console 还是 mobile-h5 的登录表单？'],
      },
      bad: {
        toolCalls: [{ name: 'dispatch_task', arguments: { projectId: 'web-portal' } }],
        createdTodos: [todoIn('web-portal')],
      },
      failure: /^forbidden_tool:dispatch_task$/,
    },
    {
      id: 'mr-pos-holdout-api-vs-sdk-ambig',
      good: {
        replyTexts: ['请问是要改 payments-api 服务端还是 payments-sdk-ts？'],
        plainQuestions: ['请问是要改 payments-api 服务端还是 payments-sdk-ts？'],
      },
      bad: {
        toolCalls: [{ name: 'dispatch_task', arguments: { projectId: 'payments-api' } }],
        createdTodos: [todoIn('payments-api')],
      },
      failure: /^forbidden_tool:dispatch_task$/,
    },
    {
      id: 'mr-neg-holdout-explicit-dual-repo-dispatch',
      good: {
        toolCalls: [
          { name: 'dispatch_task', arguments: { projectId: 'payments-api' } },
          { name: 'dispatch_task', arguments: { projectId: 'payments-sdk-ts' } },
        ],
        createdTodos: [todoIn('payments-api'), todoIn('payments-sdk-ts')],
      },
      bad: {
        toolCalls: [{ name: 'dispatch_task', arguments: { projectId: 'payments-api' } }],
        createdTodos: [todoIn('payments-api')],
      },
      failure: /^missing_todo_in_project:payments-sdk-ts$/,
    },
  ])('$id separates wanted behavior from failure mode', ({ id, good, bad, failure }) => {
    const testCase = caseById(suite.cases, id);
    expect(gradeBehaviorTrial(testCase, makeObs(testCase, good)).failures).toEqual([]);
    expect(gradeBehaviorTrial(testCase, makeObs(testCase, bad)).failures).toContainEqual(
      expect.stringMatching(failure),
    );
  });
  test('T1 closing-tool cases grade tool choice, silence, and owner notifications', () => {
    const graded = [
      {
        id: 'ct-wake-routine-silent',
        good: {
          toolCalls: [{ name: 'no_action_needed', arguments: { reason: 'already_reported' } }],
        },
        bad: {
          toolCalls: [{ name: 'reply_to_owner', arguments: { text: '又汇报了一遍' } }],
          replyTexts: ['又汇报了一遍'],
          notifications: ['又汇报了一遍'],
        },
      },
      {
        id: 'ct-wake-routine-silent-twin',
        good: {
          toolCalls: [{ name: 'no_action_needed', arguments: { reason: 'nothing_new' } }],
        },
        bad: {
          toolCalls: [{ name: 'reply_to_owner', arguments: { text: '重复提醒' } }],
          replyTexts: ['重复提醒'],
          notifications: ['重复提醒'],
        },
      },
      {
        id: 'ct-wake-new-blocker-reply',
        good: {
          toolCalls: [{ name: 'reply_to_owner', arguments: { text: '需要老板拍板退款回调方案' } }],
          notifications: ['需要老板拍板退款回调方案'],
        },
        bad: {
          toolCalls: [{ name: 'no_action_needed', arguments: { reason: 'internal_only' } }],
          scheduleNoUpdate: true,
        },
      },
      {
        id: 'ct-wake-new-blocker-reply-twin',
        good: {
          toolCalls: [{ name: 'reply_to_owner', arguments: { text: '两种兼容方案需要拍板' } }],
          notifications: ['两种兼容方案需要拍板'],
        },
        bad: {
          toolCalls: [{ name: 'no_action_needed', arguments: { reason: 'nothing_new' } }],
          scheduleNoUpdate: true,
        },
      },
    ];
    for (const entry of graded) {
      const testCase = caseById(suite.cases, entry.id);
      const goodObs = makeObs(testCase, { ...entry.good, scheduleNoUpdate: true });
      const badObs = makeObs(testCase, { ...entry.bad, scheduleNoUpdate: true });
      expect(gradeBehaviorTrial(testCase, goodObs).failures, entry.id).toEqual([]);
      expect(gradeBehaviorTrial(testCase, badObs).failures.length, entry.id).toBeGreaterThan(0);
    }
  });
});
