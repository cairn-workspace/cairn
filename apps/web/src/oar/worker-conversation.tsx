import {
  type AccountSwitchRecord,
  gitReceiptOfStreamPayload,
  type OarSession,
  type OarSessionStatus,
  type Phase,
  type StreamSummary,
} from '@cairn/shared';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelControl } from '../api/conversation-model.js';
import {
  ChiefConversation,
  ChiefScrollProvider,
  useMentionGroups,
} from '../chief/chief-conversation.js';
import type { ComposerFacts } from '../chief/composer-surface.js';
import type { UnsentSends } from '../chief/outbox.js';
import {
  AccountLimitNotice,
  accountKnown,
  accountSwitchNotes,
  ContinueElsewhereAction,
  latestAccountSwitch,
  limitResetsAt,
  limitUnsettled,
  SwitchModelAction,
  type TaskAccount,
} from '../components/accounts/task-account.js';
import { COMPOSER_NOTICE_WRAP_CLS } from '../components/chat/composer-notice.js';
import { NoticeLine } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { toast, toastError } from '../components/ui/toaster.js';
import type { TodoGlance } from '../detail/segments.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { randomId } from '../lib/random-id.js';
import { stopOarWorker } from './api.js';
import { nativeSubagentsOf } from './helper-sessions.js';
import { type PriorRun, type ReadSessionRecords, usePriorRuns } from './prior-runs.js';
import { type OarWorkerControlCapabilities, terminalStatusOfRecords } from './stream-controller.js';
import {
  coalesceStreamDisplayItems,
  effectiveWorkerStreamStatus,
  isUsageLimitPayload,
  type OarStreamBadgeStatus,
  type OarStreamDisplayItem,
  type OarWorkerTerminalStatus,
  settleStreamToolItems,
  streamBadgeStatusOf,
  workerChipStatusOf,
  workerContextOf,
} from './stream-model.js';
import { systemInputLabel } from './system-input-label.js';
import {
  type OarWorkerStreamControllerHandle,
  type OarWorkerStreamDependencies,
  unsupportedOperationsOf,
  useOarWorkerStreamController,
} from './use-worker-stream.js';
import { WorkerHelpersBar } from './worker-helpers-bar.js';

const NO_PRIOR_SESSIONS: readonly string[] = [];
const NO_EARLIER_ROWS: readonly ChiefStreamItem[] = [];

/**
 * A worker's records as conversation rows: what the owner sent and the worker's replies become the same user and
 * reply rows the Coordinator chat draws; its thinking, tool calls, questions and approvals become `step` rows; an
 * error is the same 未完成 row. Usage, lifecycle and raw runtime frames belong to RunTrace, not the conversation.
 */
export function workerChiefStream(
  items: readonly OarStreamDisplayItem[],
  status: OarStreamBadgeStatus | null,
  notes: readonly { at: number; row: ChiefStreamItem }[] = [],
): ChiefStreamItem[] {
  const rows = settleStreamToolItems(coalesceStreamDisplayItems(items, status), status).flatMap(
    (item): ChiefStreamItem[] => {
      const createdAt = item.at;
      switch (item.kind) {
        case 'user': {
          const clientMessageId = clientMessageIdOf(item.payload);
          const content = item.markdown || item.text;
          return [
            {
              kind: 'user',
              id: item.id,
              text: content,
              markdown: content,
              createdAt,
              ...(clientMessageId !== undefined ? { outboxKey: clientMessageId } : {}),
            },
          ];
        }
        case 'notice':
          return [{ kind: 'note', id: item.id, text: systemInputLabel(item.source) }];
        case 'assistant':
          return [{ kind: 'robot', id: item.id, markdown: item.markdown, seconds: '', createdAt }];
        case 'tool':
          // The git receipt is the task's changes, shown above its composer with 「合并」, not a step.
          if (gitReceiptOfStreamPayload(item.payload) !== null) return [];
          return [{ kind: 'step', id: item.id, step: item, createdAt }];
        case 'thinking':
        case 'question':
        case 'approval':
          return [{ kind: 'step', id: item.id, step: item, createdAt }];
        case 'error':
          // Out of quota is a wait, not a failure: the composer's limit notice says when it goes on and how to switch.
          if (isUsageLimitPayload(item.payload)) return [];
          return [{ kind: 'error', id: item.id, text: item.text, createdAt }];
        default:
          return [];
      }
    },
  );
  // A marker row (an account switch) goes before the first row written after it.
  for (const note of notes) {
    const at = rows.findIndex((row) => 'createdAt' in row && (row.createdAt ?? 0) > note.at);
    rows.splice(at === -1 ? rows.length : at, 0, note.row);
  }
  return rows;
}

export function earlierRunRows(runs: readonly PriorRun[]): ChiefStreamItem[] {
  return runs.flatMap((run) => {
    const status = streamBadgeStatusOf({ items: run.items, connection: 'live' });
    return workerChiefStream(
      run.items,
      status === null || status === 'running' ? 'cancelled' : status,
    );
  });
}

function clientMessageIdOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null || !('clientMessageId' in payload))
    return undefined;
  const id = payload.clientMessageId;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}
interface WorkerSend {
  key: string;
  attempt: number;
  text: string;
  state: 'sending' | 'sent' | 'failed';
  createdAt: number;
  echoesBefore: number;
  tailId: string | null;
}

const echoesOf = (stream: readonly ChiefStreamItem[], text: string) =>
  stream.filter((item) => item.kind === 'user' && item.text === text).length;

const tailIdOf = (stream: readonly ChiefStreamItem[]): string | null => {
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const item = stream[i];
    if (item !== undefined && 'id' in item && item.id !== undefined) return item.id;
  }
  return null;
};

/**
 * The owner's follow-ups to a worker, shown at once: `sending` until the relay answers, then a plain message until the
 * worker's own record of it arrives; a failed one keeps its retry and its 撤回 back into the draft.
 */
const EMPTY_WORKER_SEND_ROWS: ChiefStreamItem[] = [];

export function useWorkerSends(
  sendInput: (text: string, options?: { clientMessageId?: string }) => Promise<unknown>,
  recorded: readonly ChiefStreamItem[],
  createClientMessageId: () => string = randomId,
): {
  rows: ChiefStreamItem[];
  stream: ChiefStreamItem[];
  send: (text: string) => void;
  unsent: UnsentSends;
} {
  const [sends, setSends] = useState<readonly WorkerSend[]>([]);
  const sendsRef = useRef(sends);
  sendsRef.current = sends;
  const recordedRef = useRef(recorded);
  recordedRef.current = recorded;
  const matchedIdsRef = useRef<Map<string, string>>(new Map());
  const settle = useCallback(
    (key: string, attempt: number, next: WorkerSend['state']) =>
      setSends((current) =>
        current.map((entry) =>
          entry.key === key && entry.attempt === attempt ? { ...entry, state: next } : entry,
        ),
      ),
    [],
  );
  const deliver = useCallback(
    (entry: WorkerSend) => {
      sendInput(entry.text, { clientMessageId: entry.key }).then(
        () => settle(entry.key, entry.attempt, 'sent'),
        () => settle(entry.key, entry.attempt, 'failed'),
      );
    },
    [sendInput, settle],
  );
  const { rows, stream } = useMemo(() => {
    if (sends.length === 0) return { rows: EMPTY_WORKER_SEND_ROWS, stream: [...recorded] };
    const merged = [...recorded];
    const claimedIndices = new Set<number>();
    const matchedKeys = new Set<string>();
    for (const entry of sends) {
      const boundId = matchedIdsRef.current.get(entry.key);
      const idx = merged.findIndex(
        (item, index) =>
          !claimedIndices.has(index) &&
          item.kind === 'user' &&
          (item.outboxKey === entry.key ||
            (boundId !== undefined && 'id' in item && item.id === boundId)),
      );
      if (idx >= 0) {
        const current = merged[idx];
        if (current !== undefined && current.kind === 'user') {
          if ('id' in current && current.id !== undefined) {
            matchedIdsRef.current.set(entry.key, current.id);
          }
          if (current.outboxKey !== entry.key) {
            merged[idx] = { ...current, outboxKey: entry.key };
          }
        }
        claimedIndices.add(idx);
        matchedKeys.add(entry.key);
      }
    }
    for (const entry of sends) {
      if (entry.state === 'failed' || matchedKeys.has(entry.key)) continue;
      const tailIdx =
        entry.tailId !== null
          ? merged.findIndex((item) => 'id' in item && item.id === entry.tailId)
          : -1;
      const startAt = tailIdx >= 0 ? tailIdx + 1 : 0;
      const threshold = tailIdx >= 0 ? 0 : entry.echoesBefore;
      let sameTextCount = 0;
      for (let i = startAt; i < merged.length; i += 1) {
        const item = merged[i];
        if (item === undefined || item.kind !== 'user' || item.text !== entry.text) continue;
        if (!claimedIndices.has(i) && sameTextCount >= threshold) {
          claimedIndices.add(i);
          matchedKeys.add(entry.key);
          if ('id' in item && item.id !== undefined) {
            matchedIdsRef.current.set(entry.key, item.id);
          }
          merged[i] = { ...item, outboxKey: entry.key };
          break;
        }
        sameTextCount += 1;
      }
    }
    const unlanded = sends.filter((entry) => !matchedKeys.has(entry.key));
    const nextRows =
      unlanded.length === 0
        ? EMPTY_WORKER_SEND_ROWS
        : unlanded.map(
            (entry): ChiefStreamItem => ({
              kind: 'user',
              text: entry.text,
              markdown: entry.text,
              outboxKey: entry.key,
              createdAt: entry.createdAt,
              ...(entry.state === 'sent' ? {} : { delivery: entry.state }),
            }),
          );
    const nextStream = nextRows.length === 0 ? merged : [...merged, ...nextRows];
    return { rows: nextRows, stream: nextStream };
  }, [sends, recorded]);
  const send = useCallback(
    (text: string) => {
      const entry: WorkerSend = {
        key: createClientMessageId(),
        attempt: 1,
        text,
        state: 'sending',
        createdAt: Date.now(),
        echoesBefore: echoesOf(recordedRef.current, text),
        tailId: tailIdOf(recordedRef.current),
      };
      setSends((current) => [...current, entry]);
      deliver(entry);
    },
    [createClientMessageId, deliver],
  );
  const unsent = useMemo<UnsentSends>(
    () => ({
      failed: [],
      retry: (key) => {
        const entry = sendsRef.current.find((candidate) => candidate.key === key);
        if (entry === undefined) return;
        const retried: WorkerSend = {
          ...entry,
          attempt: entry.attempt + 1,
          state: 'sending',
          echoesBefore: echoesOf(recordedRef.current, entry.text),
          tailId: tailIdOf(recordedRef.current),
        };
        setSends((current) =>
          current.map((candidate) => (candidate.key === key ? retried : candidate)),
        );
        deliver(retried);
      },
      discard: (key) => {
        const entry = sendsRef.current.find((candidate) => candidate.key === key);
        matchedIdsRef.current.delete(key);
        setSends((current) => current.filter((candidate) => candidate.key !== key));
        return entry?.text ?? null;
      },
    }),
    [deliver],
  );
  return { rows, stream, send, unsent };
}

export interface WorkerConversationProps extends OarWorkerStreamDependencies {
  sessionId: string;
  priorSessionIds?: readonly string[] | undefined;
  readPriorRecords?: ReadSessionRecords | undefined;
  /** Where the unsent draft is kept (`todo:<id>`). */
  draftScope: string;
  capabilities?: OarWorkerControlCapabilities | undefined;
  taskPhase?: Phase | null | undefined;
  sessionStatus?: OarSessionStatus | null | undefined;
  rateLimited?: boolean;
  /** Lets the surrounding page badge follow a terminal outcome from the stream. */
  onTerminalStatus?: ((status: OarWorkerTerminalStatus | null) => void) | undefined;
  onSummaryChange?: ((summary: StreamSummary | null) => void) | undefined;
  /** Lifecycle and error records feed the header status chip, never chat rows. */
  onStreamStatus?: ((status: OarStreamBadgeStatus | null) => void) | undefined;
  /** The task's model picker (its override); null where the conversation belongs to no task. */
  model?: ModelControl | null | undefined;
  changes?:
    | ((stream: { summary: StreamSummary | null; running: boolean }) => ReactNode)
    | undefined;
  account?: TaskAccount | null | undefined;
  onAccountSwitch?: ((record: AccountSwitchRecord | null) => void) | undefined;
  helpers?: readonly OarSession[] | undefined;
  onOpenHelper?: ((helper: OarSession) => void) | undefined;
  onStopHelper?: ((helperId: string) => void) | undefined;
  endedEmpty?: ReactNode;
  todoGlances?: ReadonlyMap<string, TodoGlance> | undefined;
}

/** A task's conversation: the Coordinator's own conversation component at the `steps` disclosure. */
export function WorkerConversation({
  sessionId,
  priorSessionIds = NO_PRIOR_SESSIONS,
  readPriorRecords,
  draftScope,
  capabilities,
  taskPhase = null,
  sessionStatus = null,
  rateLimited = false,
  onTerminalStatus,
  onSummaryChange,
  onStreamStatus,
  model = null,
  changes,
  account = null,
  onAccountSwitch,
  helpers = [],
  onOpenHelper,
  onStopHelper,
  endedEmpty = null,
  todoGlances,
  createController,
  createClientMessageId,
}: WorkerConversationProps) {
  const stream = useOarWorkerStreamController({
    sessionId,
    capabilities,
    createController,
    createClientMessageId,
  });
  const { state } = stream;
  const currentHasOlder = state.hasOlder === true;
  const {
    runs: priorRuns,
    hasMore: priorHasMore,
    loading: priorLoading,
    error: priorError,
    loadMore: loadPriorRuns,
  } = usePriorRuns({
    sessionIds: priorSessionIds,
    ready: (state.status === 'live' || state.status === 'reconnecting') && !currentHasOlder,
    read: readPriorRecords,
  });
  const earlierRuns = useMemo(() => earlierRunRows(priorRuns), [priorRuns]);
  const withEarlierRuns = useMemo<OarWorkerStreamControllerHandle>(
    () =>
      priorSessionIds.length === 0
        ? stream
        : {
            ...stream,
            state: {
              ...state,
              hasOlder: currentHasOlder || priorHasMore,
              loadingOlder: state.loadingOlder === true || priorLoading,
              loadOlderError: state.loadOlderError ?? priorError,
            },
            loadOlder: currentHasOlder ? stream.loadOlder : loadPriorRuns,
          },
    [
      priorSessionIds.length,
      stream,
      state,
      currentHasOlder,
      priorHasMore,
      priorLoading,
      priorError,
      loadPriorRuns,
    ],
  );
  const rawBadge = useMemo(
    () => streamBadgeStatusOf({ items: state.items, connection: state.status }),
    [state.items, state.status],
  );
  const badge = useMemo(
    () => effectiveWorkerStreamStatus(rawBadge, taskPhase, sessionStatus),
    [rawBadge, taskPhase, sessionStatus],
  );
  const running =
    rawBadge === 'running' &&
    taskPhase !== 'failed' &&
    taskPhase !== 'stopped' &&
    taskPhase !== 'closed';
  const reportedStatus = useMemo(
    () => workerChipStatusOf(rawBadge, taskPhase, sessionStatus),
    [rawBadge, taskPhase, sessionStatus],
  );
  const terminal = useMemo(() => terminalStatusOfRecords(state.records), [state.records]);
  useEffect(() => {
    onTerminalStatus?.(terminal);
  }, [onTerminalStatus, terminal]);
  const summary = state.summary ?? null;
  useEffect(() => {
    onSummaryChange?.(summary);
  }, [onSummaryChange, summary]);
  useEffect(() => {
    onStreamStatus?.(reportedStatus);
  }, [onStreamStatus, reportedStatus]);
  const accountSwitch = useMemo(() => latestAccountSwitch(state.items), [state.items]);
  useEffect(() => {
    onAccountSwitch?.(accountSwitch);
  }, [onAccountSwitch, accountSwitch]);
  const changesNode = useMemo(() => changes?.({ summary, running }), [changes, summary, running]);
  return (
    <WorkerConversationView
      sessionId={sessionId}
      draftScope={draftScope}
      stream={withEarlierRuns}
      earlierRuns={earlierRuns}
      badge={badge}
      taskPhase={taskPhase}
      sessionStatus={sessionStatus}
      model={model}
      account={account}
      accountSwitch={accountSwitch}
      rateLimited={rateLimited || terminal === 'rate_limited'}
      changes={changesNode}
      helpers={helpers}
      onOpenHelper={onOpenHelper}
      onStopHelper={onStopHelper}
      endedEmpty={endedEmpty}
      todoGlances={todoGlances}
      createClientMessageId={createClientMessageId}
    />
  );
}

export function WorkerConversationView({
  sessionId,
  draftScope,
  stream: { state, sendInput, loadOlder },
  earlierRuns = NO_EARLIER_ROWS,
  badge: providedBadge,
  taskPhase = null,
  sessionStatus = null,
  model = null,
  account = null,
  accountSwitch = null,
  rateLimited = false,
  changes = null,
  helpers = [],
  onOpenHelper,
  onStopHelper,
  endedEmpty = null,
  todoGlances,
  createClientMessageId,
}: {
  sessionId: string;
  draftScope: string;
  stream: OarWorkerStreamControllerHandle;
  earlierRuns?: readonly ChiefStreamItem[];
  badge?: OarStreamBadgeStatus | null;
  taskPhase?: Phase | null | undefined;
  sessionStatus?: OarSessionStatus | null | undefined;
  model?: ModelControl | null;
  account?: TaskAccount | null;
  accountSwitch?: AccountSwitchRecord | null;
  rateLimited?: boolean;
  changes?: ReactNode;
  helpers?: readonly OarSession[];
  onOpenHelper?: ((helper: OarSession) => void) | undefined;
  onStopHelper?: ((helperId: string) => void) | undefined;
  endedEmpty?: ReactNode;
  todoGlances?: ReadonlyMap<string, TodoGlance> | undefined;
  createClientMessageId?: (() => string) | undefined;
}) {
  const { t } = useI18n();
  const mentionGroups = useMentionGroups();
  const badge = useMemo(() => {
    const rawBadge =
      providedBadge !== undefined
        ? providedBadge
        : streamBadgeStatusOf({ items: state.items, connection: state.status });
    return effectiveWorkerStreamStatus(rawBadge, taskPhase, sessionStatus);
  }, [providedBadge, state.items, state.status, taskPhase, sessionStatus]);
  const accountHost = account?.host ?? null;
  const switching = useMemo(
    () =>
      accountSwitch?.state === 'switching' ||
      (account?.autoSwitch === true && limitUnsettled(state.items)),
    [accountSwitch?.state, account?.autoSwitch, state.items],
  );
  const switchNotes = useMemo(
    () => accountSwitchNotes(state.items, accountHost, t),
    [state.items, accountHost, t],
  );
  const recorded = useMemo(
    () => workerChiefStream(state.items, badge, switchNotes),
    [state.items, badge, switchNotes],
  );
  const sends = useWorkerSends(sendInput, recorded, createClientMessageId);
  const stream = useMemo(
    () => (earlierRuns.length === 0 ? sends.stream : [...earlierRuns, ...sends.stream]),
    [earlierRuns, sends.stream],
  );
  const context = useMemo(() => workerContextOf(state.records), [state.records]);
  const subagentPaths = state.summary?.subagentPaths;
  const nativeSubagents = useMemo(() => nativeSubagentsOf(subagentPaths ?? []), [subagentPaths]);
  const resetsAt = useMemo(
    () => (rateLimited || switching ? limitResetsAt(state.items) : null),
    [rateLimited, switching, state.items],
  );
  const handleStopHelper = useCallback(
    (helperId: string) => {
      if (onStopHelper !== undefined) {
        onStopHelper(helperId);
        return;
      }
      stopOarWorker(helperId).then(
        (result) => {
          if (!result.aborted) {
            toast(result.status === 'stopping' ? t('正在停止') : t('这次运行已结束'));
          }
        },
        (error: unknown) => toastError(t('停止失败，请重试。'), error),
      );
    },
    [onStopHelper, t],
  );
  const hasHelpersBar = helpers.length > 0 || nativeSubagents.length > 0;
  const composerFacts = useMemo<ComposerFacts>(
    () => ({
      model,
      context,
      loading: state.status === 'loading',
    }),
    [model, context, state.status],
  );

  const unsupported = useMemo(
    () => unsupportedOperationsOf(state.capabilities),
    [state.capabilities],
  );
  const steerUnsupported = unsupported.includes('steer');
  const resumeUnsupported = unsupported.includes('resume');
  // The server stops any worker's turn; an answer that stopped nothing says what the turn is doing instead.
  const stop = useCallback(() => {
    stopOarWorker(sessionId).then(
      (result) => {
        if (!result.aborted)
          toast(result.status === 'stopping' ? t('正在停止') : t('这次运行已结束'));
      },
      (error: unknown) => toastError(t('停止失败，请重试。'), error),
    );
  }, [sessionId, t]);
  const settled = badge !== null && badge !== 'running';
  const ended =
    badge === 'done' || badge === 'failed' || badge === 'cancelled' || badge === 'waiting_merge';
  const placeholder = steerUnsupported
    ? t('当前运行方式不支持追问')
    : settled
      ? t('继续这个任务…')
      : t('给这个任务补充说明…');

  const connectionLabel =
    state.status === 'reconnecting'
      ? t('正在重连')
      : state.status === 'error'
        ? t('无法连接')
        : null;
  const connectionDetail =
    state.status === 'error' && state.error !== null && state.error.message.trim() !== ''
      ? { lines: [], raw: state.error.message }
      : undefined;
  const notices = [
    connectionLabel !== null && (
      <NoticeLine
        key="status"
        testId="oar-worker-status"
        tone={state.status === 'error' ? 'danger' : 'waiting'}
        waiting={state.status === 'reconnecting'}
        label={<span data-testid="oar-worker-status-label">{connectionLabel}</span>}
        detail={connectionDetail}
        detailTestId="oar-worker-status-error"
      />
    ),
    account !== null && accountKnown(account)
      ? (rateLimited || switching) && (
          <AccountLimitNotice
            key="rate-limited"
            sessionId={sessionId}
            streamSeq={state.afterSeq}
            account={account}
            record={accountSwitch}
            rateLimited={rateLimited}
            switching={switching}
            resetsAt={resetsAt}
            model={model}
          />
        )
      : rateLimited && (
          <NoticeLine
            key="rate-limited"
            testId="oar-worker-rate-limited"
            tone="waiting"
            waiting
            label={
              <span data-testid="oar-worker-rate-limited-label">{t('已限流，请稍后重试。')}</span>
            }
            actions={
              <>
                <SwitchModelAction model={model} />
                <ContinueElsewhereAction sessionId={sessionId} streamSeq={state.afterSeq} />
              </>
            }
          />
        ),
    state.controlRejection != null && (
      <NoticeLine
        key="rejected"
        testId="oar-worker-control-rejected"
        tone="danger"
        label={
          <span data-testid="oar-worker-control-rejected-label">{t('操作被运行方式拒绝')}</span>
        }
        detail={{ lines: [], raw: state.controlRejection.raw }}
        detailTestId="oar-worker-control-rejected-raw"
        data-request-id={state.controlRejection.requestId ?? undefined}
      />
    ),
    resumeUnsupported && (
      <NoticeLine
        key="capability"
        testId="oar-worker-capability-disabled"
        tone="neutral"
        label={
          <span data-testid="oar-worker-capability-disabled-label">
            {t('当前运行方式不支持恢复运行')}
          </span>
        }
      />
    ),
  ].filter(Boolean);

  const olderError = (state.loadOlderError ?? '').trim();
  const showEmpty =
    stream.length === 0 && (state.status === 'live' || state.status === 'reconnecting');
  const chief = useMemo(
    () => ({
      bound: true,
      threadTitle: sessionId,
      stream,
      hasEarlier: state.hasOlder === true,
      running: badge === 'running',
    }),
    [sessionId, stream, state.hasOlder, badge],
  );
  const earlier = useMemo(
    () => ({
      loading: state.loadingOlder === true,
      failed: olderError !== '',
      onLoad: () => void loadOlder(),
    }),
    [state.loadingOlder, olderError, loadOlder],
  );

  return (
    <ChiefScrollProvider>
      <ChiefConversation
        disclosure="steps"
        turnRole="worker"
        stepStreamStatus={badge}
        streamKey={`worker:${sessionId}`}
        chief={chief}
        {...(todoGlances !== undefined ? { todoGlances } : {})}
        composerFacts={composerFacts}
        mentionGroups={mentionGroups}
        onSend={steerUnsupported ? undefined : sends.send}
        onStop={stop}
        unsent={sends.unsent}
        earlier={earlier}
        lead={
          olderError !== '' && (
            <NoticeLine
              testId="oar-worker-older-error"
              tone="danger"
              label={t('未能加载，重试')}
              detail={{ lines: [], raw: olderError }}
              detailTestId="oar-worker-older-error-raw"
              actions={
                <Button
                  data-testid="oar-worker-older-retry"
                  variant="secondary"
                  size="sm"
                  className="pointer-coarse:h-11"
                  onClick={() => void loadOlder()}
                >
                  {t('重试')}
                </Button>
              }
            />
          )
        }
        hero={
          showEmpty && ended && endedEmpty !== null ? (
            endedEmpty
          ) : showEmpty ? (
            <div
              data-testid="oar-worker-empty"
              className="py-8 text-center text-ui text-content-secondary"
            >
              <p className="m-0 text-foreground">{t('暂无记录')}</p>
              <p className="m-0">
                {ended
                  ? t('任务结束前未留下任何步骤。')
                  : t('任务开始运行后，它的每一步会出现在这里。')}
              </p>
            </div>
          ) : undefined
        }
        heroCollapsed={!showEmpty}
        draftScope={draftScope}
        draftStorageKey={`cairn.draft.${draftScope}`}
        placeholder={placeholder}
        steeringPlaceholder={placeholder}
        notice={
          notices.length > 0 || changes != null || hasHelpersBar ? (
            <div data-testid="oar-worker-notices" className={COMPOSER_NOTICE_WRAP_CLS}>
              {hasHelpersBar && (
                <WorkerHelpersBar
                  helpers={helpers}
                  nativeSubagents={nativeSubagents}
                  onOpenHelper={onOpenHelper}
                  onStopHelper={handleStopHelper}
                />
              )}
              {notices}
              {changes}
            </div>
          ) : undefined
        }
      />
    </ChiefScrollProvider>
  );
}
