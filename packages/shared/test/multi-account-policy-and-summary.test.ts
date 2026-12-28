import { describe, expect, it } from 'vitest';
import {
  formatAccountSwitchSummaryMarkdown,
  formatCompactionSummaryMarkdown,
  resolveMultiAccountPolicyState,
} from '../src/records/account-policy.js';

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

  it('respects explicit slot routingMode across balanced, order, and manual', () => {
    expect(
      resolveMultiAccountPolicyState({
        vendor: 'codex',
        slots: [{ accounts: [{ id: 'a' }, { id: 'b' }], routingMode: 'order' }],
        automaticSwitching: true,
      }).mode,
    ).toBe('order');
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
});
