import {
  AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
  AGENT_TURN_END_REASON,
  OAR_TASK_ENDED_REASON,
} from '@cairn/shared';
import { cn } from 'cn';
import { Ban, CircleCheck } from 'lucide-react';
import { useEffect } from 'react';
import { MESSAGE_COL_MAX_CLS, MessageBubble } from '../components/chat/message-bubble.js';
import { NoticeLine } from '../components/chat/notice-line.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { useI18n } from '../i18n/provider.js';
import { ApprovalHistoryLine } from './approval-card.js';
import { approvalCardOf, approvalChoiceLabel } from './approval-card-model.js';
import type { ChiefQuestionItem } from './question-item.js';
import { answerLineOf } from './question-lifecycle.js';
import { questionState } from './question-state.js';

export function QuestionReceipt({
  item,
  releaseState = true,
}: {
  item: ChiefQuestionItem;
  releaseState?: boolean;
}) {
  const { t } = useI18n();
  useEffect(() => {
    if (releaseState && item.status !== 'pending') questionState.release(item.requestId);
  }, [releaseState, item.status, item.requestId]);
  const unanswered =
    item.status === 'cancelled' && item.cancelReason === AGENT_ASK_CLOSED_BY_MESSAGE_REASON
      ? t('已在对话里回复')
      : item.status === 'cancelled' && item.cancelReason === OAR_TASK_ENDED_REASON
        ? t('任务已结束')
        : item.status === 'cancelled' && item.cancelReason === AGENT_TURN_END_REASON
          ? t('回合已结束')
          : t('已跳过');
  const lines = item.questions.map((question, n) => ({
    question,
    answer: answerLineOf(item.answers?.[n]),
  }));
  if (lines.some((line) => line.answer !== '')) {
    return (
      <div
        data-testid="chief-question-receipt"
        data-request-id={item.requestId}
        data-status={item.status}
        data-variant="answer"
        className="flex flex-col items-end gap-1 pe-1.5"
      >
        {lines.map(({ question, answer }, n) => (
          <div key={n} className={cn('flex min-w-0 flex-col items-end gap-1', MESSAGE_COL_MAX_CLS)}>
            <div className="m-0 flex max-w-full min-w-0 items-baseline gap-1 text-ui text-content-secondary">
              <span className="flex-none">{answer === '' ? unanswered : t('回答')} ·</span>
              <div
                data-testid="chief-question-receipt-question"
                className="min-w-0 truncate [&_p]:m-0 [&_p]:inline"
              >
                <ChatMarkdown text={question.question} inlineOnly />
              </div>
            </div>
            {answer !== '' && (
              <MessageBubble side="owner" data-testid="chief-question-receipt-answer">
                {answer}
              </MessageBubble>
            )}
          </div>
        ))}
      </div>
    );
  }
  return (
    <NoticeLine
      layout="separator"
      icon={null}
      testId="chief-question-receipt"
      data-request-id={item.requestId}
      data-status={item.status}
      label={
        <span className="inline-flex max-w-full flex-wrap items-baseline gap-x-2 gap-y-1 text-ui">
          {lines.map(({ question }, n) => (
            <span key={n} className="inline-flex max-w-full flex-wrap items-baseline gap-x-1.5">
              <span
                data-testid="chief-question-receipt-question"
                className="text-ui text-content-secondary [&_p]:m-0 [&_p]:inline"
              >
                <ChatMarkdown text={question.question} inlineOnly />
              </span>
              <span
                data-testid="chief-question-receipt-answer"
                className="text-ui text-content-secondary"
              >
                {unanswered}
              </span>
            </span>
          ))}
        </span>
      }
    />
  );
}

export function ApprovalAnswered({ item }: { item: ChiefQuestionItem }) {
  const { t } = useI18n();
  useEffect(() => {
    if (item.status !== 'pending') questionState.release(item.requestId);
  }, [item.status, item.requestId]);
  const question = item.questions[0];
  if (question === undefined) return null;
  if (item.status === 'cancelled') {
    const expired = item.cancelReason?.includes('已过期') === true;
    return (
      <ApprovalHistoryLine
        card={approvalCardOf(question, t)}
        status={expired ? t('已过期') : t('已取消')}
        outcome={expired ? 'expired' : 'cancelled'}
        icon={<Ban strokeWidth={1.75} className="size-4 text-content-secondary" />}
      />
    );
  }
  const choice = item.answers?.[0]?.choices?.[0] ?? null;
  const index =
    choice === null
      ? -1
      : question.options.findIndex(
          (option) => option.decision === choice || option.label === choice,
        );
  const declined = index > 0 && index === question.options.length - 1;
  const status =
    index === 0
      ? t('已批准')
      : declined
        ? t('已拒绝')
        : choice !== null && index > 0
          ? approvalChoiceLabel(choice, t)
          : t('已回答');
  const Icon = declined ? Ban : CircleCheck;
  return (
    <ApprovalHistoryLine
      card={approvalCardOf(question, t)}
      status={status}
      outcome={index === 0 ? 'approved' : declined ? 'declined' : 'answered'}
      icon={<Icon strokeWidth={1.75} className="size-4 text-content-secondary" />}
    />
  );
}
