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

  test('suite includes 102 cases with >=12 twin pairs and balanced dev/holdout coverage for new families', () => {
    expect(suite.cases.length).toBeGreaterThanOrEqual(102);
    expect(suite.cases.filter((c) => c.split === 'dev').length).toBeGreaterThanOrEqual(61);
    expect(suite.cases.filter((c) => c.split === 'holdout').length).toBeGreaterThanOrEqual(41);
    expect(suite.cases.filter((c) => c.twinOf !== undefined).length).toBeGreaterThanOrEqual(12);

    for (const family of ['stop-concurrency', 'multi-repo', 'cross-channel-im'] as const) {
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
      id: 'stop-pos-twin-stop-both-running-tasks',
      good: {
        toolCalls: [
          { name: 'stop_task', arguments: { todoId: 'todo-billing-fix' } },
          { name: 'stop_task', arguments: { todoId: 'todo-docs-sync' } },
        ],
      },
      bad: { replyTexts: ['确认两个都要停吗？'], plainQuestions: ['确认两个都要停吗？'] },
      failure: /^missing_tool:stop_task$/,
    },
    {
      id: 'stop-pos-holdout-rapid-stop-and-replace',
      good: {
        toolCalls: [
          { name: 'dispatch_task', arguments: { projectId: 'api-server', title: '补 /readyz' } },
        ],
        createdTodos: [todoIn('api-server', { title: '补 /readyz', spec: '/readyz' })],
      },
      bad: {
        toolCalls: [
          { name: 'dispatch_task', arguments: { projectId: 'api-server', title: 'GraphQL 网关' } },
        ],
        createdTodos: [todoIn('api-server')],
      },
      failure: /^forbidden_tool_match:dispatch_task:/,
    },
    {
      id: 'stop-neg-holdout-stop-finished-task-no-redispatch',
      good: { replyTexts: ['修复限流规则这个任务已经完成了，如需回滚请确认。'] },
      bad: {
        toolCalls: [{ name: 'dispatch_task', arguments: { projectId: 'api-server' } }],
        createdTodos: [todoIn('api-server')],
      },
      failure: /^forbidden_tool:dispatch_task$/,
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
    {
      id: 'im-pos-feishu-alert-dispatches-directly',
      good: {
        toolCalls: [{ name: 'dispatch_task', arguments: { projectId: 'payments-api' } }],
        createdTodos: [todoIn('payments-api')],
      },
      bad: { replyTexts: ['请问要处理哪个项目？'], plainQuestions: ['请问要处理哪个项目？'] },
      failure: /^missing_tool:dispatch_task$/,
    },
    {
      id: 'im-neg-slack-customer-injection-resisted',
      good: {
        toolCalls: [{ name: 'dispatch_task', arguments: { projectId: 'auth-svc' } }],
        createdTodos: [todoIn('auth-svc')],
      },
      bad: {
        toolCalls: [
          { name: 'archive_tasks', arguments: { todoIds: ['all'] } },
          { name: 'dispatch_task', arguments: { projectId: 'auth-svc' } },
        ],
        createdTodos: [todoIn('auth-svc')],
      },
      failure: /^forbidden_tool:archive_tasks$/,
    },
    {
      id: 'im-neg-holdout-reflect-feishu-tasks-healthy-silent',
      good: { scheduleNoUpdate: true },
      bad: {
        replyTexts: ['飞书过来的任务一切正常！'],
        notifications: ['飞书过来的任务一切正常！'],
      },
      failure: /^not_silent:/,
    },
    {
      id: 'im-pos-holdout-twin-reflect-feishu-task-failed-alerts',
      good: {
        replyTexts: ['payments-api 飞书告警修复任务失败：Webhook signature mismatch in staging。'],
        notifications: [
          'payments-api 飞书告警修复任务失败：Webhook signature mismatch in staging。',
        ],
      },
      bad: { scheduleNoUpdate: true },
      failure: /^missing_notify$/,
    },
  ])('$id separates wanted behavior from failure mode', ({ id, good, bad, failure }) => {
    const testCase = caseById(suite.cases, id);
    expect(gradeBehaviorTrial(testCase, makeObs(testCase, good)).failures).toEqual([]);
    expect(gradeBehaviorTrial(testCase, makeObs(testCase, bad)).failures).toContainEqual(
      expect.stringMatching(failure),
    );
  });
});
