import {
  AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
  AGENT_TURN_END_REASON,
  OAR_TASK_ENDED_REASON,
} from '@cairn/shared';
import { cn } from 'cn';
import { Ban, ChevronDown, CircleCheck } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { MediaGalleryScope, MediaItemScope } from '../board/artifact/media-gallery.js';
import { mediaKindOf } from '../board/file-pane.js';
import { FileTile } from '../board/file-tile.js';
import { MESSAGE_COL_MAX_CLS, MessageBubble } from '../components/chat/message-bubble.js';
import { NOTICE_ACTION_CLS, NoticeLine } from '../components/chat/notice-line.js';
import { Disclosure } from '../components/disclosure.js';
import { Button } from '../components/ui/button.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { useI18n } from '../i18n/provider.js';
import { ApprovalHistoryLine } from './approval-card.js';
import { approvalCardOf, approvalChoiceLabel } from './approval-card-model.js';
import type { ChiefQuestionItem, ChiefQuestionPrompt } from './question-item.js';
import { answerViewOf } from './question-lifecycle.js';
import { questionState } from './question-state.js';

const INLINE_MD_CLS = '[&_.chat-md-block]:m-0 [&_.chat-md-block]:inline [&_p]:m-0 [&_p]:inline';

function hasExpandableOriginal(question: ChiefQuestionPrompt): boolean {
  const header = question.header.trim();
  const prompt = question.question.trim();
  return (
    prompt !== '' &&
    (header !== '' ? prompt !== header : prompt.length > 40 || prompt.includes('\n'))
  );
}

export function QuestionReceipt({
  item,
  releaseState = true,
}: {
  item: ChiefQuestionItem;
  releaseState?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [partialOpen, setPartialOpen] = useState(false);
  const detailsId = useId();
  const partialId = useId();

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

  const lines = item.questions.map((question, n) => {
    const view = answerViewOf(item.answers?.[n]);
    return {
      question,
      answer: view.text,
      attachments: view.attachments,
    };
  });
  const answeredLines = lines.filter((line) => line.answer !== '' || line.attachments.length > 0);
  const unansweredLines = lines.filter(
    (line) => line.answer === '' && line.attachments.length === 0,
  );

  if (answeredLines.length > 0) {
    const multi = answeredLines.length > 1;
    const hasExpandable = answeredLines.some(({ question }) => hasExpandableOriginal(question));
    const single = answeredLines[0];
    const receiptScopeId = item.id ?? item.requestId;
    const getReceiptMedia = () =>
      answeredLines.flatMap((line) =>
        line.attachments
          .filter((att) => mediaKindOf(att) !== null)
          .map((att) => ({ ...att, scopeId: receiptScopeId })),
      );

    return (
      <div
        data-testid="chief-question-receipt"
        data-request-id={item.requestId}
        data-status={item.status}
        data-variant="answer"
        className="flex flex-col items-end pe-1.5"
      >
        <MessageBubble
          side="owner"
          className={cn(
            'flex min-w-0 flex-col text-left',
            multi || unansweredLines.length > 0 ? 'gap-3 py-2.5' : 'gap-0.5 py-2',
            MESSAGE_COL_MAX_CLS,
          )}
        >
          {multi ? (
            <>
              <div className="flex items-center justify-between gap-4 text-caption text-content-secondary">
                <span className="tabular-nums">
                  {t('已回答 {n} 个问题', { n: answeredLines.length })}
                </span>
                {hasExpandable && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="question-receipt-toggle"
                    aria-expanded={open}
                    aria-controls={detailsId}
                    className="h-5 gap-0.5 px-1.5 font-normal text-content-secondary hover:bg-(--menu-hover) hover:text-foreground pointer-coarse:h-11"
                    onClick={() => setOpen((value) => !value)}
                  >
                    <span>{open ? t('收起原题') : t('查看原题')}</span>
                    <ChevronDown
                      aria-hidden="true"
                      className={cn(
                        'size-3.5 transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
                        open && 'rotate-180',
                      )}
                    />
                  </Button>
                )}
              </div>
              <div id={detailsId} className="flex min-w-0 flex-col gap-3">
                {answeredLines.map(({ question, answer, attachments }, n) => {
                  const header = question.header.trim();
                  const expandable = hasExpandableOriginal(question);
                  return (
                    <div key={n} className="flex min-w-0 flex-col gap-0.5">
                      <div
                        data-testid="chief-question-receipt-question"
                        title={question.question}
                        className="min-w-0 truncate text-caption text-content-secondary"
                      >
                        {header !== '' ? (
                          header
                        ) : (
                          <span className={cn('block min-w-0 truncate', INLINE_MD_CLS)}>
                            <ChatMarkdown text={question.question} inlineOnly />
                          </span>
                        )}
                      </div>
                      {answer !== '' && (
                        <div
                          data-testid="chief-question-receipt-answer"
                          className="min-w-0 text-ui leading-5.5 font-medium text-foreground wrap-anywhere"
                        >
                          {answer}
                        </div>
                      )}
                      {attachments.length > 0 && (
                        <div
                          data-testid="question-receipt-attachments"
                          className="mt-1.5 flex flex-wrap gap-1.5"
                        >
                          <MediaGalleryScope mode="fallback" getItems={getReceiptMedia}>
                            {attachments.map((att, ai) => (
                              <MediaItemScope key={`${att.key}#${ai}`} scopeId={receiptScopeId}>
                                <FileTile compact file={att} />
                              </MediaItemScope>
                            ))}
                          </MediaGalleryScope>
                        </div>
                      )}
                      {expandable && (
                        <Disclosure open={open}>
                          <div
                            data-testid="question-receipt-full-question"
                            className="mt-1 rounded-(--radius-control) bg-tonal px-2.5 py-1.5 text-caption text-content-secondary wrap-anywhere [&_.chat-md-block]:m-0 [&_p]:m-0"
                          >
                            <ChatMarkdown text={question.question} inlineOnly />
                          </div>
                        </Disclosure>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            single !== undefined && (
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex min-w-0 items-center justify-between gap-3 text-caption text-content-secondary">
                  <div
                    data-testid="chief-question-receipt-question"
                    title={single.question.question}
                    className="min-w-0 truncate"
                  >
                    {single.question.header.trim() !== '' ? (
                      single.question.header.trim()
                    ) : (
                      <span className={cn('block min-w-0 truncate', INLINE_MD_CLS)}>
                        <ChatMarkdown text={single.question.question} inlineOnly />
                      </span>
                    )}
                  </div>
                  {hasExpandable && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid="question-receipt-toggle"
                      aria-expanded={open}
                      aria-controls={detailsId}
                      className="h-5 flex-none gap-0.5 px-1.5 font-normal text-content-secondary hover:bg-(--menu-hover) hover:text-foreground pointer-coarse:h-11"
                      onClick={() => setOpen((value) => !value)}
                    >
                      <span>{open ? t('收起原题') : t('查看原题')}</span>
                      <ChevronDown
                        aria-hidden="true"
                        className={cn(
                          'size-3.5 transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
                          open && 'rotate-180',
                        )}
                      />
                    </Button>
                  )}
                </div>
                {single.answer !== '' && (
                  <div
                    data-testid="chief-question-receipt-answer"
                    className="min-w-0 text-ui leading-5.5 font-medium text-foreground wrap-anywhere"
                  >
                    {single.answer}
                  </div>
                )}
                {single.attachments.length > 0 && (
                  <div
                    data-testid="question-receipt-attachments"
                    className="mt-1.5 flex flex-wrap gap-1.5"
                  >
                    <MediaGalleryScope mode="fallback" getItems={getReceiptMedia}>
                      {single.attachments.map((att, ai) => (
                        <MediaItemScope key={`${att.key}#${ai}`} scopeId={receiptScopeId}>
                          <FileTile compact file={att} />
                        </MediaItemScope>
                      ))}
                    </MediaGalleryScope>
                  </div>
                )}
                {hasExpandable && (
                  <Disclosure open={open}>
                    <div
                      id={detailsId}
                      data-testid="question-receipt-full-question"
                      className="mt-1 rounded-(--radius-control) bg-tonal px-2.5 py-1.5 text-caption text-content-secondary wrap-anywhere [&_.chat-md-block]:m-0 [&_p]:m-0"
                    >
                      <ChatMarkdown text={single.question.question} inlineOnly />
                    </div>
                  </Disclosure>
                )}
              </div>
            )
          )}
          {unansweredLines.length > 0 && (
            <div
              data-testid="question-receipt-partial"
              className="border-t border-border-subtle pt-2 text-caption text-content-secondary"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {unanswered} · {t('另有 {n} 题未作答', { n: unansweredLines.length })}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="question-receipt-partial-toggle"
                  aria-expanded={partialOpen}
                  aria-controls={partialId}
                  className="h-5 gap-0.5 px-1.5 font-normal text-content-secondary hover:bg-(--menu-hover) hover:text-foreground pointer-coarse:h-11"
                  onClick={() => setPartialOpen((value) => !value)}
                >
                  <span>{partialOpen ? t('收起') : t('查看未答题')}</span>
                  <ChevronDown
                    aria-hidden="true"
                    className={cn(
                      'size-3.5 transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
                      partialOpen && 'rotate-180',
                    )}
                  />
                </Button>
              </div>
              <Disclosure open={partialOpen} contentClassName="pt-1.5">
                <ol
                  id={partialId}
                  className="m-0 flex list-decimal flex-col gap-1.5 ps-4 text-caption text-content-secondary"
                >
                  {unansweredLines.map(({ question }, n) => {
                    const header = question.header.trim();
                    return (
                      <li key={n} className="wrap-anywhere">
                        {header !== '' && (
                          <span className="me-1.5 font-medium text-foreground">{header}</span>
                        )}
                        <span className={INLINE_MD_CLS}>
                          <ChatMarkdown text={question.question} inlineOnly />
                        </span>
                      </li>
                    );
                  })}
                </ol>
              </Disclosure>
            </div>
          )}
        </MessageBubble>
      </div>
    );
  }

  const StatusIcon =
    item.status === 'cancelled' && item.cancelReason === AGENT_ASK_CLOSED_BY_MESSAGE_REASON
      ? CircleCheck
      : Ban;
  const multiUnanswered = lines.length > 1;
  const onlyQuestion = lines[0]?.question;
  const canExpand =
    multiUnanswered ||
    (onlyQuestion !== undefined &&
      (onlyQuestion.question.trim().length > 40 || onlyQuestion.question.includes('\n')));

  return (
    <div
      data-testid="chief-question-receipt"
      data-request-id={item.requestId}
      data-status={item.status}
      data-variant="cancelled"
      className="flex w-full min-w-0 flex-col"
    >
      <NoticeLine
        layout="separator"
        icon={null}
        contentClassName="inline-flex max-w-full min-w-0 items-center gap-1.5 text-left"
        label={
          multiUnanswered ? (
            <>
              <StatusIcon aria-hidden="true" className="size-4 flex-none text-content-secondary" />
              <span
                data-testid="chief-question-receipt-answer"
                className="flex-none text-ui text-content-secondary"
              >
                {unanswered}
              </span>
              <span aria-hidden className="flex-none text-content-faint">
                ·
              </span>
              <span
                data-testid="chief-question-receipt-question"
                className="min-w-0 truncate text-ui text-content-secondary"
              >
                {t('{n} 个提问未作答', { n: lines.length })}
              </span>
            </>
          ) : (
            onlyQuestion !== undefined && (
              <>
                <StatusIcon
                  aria-hidden="true"
                  className="size-4 flex-none text-content-secondary"
                />
                <span
                  data-testid="chief-question-receipt-answer"
                  className="flex-none text-ui text-content-secondary"
                >
                  {unanswered}
                </span>
                <span aria-hidden className="flex-none text-content-faint">
                  ·
                </span>
                <span
                  data-testid="chief-question-receipt-question"
                  title={onlyQuestion.question}
                  className={cn('min-w-0 truncate text-ui text-content-secondary', INLINE_MD_CLS)}
                >
                  <ChatMarkdown text={onlyQuestion.question} inlineOnly />
                </span>
              </>
            )
          )
        }
        actions={
          canExpand ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="question-receipt-toggle"
              aria-expanded={open}
              aria-controls={detailsId}
              className={NOTICE_ACTION_CLS}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? t('收起') : t('展开原题')}
            </Button>
          ) : undefined
        }
      />
      {canExpand && (
        <Disclosure open={open} contentClassName="pt-2">
          <div
            id={detailsId}
            data-testid="question-receipt-list"
            className="rounded-(--radius-card) bg-group px-3.5 py-3 text-left"
          >
            {multiUnanswered ? (
              <ol className="m-0 flex list-decimal flex-col gap-2 ps-5 text-ui text-content-secondary">
                {lines.map(({ question }, n) => {
                  const header = question.header.trim();
                  return (
                    <li key={n} className="wrap-anywhere">
                      {header !== '' && (
                        <span className="me-1.5 font-medium text-foreground">{header}</span>
                      )}
                      <span className={INLINE_MD_CLS}>
                        <ChatMarkdown text={question.question} inlineOnly />
                      </span>
                    </li>
                  );
                })}
              </ol>
            ) : (
              onlyQuestion !== undefined && (
                <div className="text-ui text-content-secondary wrap-anywhere [&_.chat-md-block]:m-0 [&_p]:m-0">
                  <ChatMarkdown text={onlyQuestion.question} inlineOnly />
                </div>
              )
            )}
          </div>
        </Disclosure>
      )}
    </div>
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
