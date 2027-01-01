import { describe, expect, it } from 'vitest';
import {
  formatAccountSwitchSummaryMarkdown,
  formatCompactionSummaryMarkdown,
  resolveMultiAccountPolicyState,
} from '../src/models/account-policy.js';

describe('resolveMultiAccountPolicyState', () => {
  it('enables policy selection for multi-account vendors with 2+ accounts and defaults to balanced', () => {
    const state = resolveMultiAccountPolicyState({
      vendor: 'claude',
      slots: [{ accounts: [{ id: 'a' }, { id: 'b' }] }],
      automaticSwitching: true,
    });
    expect(state).toEqual({
      mode: 'balanced',
      disabled: false,
      disabledReason: null,
      accountCount: 2,
    });
  });

  it('respects explicit slot routingMode across balanced and manual, and normalizes saved order to balanced', () => {
    expect(
      resolveMultiAccountPolicyState({
        vendor: 'codex',
        slots: [JSON.parse('{"accounts":[{"id":"a"},{"id":"b"}],"routingMode":"order"}')],
        automaticSwitching: true,
      }).mode,
    ).toBe('balanced');
    expect(
      resolveMultiAccountPolicyState({
        vendor: 'codex',
        slots: [{ accounts: [{ id: 'a' }, { id: 'b' }], routingMode: 'manual' }],
        automaticSwitching: true,
      }).mode,
    ).toBe('manual');
  });

  it('falls back to manual when automaticSwitching is false and no slot routingMode is set', () => {
    const state = resolveMultiAccountPolicyState({
      vendor: 'claude',
      slots: [{ accounts: [{ id: 'a' }, { id: 'b' }] }],
      automaticSwitching: false,
    });
    expect(state.mode).toBe('manual');
    expect(state.disabled).toBe(false);
  });

  it('returns visible disabled state with needs_more_accounts when a vendor has only 1 account', () => {
    const state = resolveMultiAccountPolicyState({
      vendor: 'claude',
      slots: [{ accounts: [{ id: 'only-one' }] }],
      automaticSwitching: true,
    });
    expect(state).toEqual({
      mode: 'balanced',
      disabled: true,
      disabledReason: 'needs_more_accounts',
      accountCount: 1,
    });
  });

  it('returns visible disabled state with single_os_login for single-OS-login vendors', () => {
    for (const vendor of ['cursor', 'codebuddy', 'doubao', 'minimax-code']) {
      const state = resolveMultiAccountPolicyState({
        vendor,
        slots: [{ accounts: [{ id: 'a' }, { id: 'b' }] }],
        automaticSwitching: true,
      });
      expect(state.disabled).toBe(true);
      expect(state.disabledReason).toBe('single_os_login');
      expect(state.mode).toBe('manual');
    }
  });
  it('enables policy selection when 2 accounts are spread across separate hosts', () => {
    const state = resolveMultiAccountPolicyState({
      vendor: 'claude',
      slots: [{ accounts: [{ id: 'a' }] }, { accounts: [{ id: 'b' }] }],
      automaticSwitching: true,
    });
    expect(state).toEqual({
      mode: 'balanced',
      disabled: false,
      disabledReason: null,
      accountCount: 2,
    });
  });
});

describe('unified summary markdown formatters', () => {
  it('formats structured CompactionSummary into clean Markdown for MarkdownBody', () => {
    const md = formatCompactionSummaryMarkdown(
      {
        lead: 'Completed multi-account policy refactor.',
        decisions: ['Use MenuButton dropdown for 3+ strategy options'],
        tasks: [{ todoId: 't1', title: 'Update ModelsSection', phase: 'done', note: 'Merged' }],
        pending: ['Capture macOS and iOS screenshots'],
        narrative: [{ label: 'Design', text: 'Replaced toggle with single row.' }],
        clues: [],
        source: 'model',
        generatedAt: 1700000000000,
      },
      'en-US',
    );
    expect(md).toContain('Completed multi-account policy refactor.');
    expect(md).toContain('Use MenuButton dropdown for 3+ strategy options');
    expect(md).toContain('Update ModelsSection');
    expect(md).toContain('Capture macOS and iOS screenshots');
    expect(md).toContain('**Design**');
  });

  it('prefers explicit account switch summary markdown and falls back to recap consumers', () => {
    expect(
      formatAccountSwitchSummaryMarkdown(
        {
          summary: 'Rate limit hit on **claude-sonnet-4-6**; switched cleanly.',
        },
        'zh-CN',
      ),
    ).toBe('Rate limit hit on **claude-sonnet-4-6**; switched cleanly.');

    const fromRecap = formatAccountSwitchSummaryMarkdown(
      {
        recap: {
          windowHours: 5,
          totalTokens: 120000,
          consumerCount: 2,
          accounts: [],
          topConsumers: [
            {
              kind: 'task',
              id: 't1',
              title: 'Refactor UI',
              input: 60000,
              output: 20000,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 80000,
              sharePercent: 67,
            },
          ],
        },
      },
      'zh-CN',
    );
    expect(fromRecap).toContain('Refactor UI');
    expect(fromRecap).toContain('67%');
  });

  it('renders localized headings for compaction and account-switch summaries, handles empty/absent recap, and formats exact token boundaries', () => {
    const summaryInput = {
      lead: 'Lead line.',
      decisions: ['Keep SSOT'],
      tasks: [{ todoId: 't1', title: 'Ship PR', phase: 'done', note: 'Ready' }],
      pending: ['Verify CI'],
      narrative: [{ label: 'Note', text: 'Clean diff.' }],
      clues: [],
      source: 'model' as const,
      generatedAt: 1700000000000,
    };
    const enCompaction = formatCompactionSummaryMarkdown(summaryInput, 'en-US');
    expect(enCompaction).toContain('### Decisions');
    expect(enCompaction).toContain('### Tasks');
    expect(enCompaction).toContain('### Pending');

    const zhCompaction = formatCompactionSummaryMarkdown(summaryInput, 'zh-CN');
    expect(zhCompaction).toContain('### 关键结论');
    expect(zhCompaction).toContain('### 相关任务');
    expect(zhCompaction).toContain('### 待办与未决');

    const noRecapEn = formatAccountSwitchSummaryMarkdown(
      { limitedModel: 'claude-sonnet-4-6', limitReason: '5h cap' },
      'en-US',
    );
    expect(noRecapEn).toContain('**Limited model**: `claude-sonnet-4-6`');
    expect(noRecapEn).toContain('**Reason**: 5h cap');
    expect(noRecapEn).not.toContain('### Top usage');

    const emptyRecapZh = formatAccountSwitchSummaryMarkdown(
      {
        limitedModel: 'claude-sonnet-4-6',
        limitReason: '5h cap',
        recap: {
          windowHours: 5,
          totalTokens: 0,
          consumerCount: 0,
          accounts: [],
          topConsumers: [],
        },
      },
      'zh-CN',
    );
    expect(emptyRecapZh).toContain('**触发模型**：`claude-sonnet-4-6`');
    expect(emptyRecapZh).toContain('**切换原因**：5h cap');
    expect(emptyRecapZh).not.toContain('### 本轮主要消耗');

    const boundaries = formatAccountSwitchSummaryMarkdown(
      {
        recap: {
          windowHours: 5,
          totalTokens: 1_001_000,
          consumerCount: 4,
          accounts: [],
          topConsumers: [
            {
              kind: 'task',
              id: 'm1',
              title: 'ExactM',
              input: 1_000_000,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 1_000_000,
              sharePercent: 50,
            },
            {
              kind: 'task',
              id: 'k1',
              title: 'ExactK',
              input: 1_000,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 1_000,
              sharePercent: 25,
            },
            {
              kind: 'task',
              id: 'neg',
              title: 'Negative',
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: -50,
              sharePercent: 0,
            },
            {
              kind: 'task',
              id: 'inf',
              title: 'NonFinite',
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: Number.POSITIVE_INFINITY,
              sharePercent: 0,
            },
          ],
        },
      },
      'en-US',
    );
    expect(boundaries).toContain('### Top usage');
    expect(boundaries).toContain('- ExactM: 1M (50%)');
    expect(boundaries).toContain('- ExactK: 1k (25%)');
    expect(boundaries).toContain('- Negative: 0 (0%)');
    expect(boundaries).toContain('- NonFinite: 0 (0%)');
  });
});
