import { groupToolActivity, toolGroupSummary, type ViewPart } from '@botiverse/oar/observe';
import { type ApprovalDecision, type AskUserAnswer, askUserCancelKindSchema } from '@cairn/shared';
import { cn } from 'cn';
import { Ban, CircleCheck } from 'lucide-react';
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  extractMarkdownListMedia,
  MediaGalleryScope,
  MediaItemScope,
} from '../board/artifact/media-gallery.js';
import { ThinkingRow } from '../components/chat/agent-rows.js';
import { BARE_MESSAGE_COL_MAX_CLS, MessageBubble } from '../components/chat/message-bubble.js';
import { NoticeLine } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { Message, MessageContent } from '../components/ui/message.js';
import { ShimmerText } from '../components/ui/shimmer-text.js';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceLine,
  TraceTitle,
} from '../components/ui/trace.js';
import { ApprovalCard, ApprovalHistoryLine } from '../coordinator/approval-card.js';
import { approvalCardOf, approvalChoiceLabel } from '../coordinator/approval-card-model.js';
import { QuestionReceipt } from '../coordinator/question-answered-line.js';
import { QuestionCard } from '../coordinator/question-card.js';
import type { ChiefQuestionItem } from '../coordinator/question-item.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { resolveLatestInlineHtml } from '../detail/inline-html-policy.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { uploadMessageAttachments } from '../overlay/attachment-paste.js';
import { readOarSessionRecord } from './api.js';
import type {
  OarApprovalDisplay,
  OarDisplayAnswer,
  OarDisplayQuestion,
  OarQuestionDisplay,
  OarStepTraceState,
  OarStreamBadgeStatus,
  OarStreamDisplayItem,
} from './stream-model.js';
import {
  answersOf,
  classifyStreamTool,
  coalesceStreamDisplayItems,
  displayItemOfStreamRecord,
  isObject,
  nonEmptyString,
  questionsOf,
  safeGet,
  settleStreamToolItems,
  stepTraceStateOf,
  streamToolRuntimeOf,
} from './stream-model.js';
import { systemInputLabel } from './system-input-label.js';
import { VirtuosoStream } from './virtuoso-stream.js';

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

const stringValue = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const numberValue = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function formatUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value !== 'object' || value === null) return String(value);
  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(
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
      ) ?? String(value)
    );
  } catch {
    try {
      return String(value);
    } catch {
      return '[unprintable]';
    }
  }
}

function durationText(ms: number): string {
  return ms < 1000
    ? `${Math.max(0, Math.round(ms))} ms`
    : `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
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

function approvalDecision(value: string | null): ApprovalDecision | undefined {
  return value === 'allow-once' || value === 'always' || value === 'refuse' ? value : undefined;
}

function statusOf(status: string | null, answers: readonly OarDisplayAnswer[] | null): Status {
  if (status === 'cancelled') return 'cancelled';
  if (status === 'answered' || status === 'done' || (answers !== null && answers.length > 0)) {
    return 'answered';
  }
  return 'pending';
}

function chiefQuestionItem(
  input: unknown,
  prefix: 'question' | 'approval',
): { item: ChiefQuestionItem; questions: OarDisplayQuestion[] } | null {
  if (!isObject(input)) return null;
  const questions = questionsOf(input);
  if (questions.length === 0) return null;
  const answers = answersOf(input);
  const status = statusOf(nonEmptyString(safeGet(input, 'status')), answers);
  if (status === 'answered' && (answers === null || answers.length === 0)) return null;
  const payload = safeGet(input, 'payload');
  const payloadObject = isObject(payload) ? payload : null;
  const cancelReason =
    nonEmptyString(safeGet(input, 'cancelReason')) ??
    nonEmptyString(safeGet(input, 'cancel_reason')) ??
    (payloadObject === null
      ? null
      : (nonEmptyString(safeGet(payloadObject, 'cancelReason')) ??
        nonEmptyString(safeGet(payloadObject, 'cancel_reason'))));
  const rawCancelKind =
    nonEmptyString(safeGet(input, 'cancelKind')) ??
    nonEmptyString(safeGet(input, 'cancel_kind')) ??
    (payloadObject === null
      ? null
      : (nonEmptyString(safeGet(payloadObject, 'cancelKind')) ??
        nonEmptyString(safeGet(payloadObject, 'cancel_kind'))));
  const parsedCancelKind = askUserCancelKindSchema.safeParse(rawCancelKind);
  const globalSeq = numberValue(safeGet(input, 'globalSeq'));
  const requestId =
    nonEmptyString(safeGet(input, 'requestId')) ??
    nonEmptyString(safeGet(input, 'id')) ??
    (globalSeq === null ? `${prefix}-missing-request` : `${prefix}-${globalSeq}`);
  return {
    questions,
    item: {
      kind: 'question',
      id: nonEmptyString(safeGet(input, 'id')) ?? requestId,
      requestId,
      status,
      ...(parsedCancelKind.success ? { cancelKind: parsedCancelKind.data } : {}),
      ...(cancelReason !== null ? { cancelReason } : {}),
      questions: questions.map((question) => ({
        header: question.header ?? '',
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
      })),
      answers:
        answers === null
          ? null
          : answers.map((answer) => ({
              header: answer.header ?? '',
              ...(answer.choices.length === 0 ? {} : { choices: answer.choices }),
              ...(answer.text === null ? {} : { text: answer.text }),
              ...(answer.attachments === undefined || answer.attachments.length === 0
                ? {}
                : { attachments: [...answer.attachments] }),
            })),
    },
  };
}

const DETAIL_PREVIEW_MAX_CHARS = 12_000;
const STEP_TRACE_PAGE_SIZE = 50;

const DetailBlock = memo(function DetailBlock({
  label,
  value,
  testId,
}: {
  label: string;
  value: unknown;
  testId: string;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const hasValue = value !== undefined && value !== null && value !== '';
  const formatted = useMemo(() => (hasValue ? formatUnknown(value) : ''), [hasValue, value]);
  if (!hasValue) return null;
  const clipped = !expanded && formatted.length > DETAIL_PREVIEW_MAX_CHARS;
  const shown = clipped ? `${formatted.slice(0, DETAIL_PREVIEW_MAX_CHARS)}…` : formatted;
  return (
    <div data-testid={testId} className="min-w-0">
      <div className="text-caption font-medium text-content-secondary">{label}</div>
      <pre
        translate="no"
        /* biome-ignore lint/a11y/noNoninteractiveTabindex: this block scrolls, so WCAG 2.1.1 needs a keyboard entry point (axe scrollable-region-focusable). */
        tabIndex={0}
        className="m-0 mt-1 max-h-80 overflow-auto rounded-(--radius-control) bg-card px-2.5 py-2 font-mono text-code leading-5 whitespace-pre-wrap wrap-anywhere text-content-secondary"
      >
        {shown}
      </pre>
      {clipped && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid={`${testId}-expand`}
          onClick={() => setExpanded(true)}
          className="mt-1 h-7 px-2 text-caption text-content-secondary hover:text-foreground"
        >
          {t('展开全部（共 {n} 字符）', { n: formatted.length })}
        </Button>
      )}
    </div>
  );
});

function InspectDisclosure({
  testId,
  title,
  description,
  error = false,
  running = false,
  toolKind,
  actionLabel,
  onOpenChange,
  renderContent,
  children,
}: {
  testId: string;
  title: ReactNode;
  description?: ReactNode;
  error?: boolean;
  running?: boolean;
  toolKind?: string;
  actionLabel?: string;
  onOpenChange?: ((open: boolean) => void) | undefined;
  renderContent?: (() => ReactNode) | undefined;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  return (
    <Trace data-testid={testId} data-tool-kind={toolKind} data-action-label={actionLabel}>
      <TraceCollapsible open={open} onOpenChange={handleOpenChange}>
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
          {open ? (renderContent !== undefined ? renderContent() : children) : null}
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

function SystemInputRow({ input }: { input: unknown }) {
  const { t } = useI18n();
  if (!isObject(input)) return null;
  const source = stringValue(safeGet(input, 'source'));
  const text = stringValue(safeGet(input, 'text')) ?? '';
  return (
    <div data-testid="oar-stream-system-input" className="flex min-w-0 flex-col gap-1.5">
      <NoticeLine
        layout="separator"
        label={t(systemInputLabel(source))}
        detail={{ lines: [], raw: text }}
      />
    </div>
  );
}

const ASSISTANT_SURFACE = (
  children: ReactNode,
  run: Parameters<NonNullable<Parameters<typeof ChatMarkdown>[0]['surface']>>[1],
) => (
  <MessageBubble side="coordinator" run={run} className="max-w-full">
    {children}
  </MessageBubble>
);

function AssistantRow({
  input,
  inlineHtmlKey,
}: {
  input: unknown;
  inlineHtmlKey?: string | undefined;
}) {
  if (!isObject(input)) return null;
  const markdown = stringValue(safeGet(input, 'markdown')) ?? stringValue(safeGet(input, 'text'));
  if (markdown === null) return null;
  return (
    <div data-testid="oar-stream-assistant" className="flex min-w-0 flex-col gap-1.5">
      <Message>
        <MessageContent
          className={cn(
            BARE_MESSAGE_COL_MAX_CLS,
            'flex-none gap-0 has-[[data-full-width=true]]:w-full',
          )}
        >
          <ChatMarkdown
            text={markdown}
            bubbles
            surface={ASSISTANT_SURFACE}
            inlineHtmlKey={inlineHtmlKey}
          />
        </MessageContent>
      </Message>
    </div>
  );
}

const ThinkingDisplayRow = memo(function ThinkingDisplayRow({ input }: { input: unknown }) {
  if (!isObject(input)) return null;
  const text = stringValue(safeGet(input, 'text'));
  if (text === null) return null;
  return (
    <div data-testid="oar-stream-thinking" className="flex min-w-0 flex-col gap-1.5">
      <ThinkingRow text={text} />
    </div>
  );
});

interface FullToolDetailState {
  status: 'idle' | 'loading' | 'loaded' | 'error';
  input?: unknown;
  output?: unknown;
  text?: string;
}

function truncatedSeqsOf(input: UnknownObject): readonly number[] {
  const raw = safeGet(input, 'truncatedSeqs');
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (seq): seq is number => typeof seq === 'number' && Number.isInteger(seq) && seq > 0,
  );
}

const ToolRow = memo(function ToolRow({ input }: { input: unknown }) {
  const { t } = useI18n();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const obj = isObject(input) ? input : null;
  const rawName = obj === null ? null : nonEmptyString(safeGet(obj, 'name'));
  const rawTitle = obj === null ? null : nonEmptyString(safeGet(obj, 'title'));
  const status = obj === null ? null : nonEmptyString(safeGet(obj, 'status'));
  const failed = obj !== null && (safeGet(obj, 'isError') === true || status === 'failed');
  const running = status === 'running' || status === 'streaming';
  const inputValue = obj === null ? undefined : safeGet(obj, 'input');
  const outputValue = obj === null ? undefined : safeGet(obj, 'output');
  const text = obj === null ? '' : (stringValue(safeGet(obj, 'text')) ?? '');
  const payload = obj === null ? undefined : safeGet(obj, 'payload');
  const sessionId = obj === null ? null : nonEmptyString(safeGet(obj, 'sessionId'));
  const truncatedSeqs = useMemo(() => (obj === null ? [] : truncatedSeqsOf(obj)), [obj]);
  const [fullDetail, setFullDetail] = useState<FullToolDetailState>({ status: 'idle' });
  const loadFullDetail = useCallback(() => {
    if (sessionId === null || truncatedSeqs.length === 0) return;
    setFullDetail((prev) => (prev.status === 'loading' ? prev : { status: 'loading' }));
    void Promise.all(truncatedSeqs.map((seq) => readOarSessionRecord(sessionId, seq)))
      .then((records) => {
        if (!mountedRef.current) return;
        let nextInput: unknown;
        let nextOutput: unknown;
        let nextText: string | undefined;
        for (const rec of records) {
          const item = displayItemOfStreamRecord(rec);
          if (item.kind !== 'tool') continue;
          if (item.input !== undefined) nextInput = item.input;
          if (item.output !== undefined) nextOutput = item.output;
          if (item.text !== '') nextText = item.text;
        }
        setFullDetail({
          status: 'loaded',
          ...(nextInput !== undefined ? { input: nextInput } : {}),
          ...(nextOutput !== undefined ? { output: nextOutput } : {}),
          ...(nextText !== undefined ? { text: nextText } : {}),
        });
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setFullDetail({ status: 'error' });
      });
  }, [sessionId, truncatedSeqs]);
  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && truncatedSeqs.length > 0 && fullDetail.status === 'idle') {
        loadFullDetail();
      }
    },
    [fullDetail.status, loadFullDetail, truncatedSeqs.length],
  );
  const classified = useMemo(
    () =>
      classifyStreamTool({
        name: rawName,
        title: rawTitle,
        input: inputValue,
        status,
        isError: failed,
        payload,
      }),
    [rawName, rawTitle, inputValue, status, failed, payload],
  );
  if (obj === null) return null;
  const name = rawName ?? rawTitle ?? t('未命名工具');
  const durationMs =
    numberValue(safeGet(obj, 'durationMs')) ??
    (isObject(payload) ? numberValue(safeGet(payload, 'durationMs')) : null);
  const shownInput =
    fullDetail.status === 'loaded' && fullDetail.input !== undefined
      ? fullDetail.input
      : inputValue;
  const shownOutput =
    fullDetail.status === 'loaded' && fullDetail.output !== undefined
      ? fullDetail.output
      : outputValue;
  const shownText =
    fullDetail.status === 'loaded' && fullDetail.text !== undefined ? fullDetail.text : text;
  return (
    <InspectDisclosure
      testId="oar-stream-tool"
      error={failed}
      running={running}
      toolKind={classified.action.kind}
      actionLabel={classified.label}
      onOpenChange={handleOpenChange}
      title={
        <span className="inline-flex min-w-0 items-baseline gap-1.5">
          <ShimmerText active={running}>{t(running ? '正在调用' : '调用了')}</ShimmerText>
          <span className="min-w-0 truncate font-medium text-foreground">{name}</span>
        </span>
      }
      description={statusLabel(status, t) ?? undefined}
      renderContent={() => (
        <>
          <DetailBlock label={t('输入')} value={shownInput} testId="oar-stream-tool-input" />
          <DetailBlock label={t('输出')} value={shownOutput} testId="oar-stream-tool-output" />
          {shownInput === undefined && shownOutput === undefined && shownText !== '' && (
            <DetailBlock label={t('结果')} value={shownText} testId="oar-stream-tool-output" />
          )}
          {fullDetail.status === 'loading' && (
            <div
              data-testid="oar-stream-tool-loading-full"
              className="text-caption text-content-secondary"
            >
              {t('正在加载完整内容…')}
            </div>
          )}
          {fullDetail.status === 'error' && truncatedSeqs.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="oar-stream-tool-load-full"
              onClick={loadFullDetail}
              className="h-7 w-fit px-2 text-caption text-content-secondary hover:text-foreground"
            >
              {t('加载完整内容')}
            </Button>
          )}
          {durationMs !== null && (
            <DetailBlock
              label={t('时长')}
              value={durationText(durationMs)}
              testId="oar-stream-tool-duration"
            />
          )}
        </>
      )}
    />
  );
});

function QuestionRow({
  input,
  onAnswer,
  onCancel,
}: {
  input: unknown;
  onAnswer: OarStreamViewProps['onQuestionAnswer'];
  onCancel: OarStreamViewProps['onQuestionCancel'];
}) {
  const { t } = useI18n();
  const mapped = chiefQuestionItem(input, 'question');
  const requestId = mapped?.item.requestId ?? '';
  const status = mapped?.item.status ?? null;
  const slotRef = useRef<HTMLDivElement | null>(null);
  const pendingHeightRef = useRef(0);
  const wasPendingRef = useRef(false);
  const prevRequestIdRef = useRef(requestId);
  const [lockedSlotHeight, setLockedSlotHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (prevRequestIdRef.current !== requestId) {
      prevRequestIdRef.current = requestId;
      pendingHeightRef.current = 0;
      wasPendingRef.current = false;
      setLockedSlotHeight(null);
    }
    if (status === 'pending') {
      wasPendingRef.current = true;
      const node = slotRef.current;
      const measure = () => {
        if (node === null) return;
        const h = Math.ceil(node.getBoundingClientRect().height);
        if (h > 0) pendingHeightRef.current = Math.max(pendingHeightRef.current, h);
      };
      measure();
      if (lockedSlotHeight !== null) setLockedSlotHeight(null);
      if (node !== null && typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(measure);
        observer.observe(node);
        return () => observer.disconnect();
      }
      return undefined;
    }
    if (
      status !== null &&
      wasPendingRef.current &&
      lockedSlotHeight === null &&
      pendingHeightRef.current > 0
    ) {
      setLockedSlotHeight(pendingHeightRef.current);
    }
    return undefined;
  }, [requestId, status, lockedSlotHeight]);
  if (mapped === null) return null;
  const displayItem = input as OarQuestionDisplay;
  return (
    <div
      ref={slotRef}
      data-testid="oar-stream-question"
      data-slot="question-transition-slot"
      style={lockedSlotHeight !== null ? { minHeight: `${lockedSlotHeight}px` } : undefined}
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
          onAttach={
            onAnswer === undefined ? undefined : (files) => uploadMessageAttachments(files, t)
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
  questions: readonly OarDisplayQuestion[],
  answers: readonly OarDisplayAnswer[] | null,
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
  let questions = questionsOf(input);
  if (questions.length === 0) {
    const question =
      nonEmptyString(safeGet(input, 'text')) ??
      nonEmptyString(safeGet(input, 'action')) ??
      nonEmptyString(safeGet(input, 'title'));
    if (question !== null) {
      questions = [
        {
          header: nonEmptyString(safeGet(input, 'title')),
          question,
          options: [],
          multiSelect: false,
        },
      ];
    }
  }
  if (questions.length === 0) return null;
  const answers = answersOf(input);
  const question = questions[0];
  if (question === undefined) return null;
  const card = approvalCardOf({ header: question.header ?? '', question: question.question }, t);
  const answered =
    nonEmptyString(safeGet(input, 'decision')) !== null || (answers !== null && answers.length > 0);
  const pending =
    !answered && statusOf(nonEmptyString(safeGet(input, 'status')), answers) === 'pending';
  const displayItem = input as unknown as OarApprovalDisplay;
  const requestId = nonEmptyString(safeGet(input, 'requestId'));
  const outcome = approvalOutcome(input, questions, answers, t);
  const Icon =
    outcome.outcome === 'declined' || outcome.outcome === 'cancelled' ? Ban : CircleCheck;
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
        <ApprovalHistoryLine
          card={card}
          status={outcome.status}
          outcome={outcome.outcome}
          icon={<Icon strokeWidth={1.75} className="size-4 text-content-secondary" />}
          testId="oar-approval-history"
        />
      )}
    </div>
  );
}

function ErrorRow({ input }: { input: unknown }) {
  const { t } = useI18n();
  if (!isObject(input)) return null;
  const text = stringValue(safeGet(input, 'text')) ?? '';
  const code = nonEmptyString(safeGet(input, 'code'));
  const payloadText = formatUnknown(safeGet(input, 'payload'));
  const raw = [text, payloadText].filter((part) => part.trim() !== '').join('\n\n');
  if (text.trim() === '' && code === null) return null;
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

export const OarStreamItemView = memo(function OarStreamItemView({
  item,
  inlineHtmlKey,
  onQuestionAnswer,
  onQuestionCancel,
  onApprovalDecision,
}: {
  item: OarStreamDisplayItem;
  inlineHtmlKey?: string | undefined;
  onQuestionAnswer?: OarStreamViewProps['onQuestionAnswer'];
  onQuestionCancel?: OarStreamViewProps['onQuestionCancel'];
  onApprovalDecision?: OarStreamViewProps['onApprovalDecision'];
}) {
  const kind = isObject(item) ? stringValue(safeGet(item, 'kind')) : null;
  switch (kind) {
    case 'user':
      return <UserRow input={item} />;
    case 'notice':
      return <SystemInputRow input={item} />;
    case 'assistant':
      return <AssistantRow input={item} inlineHtmlKey={inlineHtmlKey} />;
    case 'thinking':
      return <ThinkingDisplayRow input={item} />;
    case 'tool':
      return <ToolRow input={item} />;
    case 'question':
      return <QuestionRow input={item} onAnswer={onQuestionAnswer} onCancel={onQuestionCancel} />;
    case 'approval':
      return <ApprovalRow input={item} onDecision={onApprovalDecision} />;
    case 'error':
      return <ErrorRow input={item} />;
    default:
      return null;
  }
});

interface StreamRow {
  item: OarStreamDisplayItem;
  index: number;
}

type StreamEntry =
  | { kind: 'row'; row: StreamRow }
  | { kind: 'steps'; rows: StreamRow[]; firstIndex: number; summary: string };

function isConversationItem(item: OarStreamDisplayItem): boolean {
  if (!isObject(item)) return false;
  const kind = stringValue(safeGet(item, 'kind'));
  return kind !== 'lifecycle' && kind !== 'raw';
}

function viewPartOf(item: OarStreamDisplayItem, index: number): ViewPart {
  if (!isObject(item)) return { kind: 'text', text: '' };
  const kind = stringValue(safeGet(item, 'kind'));
  if (kind === 'thinking') {
    return {
      kind: 'reasoning',
      content: { kind: 'text', text: stringValue(safeGet(item, 'text')) ?? '' },
    };
  }
  if (kind === 'tool') {
    const status = nonEmptyString(safeGet(item, 'status'));
    const failed = safeGet(item, 'isError') === true || status === 'failed';
    const running = status === 'running' || status === 'streaming';
    return {
      kind: 'tool',
      callId: nonEmptyString(safeGet(item, 'callId')) ?? `tool-${index}`,
      tool: nonEmptyString(safeGet(item, 'name')) ?? nonEmptyString(safeGet(item, 'title')) ?? '',
      result: failed ? 'failed' : running ? 'running' : 'ok',
    };
  }
  return { kind: 'text', text: '' };
}

function runtimeOfItems(items: readonly OarStreamDisplayItem[]): string {
  for (const item of items) {
    if (isObject(item) && stringValue(safeGet(item, 'kind')) === 'tool') {
      return streamToolRuntimeOf(safeGet(item, 'payload'));
    }
  }
  return 'claude';
}

function stepLabel(
  item: OarStreamDisplayItem,
  t: TFunc,
  traceState: OarStepTraceState,
): string | null {
  if (!isObject(item)) return null;
  if (stringValue(safeGet(item, 'kind')) === 'thinking') {
    if (traceState === 'running') return t('正在思考');
    if (traceState === 'interrupted') return null;
    return `· ${t('思考记录')}`;
  }
  const name = nonEmptyString(safeGet(item, 'name')) ?? nonEmptyString(safeGet(item, 'title'));
  if (name === null) return null;
  const status = nonEmptyString(safeGet(item, 'status'));
  const running = traceState === 'running' && (status === 'running' || status === 'streaming');
  return `${t(running ? '正在调用' : '调用了')} ${name}`;
}

/**
 * Consecutive tool/thinking work as one trace line, 「已执行 N 步」. Nothing opens on its own: the trace starts closed
 * and every step inside it starts closed.
 */
export const OarStepTrace = memo(function OarStepTrace({
  steps,
  summary,
  traceState = 'settled',
}: {
  steps: readonly OarStreamDisplayItem[];
  summary?: string;
  traceState?: OarStepTraceState | undefined;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [visibleCount, setVisibleCount] = useState(STEP_TRACE_PAGE_SIZE);
  const activeStep = useMemo(
    () =>
      traceState === 'running'
        ? steps.find((item) => {
            if (!isObject(item)) return false;
            const status = nonEmptyString(safeGet(item, 'status'));
            return status === 'running' || status === 'streaming';
          })
        : undefined,
    [steps, traceState],
  );
  const groupSummary = useMemo(() => {
    if (summary !== undefined) return summary;
    if (steps.length === 0) return '';
    const entry = groupStreamRows(
      steps.map((item, index) => ({ item, index })),
      true,
    )[0];
    return entry?.kind === 'steps' ? entry.summary : '';
  }, [steps, summary]);
  if (steps.length === 0) return null;
  const summaryStep = activeStep ?? steps[steps.length - 1];
  const description =
    summaryStep === undefined ? undefined : (stepLabel(summaryStep, t, traceState) ?? undefined);
  const title =
    traceState === 'interrupted'
      ? t('已在第 {n} 步中断', { n: steps.length })
      : t('已执行 {n} 步', { n: steps.length });
  const visibleSteps = open
    ? steps.length > visibleCount
      ? steps.slice(0, visibleCount)
      : steps
    : null;
  const remaining = visibleSteps === null ? 0 : Math.max(0, steps.length - visibleSteps.length);
  return (
    <Trace
      data-testid="oar-stream-steps"
      data-step-count={steps.length}
      data-trace-state={traceState}
      data-group-summary={groupSummary}
    >
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger
          data-testid="oar-stream-steps-toggle"
          aria-label={open ? t('收起') : t('展开')}
        >
          <TraceLine status={activeStep !== undefined ? 'running' : undefined}>
            <TraceTitle data-testid="oar-stream-steps-title">{title}</TraceTitle>
            {description !== undefined && <TraceDescription>{description}</TraceDescription>}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="flex flex-col gap-3">
          {visibleSteps !== null && (
            <>
              {visibleSteps.map((item, index) => (
                <OarStreamItemView key={keyOf(item, index)} item={item} />
              ))}
              {remaining > 0 && (
                <div className="flex items-center gap-2 pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="oar-stream-steps-more"
                    onClick={() => setVisibleCount((count) => count + STEP_TRACE_PAGE_SIZE)}
                    className="h-7 px-2 text-caption text-content-secondary hover:text-foreground"
                  >
                    {t('显示更多步骤（还有 {n} 步）', { n: remaining })}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="oar-stream-steps-all"
                    onClick={() => setVisibleCount(steps.length)}
                    className="h-7 px-2 text-caption text-content-secondary hover:text-foreground"
                  >
                    {t('展开全部')}
                  </Button>
                </div>
              )}
            </>
          )}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
});

function groupStreamRows(rows: readonly StreamRow[], collapse: boolean): StreamEntry[] {
  if (!collapse) return rows.map((row) => ({ kind: 'row', row }));
  const rowByPart = new WeakMap<ViewPart, StreamRow>();
  const parts = rows.map((row) => {
    const part = viewPartOf(row.item, row.index);
    rowByPart.set(part, row);
    return part;
  });
  const runtimeId = runtimeOfItems(rows.map((row) => row.item));
  return groupToolActivity(runtimeId, parts).flatMap((segment): StreamEntry[] => {
    if (segment.kind === 'tools') {
      const grouped = segment.parts
        .map((part) => rowByPart.get(part))
        .filter((row): row is StreamRow => row !== undefined);
      const first = grouped[0];
      if (first === undefined) return [];
      return [
        {
          kind: 'steps',
          rows: grouped,
          firstIndex: first.index,
          summary: toolGroupSummary(
            segment.counts,
            segment.running !== undefined ? 'running' : 'done',
          ),
        },
      ];
    }
    const row = rowByPart.get(segment.part);
    return row === undefined ? [] : [{ kind: 'row', row }];
  });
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

const entryKeyOf = (entry: StreamEntry): string =>
  entry.kind === 'steps' ? `steps-${entry.firstIndex}` : keyOf(entry.row.item, entry.row.index);

const entryIndexOf = (entry: StreamEntry): number =>
  entry.kind === 'steps' ? entry.firstIndex : entry.row.index;

function entryTraceState(
  entries: readonly StreamEntry[],
  entryIndex: number,
  streamStatus: OarStreamBadgeStatus | null,
): OarStepTraceState {
  const next = entries[entryIndex + 1];
  const followedBy =
    next === undefined
      ? 'none'
      : next.kind === 'row' &&
          isObject(next.row.item) &&
          stringValue(safeGet(next.row.item, 'kind')) === 'error'
        ? 'error'
        : 'content';
  return stepTraceStateOf({ streamStatus, followedBy });
}

function renderStreamEntry(
  entry: StreamEntry,
  handlers: Pick<
    OarStreamViewProps,
    'onQuestionAnswer' | 'onQuestionCancel' | 'onApprovalDecision'
  >,
  traceState?: OarStepTraceState,
  inlineHtmlKey?: string | undefined,
) {
  return entry.kind === 'steps' ? (
    <OarStepTrace
      steps={entry.rows.map((row) => row.item)}
      summary={entry.summary}
      traceState={traceState}
    />
  ) : (
    <OarStreamItemView
      item={entry.row.item}
      inlineHtmlKey={inlineHtmlKey}
      onQuestionAnswer={handlers.onQuestionAnswer}
      onQuestionCancel={handlers.onQuestionCancel}
      onApprovalDecision={handlers.onApprovalDecision}
    />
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

  const entries = useMemo(() => {
    const rawList = Array.isArray(items) ? items : [];
    const list = settleStreamToolItems(
      coalesceStreamDisplayItems(rawList, streamStatus),
      streamStatus,
    );
    const limit = streamWindowSize(windowSize);
    const start = olderLoaded || list.length <= limit ? 0 : list.length - limit;
    const visible = start === 0 ? list : list.slice(start);
    return groupStreamRows(
      visible.flatMap((item, offset) => {
        const index = start + offset;
        return isConversationItem(item) ? [{ item, index }] : [];
      }),
      displayMode === 'worker',
    );
  }, [items, streamStatus, windowSize, olderLoaded, displayMode]);
  const entryKeys = useMemo(() => entries.map(entryKeyOf), [entries]);
  const latestInlineHtml = useMemo(
    () =>
      resolveLatestInlineHtml(
        entries.flatMap((entry) => {
          if (entry.kind !== 'row' || !isObject(entry.row.item)) return [];
          if (stringValue(safeGet(entry.row.item, 'kind')) !== 'assistant') return [];
          return [
            {
              id: String(entry.row.index),
              markdown:
                stringValue(safeGet(entry.row.item, 'markdown')) ??
                stringValue(safeGet(entry.row.item, 'text')) ??
                undefined,
            },
          ];
        }),
      ),
    [entries],
  );
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const getStreamMedia = useCallback(
    () =>
      extractMarkdownListMedia(
        entriesRef.current.flatMap((entry) => {
          if (entry.kind !== 'row' || !isObject(entry.row.item)) return [];
          const kind = stringValue(safeGet(entry.row.item, 'kind'));
          if (kind !== 'user' && kind !== 'assistant') return [];
          const markdown =
            stringValue(safeGet(entry.row.item, 'markdown')) ??
            stringValue(safeGet(entry.row.item, 'text'));
          return markdown === null ? [] : [{ scopeId: String(entry.row.index), markdown }];
        }),
      ),
    [],
  );
  const inlineHtmlKeyForEntry = (entry: StreamEntry): string | undefined =>
    latestInlineHtml !== null &&
    entry.kind === 'row' &&
    String(entry.row.index) === latestInlineHtml.id
      ? latestInlineHtml.attachmentKey
      : undefined;
  const showOlder = hasOlder || loadingOlder;
  const handlers = useMemo(
    () => ({ onQuestionAnswer, onQuestionCancel, onApprovalDecision }),
    [onQuestionAnswer, onQuestionCancel, onApprovalDecision],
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
      <MediaGalleryScope mode="replace" getItems={getStreamMedia}>
        {scrollElement !== null ? (
          <VirtuosoStream
            cacheKey="oar-stream"
            keys={entryKeys}
            scrollParent={scrollElement}
            initialScroll="top"
            overscan={6}
            listTestId="oar-stream-virtual-list"
            listClassName={cn('flex flex-col', displayMode === 'worker' ? 'gap-2' : 'gap-4')}
            renderRow={(index) => {
              const entry = entries[index];
              if (entry === undefined) return null;
              const node = renderStreamEntry(
                entry,
                handlers,
                entry.kind === 'steps' ? entryTraceState(entries, index, streamStatus) : undefined,
                inlineHtmlKeyForEntry(entry),
              );
              return (
                <div data-oar-index={entryIndexOf(entry)} className="w-full min-w-0">
                  {entry.kind === 'row' ? (
                    <MediaItemScope scopeId={String(entry.row.index)}>{node}</MediaItemScope>
                  ) : (
                    node
                  )}
                </div>
              );
            }}
          />
        ) : (
          entries.map((entry, index) => {
            const node = renderStreamEntry(
              entry,
              handlers,
              entry.kind === 'steps' ? entryTraceState(entries, index, streamStatus) : undefined,
              inlineHtmlKeyForEntry(entry),
            );
            return (
              <div key={entryKeyOf(entry)} data-oar-index={entryIndexOf(entry)} className="min-w-0">
                {entry.kind === 'row' ? (
                  <MediaItemScope scopeId={String(entry.row.index)}>{node}</MediaItemScope>
                ) : (
                  node
                )}
              </div>
            );
          })
        )}
      </MediaGalleryScope>
    </div>
  );
}
