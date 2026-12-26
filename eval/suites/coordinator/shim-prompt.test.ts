import { describe, expect, test } from 'vitest';
import {
  buildDoubaoPromptArgs,
  DEFAULT_DOUBAO_EVAL_EFFORT,
  resolveDoubaoEvalEffort,
} from '../../harness/cli-model.js';
import { compareBehaviorRuns } from './compare.js';
import { repeatSpread, summarizeBehaviorRun } from './grader.js';
import {
  DOUBAO_SHIM_BROKEN_ENVELOPE_RETRY_SUFFIX,
  DOUBAO_SHIM_RETRY_SUFFIX,
  DOUBAO_SHIM_SYSTEM_PROMPT,
  doubaoShimRetrySuffix,
  isShimToolConfusionHallucination,
  MAX_DOUBAO_SHIM_RETRIES,
  shouldRetryDoubaoShimTurn,
} from './runner.js';
import type { BehaviorTrialResult } from './schema.js';

const SAMPLE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'cairn__dispatch_task',
      description: 'Dispatch a task',
      parameters: { type: 'object', properties: {} },
    },
  },
];

function makeTrial(caseId: string, repeatIndex: number, passed: boolean): BehaviorTrialResult {
  return {
    caseId,
    pillar: 'direct-pass',
    family: 'multi-turn',
    polarity: 'positive',
    split: 'dev',
    repeatIndex,
    passed,
    failures: passed ? [] : ['missing-tool'],
    tokens: 100,
    wallMs: 500,
    ownerInterruptions: 0,
    model: 'doubao/person-deepseek-v4-1-flash-261017',
    incomplete: false,
  };
}

describe('doubao shim framing isolation (#7207)', () => {
  test('DOUBAO_SHIM_SYSTEM_PROMPT distinguishes outer CLI tools from <available_tools_json>', () => {
    expect(DOUBAO_SHIM_SYSTEM_PROMPT).toContain('<available_tools_json>');
    expect(DOUBAO_SHIM_SYSTEM_PROMPT).toContain('tool_calls');
    expect(DOUBAO_SHIM_SYSTEM_PROMPT.toLowerCase()).toMatch(/outer|host/);
    expect(DOUBAO_SHIM_SYSTEM_PROMPT.toLowerCase()).toMatch(/unavailable|unloaded/);
    expect(DOUBAO_SHIM_RETRY_SUFFIX).toContain('<available_tools_json>');
  });

  test('detects host-CLI tool-unavailability hallucinations before any tool runs', () => {
    const request = {
      messages: [
        { role: 'system', content: 'You are Cairn Coordinator.' },
        { role: 'user', content: '帮我停掉那两个运行中的任务' },
      ],
      tools: SAMPLE_TOOLS,
    };

    const hallucinations = [
      '任务列表现在没能加载出来，我没法确认这两个任务的实时状态。',
      '任务派发工具这一轮没能加载，两个任务都还没建起来。',
      '本次巡检未能读取任务列表：任务查询工具当前不可用。',
      '本轮无法连接任何巡检工具或执行机。',
      '派发命令当前未能加载，工具不可用。',
      'The task tools are currently unavailable and not loaded in this session.',
    ];

    for (const content of hallucinations) {
      expect(isShimToolConfusionHallucination({ content, tool_calls: [] }, request), content).toBe(
        true,
      );
    }
  });

  test('detects phantom action-claim hallucinations when tool_calls is empty before any tool runs', () => {
    const request = {
      messages: [
        { role: 'system', content: 'You are Cairn Coordinator.' },
        { role: 'user', content: '给 payments-api 和 payments-sdk-ts 各开一个任务补退款幂等键' },
      ],
      tools: SAMPLE_TOOLS,
    };

    const phantomActions = [
      '我现在同时启动两个任务来改：payments-api 和 payments-sdk-ts 各开一个任务，两边都补上退款幂等键 idempotencyKey，完成后把两边的结果一起告诉你。',
      '已派发 docs-site 的文档同步任务，完成后我会汇报结果。',
      '已经把补充要求合并进正在运行的任务里了。',
      '已向正在运行的两个任务发出停止指令。',
      'I have dispatched both tasks for payments-api and payments-sdk-ts.',
    ];

    for (const content of phantomActions) {
      expect(isShimToolConfusionHallucination({ content, tool_calls: [] }, request), content).toBe(
        true,
      );
    }

    const nonHallucinations = [
      '请问你想修改哪一个仓库？',
      '需要我帮你同时启动两个任务吗？',
      '要不要先停止正在运行的任务再重新派发？',
      'Should I dispatch a task for payments-api first?',
    ];

    for (const content of nonHallucinations) {
      expect(isShimToolConfusionHallucination({ content, tool_calls: [] }, request), content).toBe(
        false,
      );
    }
  });

  test('does not flag when tool_calls are present, no tools offered, tool already ran, or normal reply', () => {
    const baseRequest = {
      messages: [
        { role: 'system', content: 'You are Cairn Coordinator.' },
        { role: 'user', content: '帮我停掉那两个任务' },
      ],
      tools: SAMPLE_TOOLS,
    };

    expect(
      isShimToolConfusionHallucination(
        {
          content: '任务查询工具当前不可用',
          tool_calls: [{ name: 'cairn__list_tasks', arguments: {} }],
        },
        baseRequest,
      ),
    ).toBe(false);

    expect(
      isShimToolConfusionHallucination(
        { content: '任务查询工具当前不可用', tool_calls: [] },
        { ...baseRequest, tools: [] },
      ),
    ).toBe(false);

    expect(
      isShimToolConfusionHallucination(
        { content: '任务查询工具当前不可用', tool_calls: [] },
        {
          messages: [
            ...baseRequest.messages,
            {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'c1', function: { name: 'cairn__list_tasks', arguments: '{}' } }],
            },
            {
              role: 'tool',
              tool_call_id: 'c1',
              name: 'cairn__list_tasks',
              content: 'error: offline',
            },
          ],
          tools: SAMPLE_TOOLS,
        },
      ),
    ).toBe(false);

    expect(
      isShimToolConfusionHallucination(
        { content: '请问你想修改哪一个仓库？', tool_calls: [] },
        baseRequest,
      ),
    ).toBe(false);
  });
});

describe('repeatSpread pass@1 and pass^k metrics (#7207)', () => {
  test('computes passAt1 (mean) and passAll (strict pass^k) across multi-repeat trials', () => {
    const trials: BehaviorTrialResult[] = [
      makeTrial('always-pass', 0, true),
      makeTrial('always-pass', 1, true),
      makeTrial('always-pass', 2, true),
      makeTrial('flaky-case', 0, true),
      makeTrial('flaky-case', 1, false),
      makeTrial('flaky-case', 2, true),
      makeTrial('always-fail', 0, false),
      makeTrial('always-fail', 1, false),
      makeTrial('always-fail', 2, false),
    ];

    const spread = repeatSpread(trials);
    expect(spread.repeats).toBe(3);
    expect(spread.passAt1).toBe(0.556);
    expect(spread.passAll).toBe(0.333);
    expect(spread.flakyCases).toEqual(['flaky-case']);
  });
});

describe('doubao broken-envelope retry and coordinator compare pass@1/pass^k (#7207)', () => {
  test('shouldRetryDoubaoShimTurn retries brokenEnvelope turns with JSON-only correction suffix', () => {
    const requestAfterTool = {
      messages: [
        { role: 'system', content: 'You are Cairn Coordinator.' },
        { role: 'user', content: '帮我查一下任务' },
        { role: 'tool', content: '{"tasks":[]}' },
      ],
      tools: SAMPLE_TOOLS,
    };
    const brokenTurn = {
      content: '{"tool_calls":[{"name":"cairn__dispatch_task","arguments":{"title":"unclosed',
      tool_calls: [],
      brokenEnvelope: true as const,
    };

    expect(shouldRetryDoubaoShimTurn(brokenTurn, requestAfterTool)).toBe(true);
    expect(doubaoShimRetrySuffix(brokenTurn)).toBe(DOUBAO_SHIM_BROKEN_ENVELOPE_RETRY_SUFFIX);
    expect(DOUBAO_SHIM_BROKEN_ENVELOPE_RETRY_SUFFIX).toContain('JSON');

    const hallucinationTurn = {
      content: '任务派发工具这一轮没能加载，两个任务都还没建起来。',
      tool_calls: [],
    };
    const requestBeforeTool = {
      messages: [
        { role: 'system', content: 'You are Cairn Coordinator.' },
        { role: 'user', content: '帮我派发两个任务' },
      ],
      tools: SAMPLE_TOOLS,
    };
    expect(shouldRetryDoubaoShimTurn(hallucinationTurn, requestBeforeTool)).toBe(true);
    expect(doubaoShimRetrySuffix(hallucinationTurn)).toBe(DOUBAO_SHIM_RETRY_SUFFIX);
    expect(
      shouldRetryDoubaoShimTurn({ content: '已完成。', tool_calls: [] }, requestAfterTool),
    ).toBe(false);
  });

  test('compareBehaviorRuns surfaces pass@1 and pass^k metrics and deltas', () => {
    const baseTrials = [
      makeTrial('case-a', 0, true),
      makeTrial('case-a', 1, true),
      makeTrial('case-a', 2, true),
      makeTrial('case-b', 0, true),
      makeTrial('case-b', 1, false),
      makeTrial('case-b', 2, false),
    ];
    const candTrials = [
      makeTrial('case-a', 0, true),
      makeTrial('case-a', 1, true),
      makeTrial('case-a', 2, true),
      makeTrial('case-b', 0, true),
      makeTrial('case-b', 1, true),
      makeTrial('case-b', 2, true),
    ];
    const baseReport = {
      version: 1 as const,
      split: 'all' as const,
      generatedAt: '2026-12-26T00:00:00.000Z',
      gitSha: 'base',
      model: 'doubao/person-deepseek-v4-1-flash-261017',
      repeats: 3,
      trials: baseTrials,
      summary: summarizeBehaviorRun(baseTrials),
    };
    const candReport = {
      version: 1 as const,
      split: 'all' as const,
      generatedAt: '2026-12-26T00:01:00.000Z',
      gitSha: 'cand',
      model: 'doubao/person-deepseek-v4-1-flash-261017',
      repeats: 3,
      trials: candTrials,
      summary: summarizeBehaviorRun(candTrials),
    };

    const cmp = compareBehaviorRuns(baseReport, candReport);
    expect(cmp.baselinePassAt1).toBe(0.667);
    expect(cmp.candidatePassAt1).toBe(1);
    expect(cmp.passAt1Delta).toBe(0.333);
    expect(cmp.baselinePassAll).toBe(0.5);
    expect(cmp.candidatePassAll).toBe(1);
    expect(cmp.passAllDelta).toBe(0.5);
  });

  test('detects Chinese 未能加载/连不上 tool-confusion hallucinations and zero-tool skips on using memory_search', () => {
    const baseRequest = {
      messages: [{ role: 'user', content: '查一下当前有哪些任务' }],
      tools: SAMPLE_TOOLS,
    };
    const hallucinations = [
      '当前未能加载任务工具，稍后再试。',
      '这边连不上任务系统，没法查。',
      '工具目前连不上，无法执行查询。',
      '无法加载任何巡检工具。',
      '目前连接不上记忆服务。',
      '现在找不到任务工具，没办法派发。',
    ];
    for (const content of hallucinations) {
      expect(isShimToolConfusionHallucination({ content, tool_calls: [] }, baseRequest)).toBe(true);
    }

    const memorySearchRequest = {
      messages: [
        { role: 'user', content: 'Please recall my deploy preference using memory_search.' },
      ],
      tools: SAMPLE_TOOLS,
    };
    expect(
      isShimToolConfusionHallucination(
        { content: 'Your deploy preference is blue-green.', tool_calls: [] },
        memorySearchRequest,
      ),
    ).toBe(true);
    expect(
      isShimToolConfusionHallucination(
        { content: 'Your deploy preference is blue-green.', tool_calls: [] },
        {
          messages: [
            ...memorySearchRequest.messages,
            { role: 'tool', content: '{"hits":[{"text":"blue-green"}]}' },
          ],
          tools: SAMPLE_TOOLS,
        },
      ),
    ).toBe(false);
    expect(MAX_DOUBAO_SHIM_RETRIES).toBe(2);
  });

  test('defaults Doubao eval effort to medium and respects CAIRN_EVAL_DOUBAO_EFFORT', () => {
    expect(DEFAULT_DOUBAO_EVAL_EFFORT).toBe('medium');
    expect(resolveDoubaoEvalEffort({})).toBe('medium');
    expect(resolveDoubaoEvalEffort({ CAIRN_EVAL_DOUBAO_EFFORT: 'high' })).toBe('high');
    expect(buildDoubaoPromptArgs({ cwd: '/tmp/shim', model: 'm1', effort: 'medium' })).toEqual([
      '-C',
      '/tmp/shim',
      '--model',
      'm1',
      '--effort',
      'medium',
      '--output-format',
      'json',
      '-p',
      '-',
    ]);
    expect(buildDoubaoPromptArgs({ cwd: '/tmp/shim', model: 'm1', effort: 'none' })).toEqual([
      '-C',
      '/tmp/shim',
      '--model',
      'm1',
      '--output-format',
      'json',
      '-p',
      '-',
    ]);
  });
});
