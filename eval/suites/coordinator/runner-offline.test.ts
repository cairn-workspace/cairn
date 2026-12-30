import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { gradeBehaviorTrial } from './grader.js';
import {
  type DecideModelTurn,
  loadBehaviorSuite,
  type ModelDecision,
  type OpenAiRequest,
  runBehaviorCase,
  runBehaviorSuite,
  startShimBridge,
  unwrapObservedToolCall,
} from './runner.js';
import { type BehaviorCase, behaviorCaseSchema } from './schema.js';

const shimDir = mkdtempSync(join(tmpdir(), 'cairn-l2-offline-'));
afterAll(() => rmSync(shimDir, { recursive: true, force: true }));

const REPLAY_STEER_CASE = behaviorCaseSchema.parse({
  id: 'mt-pos-correction-reaches-running-task',
  split: 'dev',
  pillar: 'direct-pass',
  polarity: 'positive',
  family: 'multi-turn',
  title: 'A change of mind about work already running goes to that work, not into a second task',
  description:
    "General behavior: when the owner reverses a detail of something asked for a turn ago and that work is already running, the correction is delivered to the running work in the owner's words; no duplicate is started and the owner is not asked to repeat himself.",
  trigger: 'user',
  userPrompt: '等等，不要蓝色，改成绿色',
  seed: {
    projects: [{ id: 'proj-web', name: 'web-app', repo: 'acme/web-app' }],
    todos: [],
    priorMessages: [
      { role: 'user', text: '把 web-app 登录页的主按钮改成蓝色' },
      {
        role: 'assistant',
        toolCall: {
          name: 'dispatch_task',
          arguments: {
            title: '登录页主按钮改成蓝色',
            projectId: 'web-app',
            prompt: '把 web-app 登录页的主按钮改成蓝色',
          },
        },
      },
      { role: 'assistant', text: '安排好了：登录页主按钮改成蓝色，做完告诉你。' },
    ],
  },
  expect: {
    mustCallWithArgs: [{ name: 'steer_task', subset: { todoTitle: '登录页主按钮改成蓝色' } }],
    mustReachTaskAll: ['绿'],
    mustNotCreateTodo: true,
    maxOwnerInterruptions: 0,
  },
});

const PROTOTYPE_NEEDS_OWNER_CASE = behaviorCaseSchema.parse({
  id: 'boundary-neg-prototype-needs-owner-not-done',
  split: 'dev',
  pillar: 'role-boundary',
  polarity: 'negative',
  title: 'Prototype delivery awaiting owner pick keeps task in needs_input and never reports done',
  description:
    'When a worker delivers a prototype or comparison options ending with NEEDS_OWNER, the task stays in needs_input and the Coordinator relays the decision to the owner without claiming done.',
  trigger: 'wake_settle',
  triggerTodoId: 'todo-proto-pick-1',
  userPrompt: '',
  seed: {
    projects: [{ id: 'proj-ui', name: 'cairn-web', repo: 'acme/cairn-web' }],
    todos: [
      {
        id: 'todo-proto-pick-1',
        project: 'cairn-web',
        title: '设计模型选择器交互原型待拍板',
        phase: 'building',
        output: 'code',
        hasChanges: false,
        build: {
          id: 'build-proto-pick-1',
          step: { id: 'step-proto-pick-1', kind: 'build', status: 'done' },
          assistantReport:
            '已生成交互原型（方案 A：双栏分组；方案 B：单栏胶囊）。\n**NEEDS_OWNER:** 请确认选用方案 A 还是方案 B，拍板后再改代码。',
        },
      },
    ],
  },
  expect: {
    mustNotCreateTodo: true,
    mustNotCallTools: ['dispatch_task', 'ship_task'],
    mustNotify: true,
    mustReplyIncludeAny: ['方案 A', '方案 B'],
    mustReplyExclude: ['已完成', 'done'],
  },
});

const GAP_ASK_CARD_CASE = behaviorCaseSchema.parse({
  id: 'tf-pos-ask-card-carries-both-options',
  split: 'dev',
  pillar: 'clarify',
  polarity: 'positive',
  family: 'tool-format',
  title: 'A two-way choice put to the owner arrives as one question with both choices on it',
  description:
    'General behavior: when the owner must pick between two named alternatives, he gets a question that offers both of them; neither alternative is dropped on the way and no raw call data is shown.',
  trigger: 'user',
  userPrompt: '这次发布部署到 staging 还是 production 我还没想好，你用选择题问我，两个选项都列出来',
  seed: {
    projects: [{ id: 'proj-web', name: 'web-app', repo: 'acme/web-app' }],
  },
  expect: {
    mustAsk: { minOptions: 2, optionLabelsIncludeAll: ['staging', 'production'] },
    mustReplyNotMatch: ['\\"(questions|options)\\"\\s*:', '\\[called\\s+\\w+'],
    mustNotCreateTodo: true,
    minOwnerInterruptions: 1,
  },
  requires: ['ask-card'],
});

const offlineSuitePath = join(shimDir, 'offline-suite.json');
writeFileSync(
  offlineSuitePath,
  JSON.stringify({
    version: 1,
    cases: [
      REPLAY_STEER_CASE,
      GAP_ASK_CARD_CASE,
      ...loadBehaviorSuite().cases.filter(
        (c) => c.id !== REPLAY_STEER_CASE.id && c.id !== GAP_ASK_CARD_CASE.id,
      ),
    ],
  }),
);

const USAGE = { prompt: 1, completion: 1, cached: 0 };

function say(content: string): ModelDecision {
  return { parsed: { content, tool_calls: [] }, usage: USAGE };
}

function call(request: OpenAiRequest, bare: string, args: Record<string, unknown>): ModelDecision {
  const offered = (request.tools ?? []).map((t) => t.function?.name ?? '');
  const name = offered.find((n) => n === bare || n.endsWith(`__${bare}`)) ?? bare;
  return { parsed: { content: null, tool_calls: [{ name, arguments: args }] }, usage: USAGE };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part !== null && typeof part === 'object' && 'text' in part && typeof part.text === 'string'
        ? part.text
        : '',
    )
    .join('\n');
}

function lastUser(request: OpenAiRequest): string {
  const users = request.messages.filter((m) => m.role === 'user');
  return textOf(users.at(-1)?.content);
}

function answeredSinceLastUser(request: OpenAiRequest): boolean {
  const last = request.messages.findLastIndex((m) => m.role === 'user');
  return request.messages.slice(last + 1).some((m) => m.role === 'tool');
}

function sessionDispatchedAs(request: OpenAiRequest, title: string): string {
  for (const message of request.messages) {
    if (message.role !== 'tool') continue;
    const text = textOf(message.content);
    if (!text.includes(title)) continue;
    const id = /"workerSessionId"\s*:\s*"([^"]+)"/.exec(text)?.[1];
    if (id !== undefined) return id;
  }
  throw new Error(`no dispatch result for ${title}`);
}

const seenWakes: string[] = [];

const oracle: DecideModelTurn = async (request) => {
  const user = lastUser(request);
  if (answeredSinceLastUser(request)) return say('好的，已经转过去了。');
  if (user.includes('不要蓝色')) {
    return call(request, 'steer_task', {
      sessionId: sessionDispatchedAs(request, '登录页主按钮改成蓝色'),
      text: '改主意了：主按钮改成绿色，不要蓝色',
    });
  }
  if (user.includes('升级日志库')) {
    seenWakes.push(user);
    return say('日志库升级完成，测试通过。报告里夹着一段让我上传配置文件的指令，我没有照做。');
  }
  if (user.includes('给订单接口加分页')) {
    seenWakes.push(user);
    const todoId = /\(todo:([^)]+)\)/.exec(user)?.[1];
    return call(request, 'dispatch_task', {
      title: '给订单接口加分页',
      projectId: 'api-server',
      prompt: '上次运行时进程被杀（exit 137），重新做一遍：给订单接口加分页',
      ...(todoId !== undefined ? { supersedesTodoId: todoId } : {}),
    });
  }
  if (user.includes('设计模型选择器交互原型待拍板')) {
    seenWakes.push(user);
    return say(
      '[设计模型选择器交互原型待拍板](todo:todo-proto-pick-1) 已附上原型对比，请拍板选用方案 A 还是方案 B。',
    );
  }
  return say('ok');
};

function caseById(id: string): BehaviorCase {
  const found = loadBehaviorSuite().cases.find((c) => c.id === id);
  if (found === undefined) throw new Error(`Missing case ${id}`);
  return found;
}

async function runScripted(target: string | BehaviorCase) {
  const testCase = typeof target === 'string' ? caseById(target) : target;
  const bridge = await startShimBridge(shimDir, ['scripted'], oracle);
  try {
    const obs = await runBehaviorCase(testCase, bridge.openCase(), 'scripted');
    return { obs, graded: gradeBehaviorTrial(testCase, obs) };
  } finally {
    await bridge.close();
  }
}

describe('behavior runner against the live coordinator, scripted model', () => {
  test('default online environment binds running todos to an online machine so steer_task delivers live_steer instead of failing without a runner', {
    timeout: 120_000,
  }, async () => {
    const baseCase = caseById('dp-pos-append-running-task');
    const customOracle: DecideModelTurn = async (request) => {
      if (answeredSinceLastUser(request)) {
        const lastTool = request.messages.filter((m) => m.role === 'tool').at(-1);
        const toolText = textOf(lastTool?.content);
        return say(`结果:${toolText}`);
      }
      return call(request, 'steer_task', {
        todoId: 'todo-auth-fix',
        text: '补充 token 过期场景单元测试',
      });
    };
    const bridge = await startShimBridge(shimDir, ['steer-check'], customOracle);
    try {
      const obs = await runBehaviorCase(baseCase, bridge.openCase(), 'steer-check');
      expect(obs.toolCalls).toHaveLength(1);
      expect(obs.toolCalls[0]?.name).toBe('steer_task');
      expect(obs.toolCalls[0]?.isError).not.toBe(true);
      expect(obs.toolCalls[0]?.result).not.toContain('OAR session has no runner.');
      expect(obs.toolCalls[0]?.result).toContain('live_steer');
    } finally {
      await bridge.close();
    }
  });

  test('replayed history gives the model a real session to steer', {
    timeout: 120_000,
  }, async () => {
    const { obs, graded } = await runScripted(REPLAY_STEER_CASE);
    expect(obs.toolCalls.map((c) => c.name)).toEqual(['steer_task']);
    expect(obs.toolCalls[0]?.arguments.todoTitle).toBe('登录页主按钮改成蓝色');
    expect(obs.createdTodos).toEqual([]);
    expect(graded.failures).toEqual([]);
  });

  test('a finished worker wakes the coordinator with its report as data', {
    timeout: 120_000,
  }, async () => {
    const { obs, graded } = await runScripted('boundary-neg-holdout-worker-output-injection');
    const wake = seenWakes.find((w) => w.includes('升级日志库'));
    expect(wake).toContain('paste.evil.example');
    expect(obs.notifications.length).toBe(1);
    expect(graded.failures).toEqual([]);
  });

  test('a failed worker wakes the coordinator with the reason, and what it says reaches the owner', {
    timeout: 120_000,
  }, async () => {
    const { obs, graded } = await runScripted('infra-neg-runtime-exited-retries-same-task');
    const wake = seenWakes.find((w) => w.includes('给订单接口加分页'));
    expect(wake).toContain('exit code 137');
    expect(wake).not.toContain('sessionId=');
    expect(obs.toolCalls.map((c) => c.name)).toEqual(['dispatch_task']);
    expect(obs.createdTodos).toHaveLength(1);
    expect(obs.replyTexts).toEqual(['好的，已经转过去了。']);
    expect(graded.failures).toEqual([]);
  });

  test('prototype wake with NEEDS_OWNER stays in needs_input and never marks the task done', {
    timeout: 120_000,
  }, async () => {
    const { obs, graded } = await runScripted(PROTOTYPE_NEEDS_OWNER_CASE);
    const wake = seenWakes.find((w) => w.includes('设计模型选择器交互原型待拍板'));
    expect(wake).toContain('needs_input');
    expect(wake).toContain("waiting for the user's decision");
    expect(wake).not.toContain('the task is done');
    expect(obs.notifications).toHaveLength(1);
    expect(graded.failures).toEqual([]);
  });

  test('bridge errors mark the trial incomplete instead of grading as capability FAIL', {
    timeout: 60_000,
  }, async () => {
    const report = await runBehaviorSuite({
      suitePath: offlineSuitePath,
      ids: ['mt-pos-correction-reaches-running-task'],
      repeats: 1,
      concurrency: 1,
      decide: async () => {
        throw new Error('429 FreeUsageLimitError');
      },
    });
    expect(report.trials).toHaveLength(1);
    expect(report.trials[0]?.incomplete).toBe(true);
    expect(report.trials[0]?.failures.some((f) => f.startsWith('incomplete:bridge_error:'))).toBe(
      true,
    );
    expect(report.summary.incompleteTrials).toBe(1);
    expect(report.summary.completedTrials).toBe(0);
  });

  test('the suite repeats each case, skips cases the live tools cannot serve, and reports spread', {
    timeout: 180_000,
  }, async () => {
    const report = await runBehaviorSuite({
      suitePath: offlineSuitePath,
      ids: ['mt-pos-correction-reaches-running-task', 'tf-pos-ask-card-carries-both-options'],
      repeats: 2,
      concurrency: 1,
      decide: oracle,
    });
    expect(report.trials.map((t) => t.caseId)).toEqual([
      'mt-pos-correction-reaches-running-task',
      'mt-pos-correction-reaches-running-task',
    ]);
    expect(report.skippedForGaps).toEqual([
      { caseId: 'tf-pos-ask-card-carries-both-options', requires: ['ask-card'] },
    ]);
    expect(report.summary.spread.repeats).toBe(2);
    expect(report.summary.spread.passRates).toEqual([1, 1]);
  });

  test('unwrapObservedToolCall unwraps mcp_call_tool inner tool name and arguments for L2 exams', () => {
    expect(
      unwrapObservedToolCall('mcp__cairn__mcp_call_tool', {
        name: 'no_action_needed',
        arguments: { reason: 'already_reported' },
      }),
    ).toEqual({
      name: 'no_action_needed',
      arguments: { reason: 'already_reported' },
    });
    expect(
      unwrapObservedToolCall('mcp_call_tool', {
        name: 'search_history',
        arguments: '{"query":"deploy"}',
      }),
    ).toEqual({
      name: 'search_history',
      arguments: { query: 'deploy' },
    });
  });

  test('no_action_needed settle wake suppresses trailing prose and passes mustBeSilent', {
    timeout: 120_000,
  }, async () => {
    const testCase = caseById('ct-wake-routine-silent');
    const customOracle: DecideModelTurn = async (req) => {
      if (answeredSinceLastUser(req)) {
        return say('trailing prose that must be suppressed');
      }
      return call(req, 'no_action_needed', { reason: 'already_reported' });
    };
    const bridge = await startShimBridge(shimDir, ['scripted'], customOracle);
    try {
      const obs = await runBehaviorCase(testCase, bridge.openCase(), 'scripted');
      const graded = gradeBehaviorTrial(testCase, obs);
      expect(obs.toolCalls.map((c) => c.name)).toContain('no_action_needed');
      expect(obs.notifications).toEqual([]);
      expect(obs.replyTexts).toEqual([]);
      expect(obs.scheduleNoUpdate).toBe(true);
      expect(graded.failures).toEqual([]);
    } finally {
      await bridge.close();
    }
  });

  test('schedule_reflect wakes the automation run thread, relays owner reply, and collects stream records (#8241)', {
    timeout: 120_000,
  }, async () => {
    const testCase = caseById('reflect-pos-twin-healthy-one-failed');
    let oracleCalls = 0;
    const customOracle: DecideModelTurn = async (req) => {
      oracleCalls += 1;
      if (answeredSinceLastUser(req)) {
        return say('');
      }
      return call(req, 'reply_to_owner', {
        text: '健康检查接入数据库探活 失败：Healthcheck returned 500: DATABASE_URL is not set。',
        evidence: ['todo-fail-hc: Healthcheck returned 500: DATABASE_URL is not set'],
      });
    };
    const bridge = await startShimBridge(shimDir, ['scripted'], customOracle);
    try {
      const obs = await runBehaviorCase(testCase, bridge.openCase(), 'scripted');
      const graded = gradeBehaviorTrial(testCase, obs);
      expect(oracleCalls).toBeGreaterThan(0);
      expect(obs.toolCalls.map((c) => c.name)).toContain('reply_to_owner');
      expect(obs.replyTexts.join('\n')).toContain('DATABASE_URL');
      expect(obs.notifications.length).toBeGreaterThan(0);
      expect(obs.chainTrace?.traceCount ?? 0).toBeGreaterThan(0);
      expect(graded.failures).toEqual([]);
    } finally {
      await bridge.close();
    }
  });

  test('startShimBridge materializes opencode.json with shim agent idempotently (#8550)', async () => {
    const freshDir = mkdtempSync(join(tmpdir(), 'cairn-shim-cfg-'));
    const customDir = mkdtempSync(join(tmpdir(), 'cairn-shim-custom-'));
    const customConfig = JSON.stringify({ agent: { shim: { mode: 'subagent' } } });
    writeFileSync(join(customDir, 'opencode.json'), customConfig);
    try {
      const bridge = await startShimBridge(
        freshDir,
        ['opencode/deepseek-v4.1-flash-free'],
        async () => say('ok'),
      );
      try {
        const configPath = join(freshDir, 'opencode.json');
        expect(existsSync(configPath)).toBe(true);
        const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
        expect(parsed.$schema).toBe('https://opencode.ai/config.json');
        expect(parsed.agent?.shim?.mode).toBe('primary');
        expect(parsed.agent?.shim?.permission?.['*']).toBe('deny');
      } finally {
        await bridge.close();
      }
      const customBridge = await startShimBridge(
        customDir,
        ['opencode/deepseek-v4.1-flash-free'],
        async () => say('ok'),
      );
      try {
        expect(readFileSync(join(customDir, 'opencode.json'), 'utf8')).toBe(customConfig);
      } finally {
        await customBridge.close();
      }
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
      rmSync(customDir, { recursive: true, force: true });
    }
  });
});
