import type { ApprovalDecision, AskUserAnswer } from '@cairn/shared';
import { useVirtualizer } from '@tanstack/react-virtual';
import { cn } from 'cn';
import { Ban, CircleCheck } from 'lucide-react';
import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ApprovalCard, ApprovalHistoryLine } from '../chief/approval-card.js';
import { approvalCardOf, approvalChoiceLabel } from '../chief/approval-card-model.js';
import { QuestionReceipt } from '../chief/question-answered-line.js';
import { QuestionCard } from '../chief/question-card.js';
import type { ChiefQuestionItem } from '../chief/question-item.js';
import { ThinkingRow } from '../components/chat/agent-rows.js';
import { BARE_MESSAGE_COL_MAX_CLS, MessageBubble } from '../components/chat/message-bubble.js';
import { NoticeLine } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { Message, MessageContent } from '../components/ui/message.js';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceLine,
  TraceTitle,
} from '../components/ui/trace.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import type {
  OarApprovalDisplay,
  OarQuestionDisplay,
  OarStreamBadgeStatus,
  OarStreamDisplayItem,
} from './stream-model.js';
import { coalesceStreamDisplayItems, settleStreamToolItems } from './stream-model.js';

export type OarStreamDisplayMode = 'coordinator' | 'worker';

/** Default cap on rendered rows; long streams keep the live tail. */
export const DEFAULT_STREAM_WINDOW_SIZE = 200;

export interface OarQuestionAnswerInput {
  requestId: string;
  answers: AskUserAnswer[];
  item: OarQuestionDisplay;
}

export interface OarQuestionCancelInput {
  requestId: string;
  item: OarQuestionDisplay;
}

export interface OarApprovalDecisionInput {
  requestId: string | null;
  decision: string | null;
  label: string;
  item: OarApprovalDisplay;
}

export interface OarStreamViewProps {
  items: readonly OarStreamDisplayItem[];
  displayMode?: OarStreamDisplayMode;
  className?: string;
  /** Terminal session state; a settled turn never keeps a tool on "正在调用". */
  streamStatus?: OarStreamBadgeStatus | null;
  /** Older history exists on the server and can be loaded backwards. */
  hasOlder?: boolean;
  /** A backward page request is in flight. */
  loadingOlder?: boolean;
  /**
   * At least one older page was loaded into `items`. Once that happens the
   * whole loaded history stays mounted so the prepended records are not
   * clipped off by the default live-tail window.
   */
  olderLoaded?: boolean;
  onLoadOlder?: (() => void) | undefined;
  /**
   * Maximum rows rendered from the live tail. Override in tests or callers
   * that need a different bound; `undefined` uses `DEFAULT_STREAM_WINDOW_SIZE`.
   */
  windowSize?: number;
  onQuestionAnswer?: ((input: OarQuestionAnswerInput) => void) | undefined;
  onQuestionCancel?: ((input: OarQuestionCancelInput) => void) | undefined;
  onApprovalDecision?: ((input: OarApprovalDecisionInput) => void) | undefined;
}

type UnknownObject = Record<string, unknown>;

type Status = 'pending' | 'answered' | 'cancelled';

interface NormalizedOption {
  label: string;
  description: string | null;
  recommended: boolean;
  decision: string | null;
}

interface NormalizedQuestion {
  header: string;
  question: string;
  options: NormalizedOption[];
  multiSelect: boolean;
}

interface NormalizedAnswer {
  header: string;
  choices: string[];
  text: string | null;
}

function isObject(value: unknown): value is UnknownObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeGet(object: UnknownObject, key: string): unknown {
  try {
    return object[key];
  } catch {
    return undefined;
  }
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function nonEmptyString(value: unknown): string | null {
  const text = stringValue(value);
  if (text === null) return null;
  const trimmed = text.trim();
  return trimmed === '' ? null : trimmed;
}

function numberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function booleanValue(value: unknown): boolean {
  return value === true;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(nonEmptyString).filter((part): part is string => part !== null);
}

function formatUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  if (typeof value === 'function' || typeof value === 'symbol') return String(value);
  const seen = new WeakSet<object>();
  try {
    const json = JSON.stringify(
      value,
      (_key, child: unknown) => {
        if (typeof child === 'bigint') return `${child}n`;
        if (typeof child === 'function' || typeof child === 'symbol') return String(child);
        if (typeof child === 'object' && child !== null) {
          if (seen.has(child)) return '[Circular]';
          seen.add(child);
        }
        return child;
      },
      2,
    );
    return json ?? String(value);
  } catch {
    try {
      return String(value);
    } catch {
      return '[unprintable]';
    }
  }
}

function durationText(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

function statusLabel(status: string | null, t: (key: string) => string): string | null {
  if (status === null) return null;
  if (status === 'running' || status === 'streaming') return t('正在运行');
  if (status === 'done') return t('已完成');
  if (status === 'failed') return t('失败');
  if (status === 'cancelled') return t('已取消');
  if (status === 'answered') return t('已回答');
  return status;
}

function normalizeQuestions(input: unknown): NormalizedQuestion[] | null {
  if (!isObject(input)) return null;
  const value = safeGet(input, 'questions');
  if (!Array.isArray(value)) return null;
  const questions: NormalizedQuestion[] = [];
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const question = stringValue(safeGet(entry, 'question')) ?? '';
    const optionsValue = safeGet(entry, 'options');
    const options = Array.isArray(optionsValue)
      ? optionsValue.flatMap((option): NormalizedOption[] => {
          if (!isObject(option)) return [];
          const label = nonEmptyString(safeGet(option, 'label'));
          if (label === null) return [];
          return [
            {
              label,
              description: nonEmptyString(safeGet(option, 'description')),
              recommended: booleanValue(safeGet(option, 'recommended')),
              decision: nonEmptyString(safeGet(option, 'decision')),
            },
          ];
        })
      : [];
    if (question.trim() === '' && options.length === 0) continue;
    questions.push({
      header: stringValue(safeGet(entry, 'header')) ?? '',
      question,
      options,
      multiSelect: booleanValue(safeGet(entry, 'multiSelect')),
    });
  }
  return questions;
}

function normalizeAnswers(input: unknown): NormalizedAnswer[] | null {
  if (!isObject(input)) return null;
  const value = safeGet(input, 'answers');
  if (!Array.isArray(value)) return null;
  return value.flatMap((entry): NormalizedAnswer[] => {
    if (typeof entry === 'string') {
      const text = nonEmptyString(entry);
      return text === null ? [] : [{ header: '', choices: [], text }];
    }
    if (!isObject(entry)) return [];
    const choices = stringArray(safeGet(entry, 'choices'));
    const text = nonEmptyString(safeGet(entry, 'text'));
    if (choices.length === 0 && text === null) return [];
    return [
      {
        header: stringValue(safeGet(entry, 'header')) ?? '',
        choices,
        text,
      },
    ];
  });
}

function approvalDecision(value: string | null): ApprovalDecision | undefined {
  return value === 'allow-once' || value === 'always' || value === 'refuse' ? value : undefined;
}

function chiefQuestions(questions: readonly NormalizedQuestion[]): ChiefQuestionItem['questions'] {
  return questions.map((question) => ({
    header: question.header,
    question: question.question,
    multiSelect: question.multiSelect,
    options: question.options.map((option) => ({
      label: option.label,
      ...(option.description === null ? {} : { description: option.description }),
      ...(option.recommended ? { recommended: true } : {}),
      ...(approvalDecision(option.decision) === undefined
        ? {}
        : { decision: approvalDecision(option.decision) }),
    })),
  }));
}

function chiefAnswers(answers: readonly NormalizedAnswer[] | null): ChiefQuestionItem['answers'] {
  if (answers === null) return null;
  return answers.map((answer) => ({
    header: answer.header,
    ...(answer.choices.length === 0 ? {} : { choices: answer.choices }),
    ...(answer.text === null ? {} : { text: answer.text }),
  }));
}

function stableRequestId(input: UnknownObject, prefix: string): string {
  const direct = nonEmptyString(safeGet(input, 'requestId'));
  if (direct !== null) return direct;
  const id = nonEmptyString(safeGet(input, 'id'));
  if (id !== null) return id;
  const globalSeq = numberValue(safeGet(input, 'globalSeq'));
  return globalSeq === null ? `${prefix}-missing-request` : `${prefix}-${globalSeq}`;
}

function statusOf(status: string | null, answers: readonly NormalizedAnswer[] | null): Status {
  if (status === 'cancelled') return 'cancelled';
  if (status === 'answered' || status === 'done' || (answers !== null && answers.length > 0)) {
    return 'answered';
  }
  return 'pending';
}

function chiefQuestionItem(
  input: unknown,
  prefix: 'question' | 'approval',
): { item: ChiefQuestionItem; questions: NormalizedQuestion[] } | null {
  if (!isObject(input)) return null;
  const questions = normalizeQuestions(input);
  if (questions === null || questions.length === 0) return null;
  const answers = normalizeAnswers(input);
  const status = statusOf(nonEmptyString(safeGet(input, 'status')), answers);
  if (status === 'answered' && (answers === null || answers.length === 0)) return null;
  const requestId = stableRequestId(input, prefix);
  return {
    questions,
    item: {
      kind: 'question',
      id: nonEmptyString(safeGet(input, 'id')) ?? requestId,
      requestId,
      status,
      questions: chiefQuestions(questions),
      answers: chiefAnswers(answers),
    },
  };
}

function DetailBlock({ label, value, testId }: { label: string; value: unknown; testId: string }) {
  if (value === undefined || value === null || value === '') return null;
  return (
    <div data-testid={testId} className="min-w-0">
      <div className="text-caption font-medium text-content-secondary">{label}</div>
      <pre
        translate="no"
        /* biome-ignore lint/a11y/noNoninteractiveTabindex: this block scrolls, so WCAG 2.1.1 needs a keyboard entry point (axe scrollable-region-focusable). */
        tabIndex={0}
        className="m-0 mt-1 max-h-80 overflow-auto rounded-md bg-card px-2.5 py-2 font-mono text-code leading-5 whitespace-pre-wrap wrap-anywhere text-content-secondary"
      >
        {formatUnknown(value)}
      </pre>
    </div>
  );
}

function InspectDisclosure({
  testId,
  title,
  description,
  defaultOpen,
  error = false,
  running = false,
  children,
}: {
  testId: string;
  title: ReactNode;
  description?: ReactNode;
  defaultOpen: boolean;
  error?: boolean;
  running?: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Trace data-testid={testId}>
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger
          data-testid={`${testId}-toggle`}
          aria-label={open ? t('收起') : t('展开')}
        >
          <TraceLine status={error ? 'error' : running ? 'running' : undefined}>
            <TraceTitle data-testid={`${testId}-title`}>{title}</TraceTitle>
            {description !== undefined && <TraceDescription>{description}</TraceDescription>}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="flex flex-col gap-2">
          {children}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

function UserRow({ input }: { input: unknown }) {
  if (!isObject(input)) return null;
  const markdown = stringValue(safeGet(input, 'markdown')) ?? stringValue(safeGet(input, 'text'));
  if (markdown === null) return null;
  return (
    <div data-testid="oar-stream-user" className="flex min-w-0 flex-col gap-1.5">
      <Message align="end">
        <MessageContent className={cn(BARE_MESSAGE_COL_MAX_CLS, 'flex-none items-end gap-0')}>
          <MessageBubble side="owner" className="max-w-full">
            <div className="[&>:first-child]:mt-0 [&>:last-child]:mb-0">
              <ChatMarkdown text={markdown} />
            </div>
          </MessageBubble>
        </MessageContent>
      </Message>
    </div>
  );
}

function AssistantRow({ input }: { input: unknown }) {
  if (!isObject(input)) return null;
  const markdown = stringValue(safeGet(input, 'markdown')) ?? stringValue(safeGet(input, 'text'));
  if (markdown === null) return null;
  return (
    <div data-testid="oar-stream-assistant" className="flex min-w-0 flex-col gap-1.5">
      <Message>
        <MessageContent className={cn(BARE_MESSAGE_COL_MAX_CLS, 'flex-none gap-0')}>
          <ChatMarkdown
            text={markdown}
            bubbles
            surface={(children, run) => (
              <MessageBubble side="coordinator" run={run} className="max-w-full">
                {children}
              </MessageBubble>
            )}
          />
        </MessageContent>
      </Message>
    </div>
  );
}

function ThinkingDisplayRow({
  input,
  displayMode,
}: {
  input: unknown;
  displayMode: OarStreamDisplayMode;
}) {
  if (!isObject(input)) return null;
  const text = stringValue(safeGet(input, 'text'));
  if (text === null) return null;
  return (
    <div data-testid="oar-stream-thinking" className="flex min-w-0 flex-col gap-1.5">
      <ThinkingRow text={text} defaultOpen={displayMode === 'worker'} />
    </div>
  );
}

function ToolRow({ input, displayMode }: { input: unknown; displayMode: OarStreamDisplayMode }) {
  const { t } = useI18n();
  if (!isObject(input)) return null;
  const name =
    nonEmptyString(safeGet(input, 'name')) ??
    nonEmptyString(safeGet(input, 'title')) ??
    t('未命名工具');
  const status = nonEmptyString(safeGet(input, 'status'));
  const failed = booleanValue(safeGet(input, 'isError')) || status === 'failed';
  const running = status === 'running' || status === 'streaming';
  const inputValue = safeGet(input, 'input');
  const outputValue = safeGet(input, 'output');
  const text = stringValue(safeGet(input, 'text')) ?? '';
  const payload = safeGet(input, 'payload');
  const durationMs =
    numberValue(safeGet(input, 'durationMs')) ??
    (isObject(payload) ? numberValue(safeGet(payload, 'durationMs')) : null);
  return (
    <InspectDisclosure
      testId="oar-stream-tool"
      defaultOpen={displayMode === 'worker'}
      error={failed}
      running={running}
      title={
        <span className="inline-flex min-w-0 items-baseline gap-1.5">
          <span>{t(running ? '正在调用' : '调用了')}</span>
          <span className="min-w-0 truncate font-medium text-foreground">{name}</span>
        </span>
      }
      description={statusLabel(status, t) ?? undefined}
    >
      <DetailBlock label={t('输入')} value={inputValue} testId="oar-stream-tool-input" />
      <DetailBlock label={t('输出')} value={outputValue} testId="oar-stream-tool-output" />
      {inputValue === undefined && outputValue === undefined && text !== '' && (
        <DetailBlock label={t('结果')} value={text} testId="oar-stream-tool-output" />
      )}
      {durationMs !== null && (
        <DetailBlock
          label={t('时长')}
          value={durationText(durationMs)}
          testId="oar-stream-tool-duration"
        />
      )}
    </InspectDisclosure>
  );
}

function QuestionRow({
  input,
  onAnswer,
  onCancel,
}: {
  input: unknown;
  onAnswer: OarStreamViewProps['onQuestionAnswer'];
  onCancel: OarStreamViewProps['onQuestionCancel'];
}) {
  const mapped = chiefQuestionItem(input, 'question');
  if (mapped === null) return null;
  const displayItem = input as OarQuestionDisplay;
  return (
    <div
      data-testid="oar-stream-question"
      className="flex w-reply-bubble max-w-full min-w-0 flex-col gap-1.5"
    >
      {mapped.item.status === 'pending' &&
      mapped.questions.length === 1 &&
      mapped.questions[0]?.options.length === 0 ? (
        <Message>
          <MessageContent className={cn(BARE_MESSAGE_COL_MAX_CLS, 'flex-none gap-0')}>
            <MessageBubble side="coordinator" className="max-w-full">
              <ChatMarkdown text={mapped.questions[0]?.question ?? ''} />
            </MessageBubble>
          </MessageContent>
        </Message>
      ) : mapped.item.status === 'pending' ? (
        <QuestionCard
          item={mapped.item}
          onAnswer={
            onAnswer === undefined
              ? undefined
              : (answer) => onAnswer({ ...answer, item: displayItem })
          }
          onCancel={
            onCancel === undefined
              ? undefined
              : (requestId) => onCancel({ requestId, item: displayItem })
          }
        />
      ) : (
        <QuestionReceipt item={mapped.item} releaseState={false} />
      )}
    </div>
  );
}

function approvalOutcome(
  input: UnknownObject,
  questions: readonly NormalizedQuestion[],
  answers: readonly NormalizedAnswer[] | null,
  t: (key: string) => string,
): { status: string; outcome: 'approved' | 'declined' | 'answered' | 'cancelled' } {
  const status = nonEmptyString(safeGet(input, 'status'));
  if (status === 'cancelled') return { status: t('已取消'), outcome: 'cancelled' };
  const decision = nonEmptyString(safeGet(input, 'decision'));
  const choice = answers?.[0]?.choices[0] ?? decision;
  const options = questions[0]?.options ?? [];
  const index =
    choice === null
      ? -1
      : options.findIndex((option) => option.decision === choice || option.label === choice);
  if (index === 0) return { status: t('已批准'), outcome: 'approved' };
  if (index > 0 && index === options.length - 1)
    return { status: t('已拒绝'), outcome: 'declined' };
  if (choice !== null) return { status: approvalChoiceLabel(choice, t), outcome: 'answered' };
  return { status: t('已回答'), outcome: 'answered' };
}

function ApprovalRow({
  input,
  onDecision,
}: {
  input: unknown;
  onDecision: OarStreamViewProps['onApprovalDecision'];
}) {
  const { t } = useI18n();
  if (!isObject(input)) return null;
  let questions = normalizeQuestions(input);
  if (questions !== null && questions.length === 0) {
    const question =
      nonEmptyString(safeGet(input, 'text')) ??
      nonEmptyString(safeGet(input, 'action')) ??
      nonEmptyString(safeGet(input, 'title'));
    if (question !== null) {
      questions = [
        {
          header: nonEmptyString(safeGet(input, 'title')) ?? '',
          question,
          options: [],
          multiSelect: false,
        },
      ];
    }
  }
  if (questions === null || questions.length === 0) {
    return null;
  }
  const answers = normalizeAnswers(input);
  const question = questions[0];
  if (question === undefined) return null;
  const card = approvalCardOf({ header: question.header, question: question.question }, t);
  const answered =
    nonEmptyString(safeGet(input, 'decision')) !== null || (answers !== null && answers.length > 0);
  const pending =
    !answered && statusOf(nonEmptyString(safeGet(input, 'status')), answers) === 'pending';
  const displayItem = input as unknown as OarApprovalDisplay;
  const requestId = nonEmptyString(safeGet(input, 'requestId'));
  return (
    <div
      data-testid="oar-stream-approval"
      className="flex w-reply-bubble max-w-full min-w-0 flex-col gap-1.5"
    >
      {pending ? (
        <ApprovalCard
          card={card}
          testId="oar-approval-card"
          disabled={onDecision === undefined}
          actions={question.options.map((option, index) => ({
            label: approvalChoiceLabel(option.label, t),
            testId: `oar-approval-option-${index}`,
            onClick: () =>
              onDecision?.({
                requestId,
                decision: option.decision,
                label: option.label,
                item: displayItem,
              }),
          }))}
        />
      ) : (
        <ApprovalHistory input={input} card={card} questions={questions} answers={answers} />
      )}
    </div>
  );
}

function ApprovalHistory({
  input,
  card,
  questions,
  answers,
}: {
  input: UnknownObject;
  card: ReturnType<typeof approvalCardOf>;
  questions: readonly NormalizedQuestion[];
  answers: readonly NormalizedAnswer[] | null;
}) {
  const { t } = useI18n();
  const outcome = approvalOutcome(input, questions, answers, t);
  const Icon =
    outcome.outcome === 'declined' || outcome.outcome === 'cancelled' ? Ban : CircleCheck;
  return (
    <ApprovalHistoryLine
      card={card}
      status={outcome.status}
      outcome={outcome.outcome}
      icon={<Icon strokeWidth={1.75} className="size-4 text-content-secondary" />}
      testId="oar-approval-history"
    />
  );
}

function ErrorRow({ input }: { input: unknown }) {
  const { t } = useI18n();
  if (!isObject(input)) return null;
  const text = stringValue(safeGet(input, 'text')) ?? '';
  const code = nonEmptyString(safeGet(input, 'code'));
  const payloadText = formatUnknown(safeGet(input, 'payload'));
  const raw = [text, payloadText].filter((part) => part.trim() !== '').join('\n\n');
  if (text.trim() === '' && code === null) {
    return null;
  }
  return (
    <div data-testid="oar-stream-error" className="flex min-w-0 flex-col gap-1.5">
      <NoticeLine
        layout="separator"
        tone="danger"
        label={t('未完成')}
        detail={{
          lines: code === null ? [] : [`code: ${code}`],
          raw: raw === '' ? (code ?? '') : raw,
        }}
        detailTestId="oar-stream-error-raw"
      />
    </div>
  );
}

export function OarStreamItemView({
  item,
  displayMode = 'coordinator',
  onQuestionAnswer,
  onQuestionCancel,
  onApprovalDecision,
}: {
  item: OarStreamDisplayItem;
  displayMode?: OarStreamDisplayMode;
  onQuestionAnswer?: OarStreamViewProps['onQuestionAnswer'];
  onQuestionCancel?: OarStreamViewProps['onQuestionCancel'];
  onApprovalDecision?: OarStreamViewProps['onApprovalDecision'];
}) {
  const object = isObject(item) ? item : null;
  const kind = object === null ? null : stringValue(safeGet(object, 'kind'));
  switch (kind) {
    case 'user':
      return <UserRow input={item} />;
    case 'assistant':
      return <AssistantRow input={item} />;
    case 'thinking':
      return <ThinkingDisplayRow input={item} displayMode={displayMode} />;
    case 'tool':
      return <ToolRow input={item} displayMode={displayMode} />;
    case 'question':
      return <QuestionRow input={item} onAnswer={onQuestionAnswer} onCancel={onQuestionCancel} />;
    case 'approval':
      return <ApprovalRow input={item} onDecision={onApprovalDecision} />;
    case 'error':
      return <ErrorRow input={item} />;
    // Usage, lifecycle and raw engineering records belong to RunTrace; they
    // never become conversation rows.
    case 'usage':
    case 'lifecycle':
    case 'raw':
      return null;
    default:
      return null;
  }
}

interface StreamRow {
  item: OarStreamDisplayItem;
  index: number;
}

type StreamEntry =
  | { kind: 'row'; row: StreamRow }
  | { kind: 'steps'; rows: StreamRow[]; firstIndex: number };

function isConversationItem(item: OarStreamDisplayItem): boolean {
  if (!isObject(item)) return false;
  const kind = stringValue(safeGet(item, 'kind'));
  return kind !== 'lifecycle' && kind !== 'raw';
}

function isStepItem(item: OarStreamDisplayItem): boolean {
  if (!isObject(item)) return false;
  const kind = stringValue(safeGet(item, 'kind'));
  return kind === 'thinking' || kind === 'tool';
}

function stepLabel(item: OarStreamDisplayItem, t: TFunc): string | null {
  if (!isObject(item)) return null;
  if (stringValue(safeGet(item, 'kind')) === 'thinking') return t('正在思考');
  const name = nonEmptyString(safeGet(item, 'name')) ?? nonEmptyString(safeGet(item, 'title'));
  if (name === null) return null;
  const status = nonEmptyString(safeGet(item, 'status'));
  const running = status === 'running' || status === 'streaming';
  return `${t(running ? '正在调用' : '调用了')} ${name}`;
}

/** Consecutive tool/thinking work folds into one L1 row; each step opens on demand. */
function StepGroupRow({
  rows,
  displayMode,
}: {
  rows: readonly StreamRow[];
  displayMode: OarStreamDisplayMode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const first = rows[0];
  if (first === undefined) return null;
  const activeStep = rows.find((row) => {
    if (!isObject(row.item)) return false;
    const status = nonEmptyString(safeGet(row.item, 'status'));
    return status === 'running' || status === 'streaming';
  });
  const summaryStep = activeStep ?? rows[rows.length - 1];
  const description =
    summaryStep === undefined ? undefined : (stepLabel(summaryStep.item, t) ?? undefined);
  return (
    <Trace data-testid="oar-stream-steps" data-step-count={rows.length}>
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger
          data-testid="oar-stream-steps-toggle"
          aria-label={open ? t('收起') : t('展开')}
        >
          <TraceLine status={activeStep !== undefined ? 'running' : undefined}>
            <TraceTitle data-testid="oar-stream-steps-title">
              {t('已执行 {n} 步', { n: rows.length })}
            </TraceTitle>
            {description !== undefined && <TraceDescription>{description}</TraceDescription>}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="flex flex-col gap-3">
          {rows.map((row) => (
            <OarStreamItemView
              key={keyOf(row.item, row.index)}
              item={row.item}
              displayMode={displayMode}
            />
          ))}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

function groupStreamRows(rows: readonly StreamRow[], collapse: boolean): StreamEntry[] {
  if (!collapse) return rows.map((row) => ({ kind: 'row', row }));
  const entries: StreamEntry[] = [];
  for (const row of rows) {
    const previous = entries[entries.length - 1];
    if (isStepItem(row.item)) {
      if (previous?.kind === 'steps') {
        previous.rows.push(row);
      } else {
        entries.push({ kind: 'steps', rows: [row], firstIndex: row.index });
      }
      continue;
    }
    entries.push({ kind: 'row', row });
  }
  return entries;
}

function keyOf(item: unknown, index: number): string {
  if (!isObject(item)) return `entry-${index}`;
  const id = nonEmptyString(safeGet(item, 'id'));
  const globalSeq = numberValue(safeGet(item, 'globalSeq'));
  return `${id ?? 'entry'}-${globalSeq ?? 'seq'}-${index}`;
}

function streamWindowSize(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_STREAM_WINDOW_SIZE;
  }
  return Math.floor(value);
}

function findScrollContainer(node: HTMLElement | null): HTMLElement | null {
  let current = node?.parentElement ?? null;
  while (current !== null) {
    const { overflowY } = getComputedStyle(current);
    if (overflowY === 'auto' || overflowY === 'scroll') return current;
    current = current.parentElement;
  }
  return null;
}

function entryKeyOf(entry: StreamEntry): string {
  return entry.kind === 'steps'
    ? `steps-${entry.firstIndex}`
    : keyOf(entry.row.item, entry.row.index);
}

function entryIndexOf(entry: StreamEntry): number {
  return entry.kind === 'steps' ? entry.firstIndex : entry.row.index;
}

function VirtualizedOarEntries({
  entries,
  displayMode,
  scrollElement,
  onQuestionAnswer,
  onQuestionCancel,
  onApprovalDecision,
}: {
  entries: readonly StreamEntry[];
  displayMode: OarStreamDisplayMode;
  scrollElement: HTMLElement;
  onQuestionAnswer?: OarStreamViewProps['onQuestionAnswer'];
  onQuestionCancel?: OarStreamViewProps['onQuestionCancel'];
  onApprovalDecision?: OarStreamViewProps['onApprovalDecision'];
}) {
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollElement,
    estimateSize: () => 96,
    getItemKey: (index) => {
      const entry = entries[index];
      return entry === undefined ? index : entryKeyOf(entry);
    },
    overscan: 6,
    gap: displayMode === 'worker' ? 8 : 16,
  });

  return (
    <div
      data-testid="oar-stream-virtual-list"
      className="relative w-full min-w-0"
      style={{ height: virtualizer.getTotalSize() }}
    >
      {virtualizer.getVirtualItems().map((virtualItem) => {
        const entry = entries[virtualItem.index];
        if (entry === undefined) return null;
        return (
          <div
            key={virtualItem.key}
            data-index={virtualItem.index}
            data-oar-index={entryIndexOf(entry)}
            ref={virtualizer.measureElement}
            className="absolute top-0 left-0 w-full min-w-0"
            style={{ transform: `translateY(${virtualItem.start}px)` }}
          >
            {entry.kind === 'steps' ? (
              <StepGroupRow rows={entry.rows} displayMode={displayMode} />
            ) : (
              <OarStreamItemView
                item={entry.row.item}
                displayMode={displayMode}
                onQuestionAnswer={onQuestionAnswer}
                onQuestionCancel={onQuestionCancel}
                onApprovalDecision={onApprovalDecision}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function OarStreamView({
  items,
  displayMode = 'coordinator',
  className,
  streamStatus = null,
  hasOlder = false,
  loadingOlder = false,
  olderLoaded = false,
  onLoadOlder,
  windowSize,
  onQuestionAnswer,
  onQuestionCancel,
  onApprovalDecision,
}: OarStreamViewProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
  const updateScrollElement = useCallback(() => {
    const found = findScrollContainer(rootRef.current);
    setScrollElement((prev) => (prev === found ? prev : found));
  }, []);
  useLayoutEffect(() => {
    updateScrollElement();
  }, [updateScrollElement]);

  const rawList = Array.isArray(items) ? items : [];
  // Streaming chunks become one bubble per turn before the window is applied,
  // so a multi-delta reply never renders as several tiny bubbles and never
  // loses its head to the live-tail slice.
  const list = settleStreamToolItems(coalesceStreamDisplayItems(rawList), streamStatus);
  const limit = streamWindowSize(windowSize);
  // Keep the initial render bounded to the newest rows so a long stream never
  // builds every row. Once the user pages older history in, keep the whole
  // loaded history mounted; slicing the tail again would drop the records that
  // were just prepended above it.
  const start = olderLoaded || list.length <= limit ? 0 : list.length - limit;
  const visible = start === 0 ? list : list.slice(start);
  const showOlder = hasOlder || loadingOlder;
  const entries = groupStreamRows(
    visible.flatMap((item, offset) => {
      const index = start + offset;
      return isConversationItem(item) ? [{ item, index }] : [];
    }),
    displayMode === 'worker',
  );
  return (
    <div
      ref={rootRef}
      data-testid="oar-stream-view"
      data-display-mode={displayMode}
      className={cn(
        'flex min-w-0 flex-col',
        displayMode === 'worker' ? 'gap-2' : 'gap-4',
        className,
      )}
    >
      {showOlder ? (
        <div data-testid="oar-stream-older" className="flex justify-center">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="oar-stream-load-older"
            disabled={loadingOlder || onLoadOlder === undefined}
            onClick={onLoadOlder}
          >
            {loadingOlder ? t('正在加载更早的记录') : t('加载更早')}
          </Button>
        </div>
      ) : null}
      {scrollElement !== null ? (
        <VirtualizedOarEntries
          entries={entries}
          displayMode={displayMode}
          scrollElement={scrollElement}
          onQuestionAnswer={onQuestionAnswer}
          onQuestionCancel={onQuestionCancel}
          onApprovalDecision={onApprovalDecision}
        />
      ) : (
        entries.map((entry) => (
          <div key={entryKeyOf(entry)} data-oar-index={entryIndexOf(entry)} className="min-w-0">
            {entry.kind === 'steps' ? (
              <StepGroupRow rows={entry.rows} displayMode={displayMode} />
            ) : (
              <OarStreamItemView
                item={entry.row.item}
                displayMode={displayMode}
                onQuestionAnswer={onQuestionAnswer}
                onQuestionCancel={onQuestionCancel}
                onApprovalDecision={onApprovalDecision}
              />
            )}
          </div>
        ))
      )}
    </div>
  );
}
