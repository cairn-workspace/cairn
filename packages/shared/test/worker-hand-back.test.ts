import { describe, expect, test } from 'vitest';
import { parseWorkerHandBack, stripWorkerHandBackLines } from '../src/protocol/worker-hand-back.js';

const ONE_LINE =
  'HAND_BACK: 超出职责范围 HAND_BACK_FOLLOW_UP: 在 billing 仓库加月度导出 HAND_BACK_SCOPE: whole';
const MULTI_LINE =
  '登录修好了。\nHAND_BACK: 超出职责范围\nHAND_BACK_FOLLOW_UP: 在 billing 仓库加月度导出\nHAND_BACK_SCOPE: whole';

describe('worker hand-back lines', () => {
  test('reads all three fields from one line the same as from several', () => {
    const expected = {
      reason: '超出职责范围',
      scope: 'whole',
      followUp: '在 billing 仓库加月度导出',
    };
    expect(parseWorkerHandBack(ONE_LINE)).toEqual(expected);
    expect(parseWorkerHandBack(MULTI_LINE)).toEqual(expected);
  });

  test('reads hand-backs wrapped in markdown emphasis, bullets, quotes or backticks', () => {
    expect(parseWorkerHandBack('**HAND_BACK:** 理由\n**HAND_BACK_SCOPE:** whole')).toEqual({
      reason: '理由',
      scope: 'whole',
    });
    expect(parseWorkerHandBack('- `HAND_BACK: 理由`')).toEqual({ reason: '理由', scope: 'part' });
    expect(parseWorkerHandBack('> HAND_BACK: 理由')).toEqual({ reason: '理由', scope: 'part' });
  });

  test("strips every protocol line and keeps the worker's own words", () => {
    expect(stripWorkerHandBackLines(ONE_LINE)).toBe('');
    expect(stripWorkerHandBackLines(MULTI_LINE)).toBe('登录修好了。');
    expect(stripWorkerHandBackLines('**HAND_BACK:** 理由 **HAND_BACK_SCOPE:** whole')).toBe('');
    expect(stripWorkerHandBackLines('没有协议行。\n\n第二段。')).toBe('没有协议行。\n\n第二段。');
  });

  test('leaves prose and code fences that merely mention the label alone', () => {
    const prose = '协议行长这样：HAND_BACK: <原因>';
    expect(stripWorkerHandBackLines(prose)).toBe(prose);
    expect(parseWorkerHandBack(prose)).toBeNull();
    const fenced = '```\nHAND_BACK: 示例\n```';
    expect(stripWorkerHandBackLines(fenced)).toBe(fenced);
    expect(parseWorkerHandBack(fenced)).toBeNull();
  });
});
