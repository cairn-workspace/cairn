import { z } from 'zod';
import type { Locale } from './locale.js';
import { type UiKey, uiText } from './ui-text.js';

export const approvalDecisionSchema = z.enum(['allow-once', 'always', 'refuse']);
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

export type ApprovalChoiceKind = 'approve' | 'send' | 'always' | 'refuse' | 'decline-send';

const CHOICE_TEXT: Record<ApprovalChoiceKind, UiKey> = {
  approve: 'card.choice.approve',
  send: 'card.choice.send',
  always: 'card.choice.always',
  refuse: 'card.choice.refuse',
  'decline-send': 'card.choice.declineSend',
};

const CHOICE_DECISION: Record<ApprovalChoiceKind, ApprovalDecision> = {
  approve: 'allow-once',
  send: 'allow-once',
  always: 'always',
  refuse: 'refuse',
  'decline-send': 'refuse',
};

export const LEGACY_APPROVAL_LABELS = {
  approve: '批准执行',
  refuse: '不执行',
  always: '以后都允许',
  send: '发送',
  declineSend: '不发',
} as const;

const LEGACY_LABEL_DECISION: Record<string, ApprovalDecision> = {
  [LEGACY_APPROVAL_LABELS.approve]: 'allow-once',
  [LEGACY_APPROVAL_LABELS.send]: 'allow-once',
  [LEGACY_APPROVAL_LABELS.always]: 'always',
  [LEGACY_APPROVAL_LABELS.refuse]: 'refuse',
  [LEGACY_APPROVAL_LABELS.declineSend]: 'refuse',
  Approve: 'allow-once',
  Send: 'allow-once',
  'Always allow': 'always',
  Decline: 'refuse',
  "Don't send": 'refuse',
};

export interface ApprovalOption {
  label: string;
  decision: ApprovalDecision;
}

export function approvalOption(locale: Locale, kind: ApprovalChoiceKind): ApprovalOption {
  return { label: uiText(locale, CHOICE_TEXT[kind]), decision: CHOICE_DECISION[kind] };
}

export function approvalOptions(
  locale: Locale,
  kinds: readonly ApprovalChoiceKind[],
): ApprovalOption[] {
  return kinds.map((kind) => approvalOption(locale, kind));
}

export function legacyDecisionOfLabel(label: string): ApprovalDecision | null {
  return Object.hasOwn(LEGACY_LABEL_DECISION, label)
    ? (LEGACY_LABEL_DECISION[label] ?? null)
    : null;
}

export function decisionOfOption(option: {
  label: string;
  decision?: ApprovalDecision;
}): ApprovalDecision {
  return option.decision ?? legacyDecisionOfLabel(option.label) ?? 'refuse';
}

export function decisionOfAnswer(
  choice: string,
  options: readonly { label: string; decision?: ApprovalDecision }[],
): ApprovalDecision {
  const option =
    options.find((candidate) => candidate.decision === choice) ??
    options.find((candidate) => candidate.label === choice);
  return option === undefined
    ? (legacyDecisionOfLabel(choice) ?? 'refuse')
    : decisionOfOption(option);
}
