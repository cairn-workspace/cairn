import { describe, expect, test } from 'vitest';
import {
  appendIncrementalTurnsToBrief,
  composeRoleHandoffBrief,
} from '../src/runtime/conversations/role-compaction.js';
import {
  collectIncrementalTurnsSince,
  formatShadowIncrementalTurns,
} from '../src/runtime/conversations/shadow-compaction.js';

describe('shadow compaction incremental turn preservation & tool action capture (#9341)', () => {
  test('composeRoleHandoffBrief preserves incremental turns even when fallbackBrief fills maxChars', () => {
    const oversizedFallback = `Original task request:\nShip migration\n\n${'x'.repeat(2_400)}`;
    const incremental =
      '[Incremental turns during shadow compaction]\nUser: switch port to 9091\nAssistant: updated port to 9091\n[End incremental turns]';

    const result = composeRoleHandoffBrief({
      goal: 'Ship migration',
      rawSummaryText: null,
      fallbackBrief: oversizedFallback,
      incrementalTurnsText: incremental,
      maxChars: 2_000,
    });

    expect(result.summaryKind).toBe('deterministic');
    expect(result.brief.length).toBeLessThanOrEqual(2_000);
    expect(result.brief).toContain('Original task request:\nShip migration');
    expect(result.brief).toContain('[Incremental turns during shadow compaction]');
    expect(result.brief).toContain('switch port to 9091');
    expect(result.brief).toContain('[End incremental turns]');
  });

  test('appendIncrementalTurnsToBrief trims older baseBrief instead of dropping or slicing header tags off incremental turns', () => {
    const fullBaseBrief = `Original task request:\nKeep auth header intact\n\nHandoff summary:\n${'prior step detail '.repeat(140)}`;
    const finalBrief = appendIncrementalTurnsToBrief(
      fullBaseBrief.slice(0, 2_000),
      [
        {
          prompt: 'do not restart nginx yet',
          assistantText: 'acknowledged, leaving nginx untouched',
          toolActions: ['edit_file(src/nginx.conf)'],
          completedAt: 1_000,
        },
      ],
      2_000,
    );

    expect(finalBrief.length).toBeLessThanOrEqual(2_000);
    expect(finalBrief).toContain('Original task request:\nKeep auth header intact');
    expect(finalBrief).toContain('[Incremental turns during shadow compaction]');
    expect(finalBrief).toContain('do not restart nginx yet');
    expect(finalBrief).toContain('Tools: edit_file(src/nginx.conf)');
    expect(finalBrief).toContain('[End incremental turns]');
  });

  test('formatShadowIncrementalTurns keeps newest turns when block exceeds character budget', () => {
    const manyTurns = Array.from({ length: 25 }, (_, idx) => ({
      prompt: `turn-${idx}-user-${'a'.repeat(260)}`,
      assistantText: `turn-${idx}-assistant-${'b'.repeat(260)}`,
      completedAt: 1_000 + idx,
    }));

    const formatted = formatShadowIncrementalTurns(manyTurns) ?? '';
    expect(formatted.length).toBeLessThanOrEqual(8_000);
    expect(formatted.startsWith('[Incremental turns during shadow compaction]\n')).toBe(true);
    expect(formatted.endsWith('\n[End incremental turns]')).toBe(true);
    expect(formatted).toContain('turn-24-user-');
    expect(formatted).toContain('turn-24-assistant-');
    expect(formatted).not.toContain('turn-0-user-');
  });

  test('collectIncrementalTurnsSince captures deduplicated tool calls alongside user/assistant text', () => {
    const turns = collectIncrementalTurnsSince(
      [
        { kind: 'user', at: 100, payload: { text: 'before boundary' } },
        { kind: 'user', at: 200, payload: { text: 'deploy staging config' } },
        {
          kind: 'tool',
          at: 210,
          payload: {
            callId: 'call-1',
            stage: 'started',
            tool: 'mcp__cairn-coordinator__dispatch_task',
            input: { title: '更新 staging 配置' },
          },
        },
        {
          kind: 'tool',
          at: 215,
          payload: {
            callId: 'call-1',
            stage: 'ended',
            tool: 'mcp__cairn-coordinator__dispatch_task',
            status: 'ok',
          },
        },
        {
          kind: 'tool',
          at: 220,
          payload: {
            callId: 'call-2',
            stage: 'started',
            name: 'edit_file',
            input: { path: 'infra/staging.toml' },
          },
        },
        { kind: 'assistant', at: 230, payload: { text: '已处理好。' } },
      ],
      150,
    );

    expect(turns).toHaveLength(1);
    expect(turns[0]?.toolActions).toEqual([
      'dispatch_task(更新 staging 配置)',
      'edit_file(infra/staging.toml)',
    ]);
    const formatted = formatShadowIncrementalTurns(turns) ?? '';
    expect(formatted).toContain(
      'Tools: dispatch_task(更新 staging 配置), edit_file(infra/staging.toml)',
    );
  });
});
