import { describe, expect, it } from 'vitest';
import { fill } from '../src/i18n/ui/fill.js';
import { UI_SHARED } from '../src/i18n/ui/shared.js';
import { describeAnchor } from '../src/protocol/artifact.js';
import { buildSecondPrWarningNote } from '../src/protocol/message.js';

describe('shared UI text', () => {
  it('renders the same label differently in zh and en', () => {
    expect(UI_SHARED['artifact.anchor.shapes'].zh).toBe('白板上的 {count} 个图形');
    expect(UI_SHARED['artifact.anchor.shapes'].en).toBe('{count} shapes on the whiteboard');
    expect(UI_SHARED['phase.building.semantics'].zh).toBe('在改');
    expect(UI_SHARED['phase.building.semantics'].en).toBe('Changing code');
  });

  it('fills the same placeholders in both locales', () => {
    const shapes = UI_SHARED['artifact.anchor.shapes'];
    expect(fill(shapes.zh, { count: 2 })).toBe('白板上的 2 个图形');
    expect(fill(shapes.en, { count: 2 })).toBe('2 shapes on the whiteboard');

    const warning = UI_SHARED['message.second_pr_warning'];
    const vars = { n: 12, merged: 7, url: '' };
    expect(fill(warning.zh, vars)).toBe(
      '警告：本轮开出了新 PR #12，而本任务首 PR #7 已合并——疑似重复交付，请人工复核。',
    );
    expect(fill(warning.en, vars)).toBe(
      "Warning: this round opened a new PR #12 while this task's first PR #7 was already merged — likely a duplicate delivery; please review manually.",
    );
  });

  it('names step kinds and the info-card merge refusal in both locales', () => {
    expect(UI_SHARED['step.kind.plan'].zh).toBe('规划');
    expect(UI_SHARED['step.kind.build'].zh).toBe('执行');
    expect(UI_SHARED['step.kind.session'].zh).toBe('会话');
    expect(UI_SHARED['step.kind.merge'].zh).toBe('合并');
    expect(UI_SHARED['step.kind.chief'].zh).toBe('编排');
    expect(UI_SHARED['step.kind.review'].zh).toBe('审核');
    expect(UI_SHARED['step.kind.verify'].zh).toBe('验证');
    expect(UI_SHARED['step.kind.build'].en).toBe('Build');
    expect(UI_SHARED['step.kind.review'].en).toBe('Review');
    expect(UI_SHARED['gate.merge_refusal.info_card'].zh).toBe(
      '信息卡的产出是报告附件，不进合并：要把内容落进仓库，请建下游代码卡走正常流程',
    );
    expect(UI_SHARED['gate.merge_refusal.info_card'].en).toBe(
      'An info card produces report attachments and is never merged: to put the content in the repository, create a downstream code card and go through the normal flow',
    );
  });

  it('keeps the exported Chinese values unchanged', () => {
    expect(describeAnchor({ type: 'shapes', ids: ['a', 'b'] })).toBe('白板上的 2 个图形');
    expect(buildSecondPrWarningNote({ prNumber: 12, mergedPrNumber: 7, mergedPrUrl: null })).toBe(
      '警告：本轮开出了新 PR #12，而本任务首 PR #7 已合并——疑似重复交付，请人工复核。',
    );
  });
});
