import { describe, expect, test } from 'vitest';
import { repeatSpread } from './grader.js';
import {
  DOUBAO_SHIM_RETRY_SUFFIX,
  DOUBAO_SHIM_SYSTEM_PROMPT,
  isShimToolConfusionHallucination,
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
