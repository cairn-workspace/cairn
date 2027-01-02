import { describe, expect, it } from 'vitest';
import {
  type ApprovalChoiceKind,
  approvalDecisionSchema,
  approvalOption,
  approvalOptions,
  decisionOfAnswer,
  decisionOfOption,
  LEGACY_APPROVAL_LABELS,
  legacyDecisionOfLabel,
} from '../src/i18n/approval-choice.js';
import { uiText } from '../src/i18n/ui-text.js';

describe('approval-choice', () => {
  it('validates canonical approval decisions via approvalDecisionSchema', () => {
    expect(approvalDecisionSchema.parse('allow-once')).toBe('allow-once');
    expect(approvalDecisionSchema.parse('always')).toBe('always');
    expect(approvalDecisionSchema.parse('refuse')).toBe('refuse');

    for (const invalid of ['approve', 'send', 'decline', '', null, 123]) {
      expect(approvalDecisionSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('builds localized approval options with canonical decisions for zh and en', () => {
    const cases: readonly [ApprovalChoiceKind, Parameters<typeof uiText>[1], string][] = [
      ['approve', 'card.choice.approve', 'allow-once'],
      ['send', 'card.choice.send', 'allow-once'],
      ['always', 'card.choice.always', 'always'],
      ['refuse', 'card.choice.refuse', 'refuse'],
      ['decline-send', 'card.choice.declineSend', 'refuse'],
    ];

    for (const locale of ['zh', 'en'] as const) {
      for (const [kind, uiKey, decision] of cases) {
        expect(approvalOption(locale, kind)).toEqual({
          label: uiText(locale, uiKey),
          decision,
        });
      }

      expect(approvalOptions(locale, ['approve', 'always', 'refuse'])).toEqual([
        { label: uiText(locale, 'card.choice.approve'), decision: 'allow-once' },
        { label: uiText(locale, 'card.choice.always'), decision: 'always' },
        { label: uiText(locale, 'card.choice.refuse'), decision: 'refuse' },
      ]);
      expect(approvalOptions(locale, [])).toEqual([]);
    }
  });

  it('maps legacy zh and en labels and rejects unknown or prototype keys', () => {
    expect(LEGACY_APPROVAL_LABELS).toEqual({
      approve: '批准执行',
      refuse: '不执行',
      always: '以后都允许',
      send: '发送',
      declineSend: '不发',
    });

    expect(legacyDecisionOfLabel('批准执行')).toBe('allow-once');
    expect(legacyDecisionOfLabel('发送')).toBe('allow-once');
    expect(legacyDecisionOfLabel('以后都允许')).toBe('always');
    expect(legacyDecisionOfLabel('不执行')).toBe('refuse');
    expect(legacyDecisionOfLabel('不发')).toBe('refuse');

    expect(legacyDecisionOfLabel('Approve')).toBe('allow-once');
    expect(legacyDecisionOfLabel('Send')).toBe('allow-once');
    expect(legacyDecisionOfLabel('Always allow')).toBe('always');
    expect(legacyDecisionOfLabel('Decline')).toBe('refuse');
    expect(legacyDecisionOfLabel("Don't send")).toBe('refuse');

    for (const unknown of ['', 'allow-once', 'approve', 'toString', 'constructor', '__proto__']) {
      expect(legacyDecisionOfLabel(unknown)).toBeNull();
    }
  });

  it('resolves option decisions with explicit precedence and fail-closed default', () => {
    expect(decisionOfOption({ label: 'Approve', decision: 'refuse' })).toBe('refuse');
    expect(decisionOfOption({ label: 'Decline', decision: 'always' })).toBe('always');
    expect(decisionOfOption({ label: '批准执行' })).toBe('allow-once');
    expect(decisionOfOption({ label: 'Always allow' })).toBe('always');
    expect(decisionOfOption({ label: 'Custom unknown label' })).toBe('refuse');
  });

  it('resolves answers by decision match before label match, then legacy label, then refuse', () => {
    const conflictingOptions = [
      { label: 'allow-once', decision: 'refuse' as const },
      { label: 'Approve', decision: 'allow-once' as const },
    ];
    expect(decisionOfAnswer('allow-once', conflictingOptions)).toBe('allow-once');

    expect(
      decisionOfAnswer('Run this once', [{ label: 'Run this once', decision: 'allow-once' }]),
    ).toBe('allow-once');

    expect(decisionOfAnswer('以后都允许', [{ label: '以后都允许' }])).toBe('always');
    expect(decisionOfAnswer('Send', [])).toBe('allow-once');
    expect(decisionOfAnswer('以后都允许', [{ label: 'Other', decision: 'refuse' }])).toBe('always');

    expect(decisionOfAnswer('unknown', [{ label: 'Approve', decision: 'allow-once' }])).toBe(
      'refuse',
    );
    expect(decisionOfAnswer('toString', [])).toBe('refuse');
    expect(decisionOfAnswer('', [])).toBe('refuse');
  });
});
