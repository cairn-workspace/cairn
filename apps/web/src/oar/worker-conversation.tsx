import {
  type AccountSwitchRecord,
  gitReceiptOfStreamPayload,
  type OarSession,
  type StreamRecord,
} from '@cairn/shared';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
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
  latestAccountSwitch,
  limitResetsAt,
  limitUnsettled,
  type TaskAccount,
} from '../components/accounts/task-account.js';
import { COMPOSER_NOTICE_WRAP_CLS } from '../components/chat/composer-notice.js';
import { NoticeLine } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { toast, toastError } from '../components/ui/toaster.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { randomId } from '../lib/random-id.js';
import { askOarSideQuestion, compactOarSession, stopOarWorker } from './api.js';
import { extractNativeSubagents } from './helper-sessions.js';
import { type OarWorkerControlCapabilities, terminalStatusOfRecords } from './stream-controller.js';
import {
  coalesceStreamDisplayItems,
  isUsageLimitPayload,
  type OarStreamBadgeStatus,
  type OarStreamDisplayItem,
  type OarWorkerTerminalStatus,
  settleStreamToolItems,
  streamBadgeStatusOf,
  workerContextOf,
} from './stream-model.js';
import {
  type OarWorkerStreamControllerHandle,
  type OarWorkerStreamDependencies,
  unsupportedOperationsOf,
  useOarWorkerStreamController,
} from './use-worker-stream.js';
import { WorkerHelpersBar } from './worker-helpers-bar.js';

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
  const rows = settleStreamToolItems(coalesceStreamDisplayItems(items), status).flatMap(
    (item): ChiefStreamItem[] => {
      const createdAt = item.at;
      switch (item.kind) {
        case 'user':
          // 「合并」 relays the ship instruction as the task's next input: it reads as the event, not as the owner's words.
          if (isShipInput(item.payload)) return [{ kind: 'note', id: item.id, text: '开始合并' }];
          return [{ kind: 'user', id: item.id, text: item.markdown || item.text, createdAt }];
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

/** The input 「合并」 relays carries the client message id `ship-<shipId>` (server `shipClientMessageId`). */
function isShipInput(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null || !('clientMessageId' in payload))
    return false;
  const id = payload.clientMessageId;
  return typeof id === 'string' && id.startsWith('ship-');
}

interface WorkerSend {
  key: string;
  text: string;
  state: 'sending' | 'sent' | 'failed';
  createdAt: number;
  echoesBefore: number;
}

const echoesOf = (stream: readonly ChiefStreamItem[], text: string) =>
  stream.filter((item) => item.kind === 'user' && item.text === text).length;

/**
 * The owner's follow-ups to a worker, shown at once: `sending` until the relay answers, then a plain message until the
 * worker's own record of it arrives; a failed one keeps its retry and its 撤回 back into the draft.
 */
export function useWorkerSends(
  sendInput: (text: string) => Promise<void>,
  recorded: readonly ChiefStreamItem[],
): {
  rows: ChiefStreamItem[];
  send: (text: string) => void;
  unsent: UnsentSends;
} {
  const [sends, setSends] = useState<readonly WorkerSend[]>([]);
  const settle = (key: string, next: WorkerSend['state']) =>
    setSends((current) =>
      current.map((entry) => (entry.key === key ? { ...entry, state: next } : entry)),
    );
  const deliver = (entry: WorkerSend) => {
    sendInput(entry.text).then(
      () => settle(entry.key, 'sent'),
      () => settle(entry.key, 'failed'),
    );
  };
  const rows = sends
    .filter(
      (entry) => entry.state !== 'sent' || echoesOf(recorded, entry.text) <= entry.echoesBefore,
    )
    .map(
      (entry): ChiefStreamItem => ({
        kind: 'user',
        text: entry.text,
        outboxKey: entry.key,
        createdAt: entry.createdAt,
        ...(entry.state === 'sent' ? {} : { delivery: entry.state }),
      }),
    );
  const send = (text: string) => {
    const entry: WorkerSend = {
      key: randomId(),
      text,
      state: 'sending',
      createdAt: Date.now(),
      echoesBefore: echoesOf(recorded, text),
    };
    setSends((current) => [...current, entry]);
    deliver(entry);
  };
  const unsent: UnsentSends = {
    failed: [],
    retry: (key) => {
      const entry = sends.find((candidate) => candidate.key === key);
      if (entry === undefined) return;
      settle(key, 'sending');
      deliver(entry);
    },
    discard: (key) => {
      const entry = sends.find((candidate) => candidate.key === key);
      setSends((current) => current.filter((candidate) => candidate.key !== key));
      return entry?.text ?? null;
    },
  };
  return { rows, send, unsent };
}

export interface WorkerConversationProps extends OarWorkerStreamDependencies {
  sessionId: string;
  /** Where the unsent draft is kept (`todo:<id>`). */
  draftScope: string;
  capabilities?: OarWorkerControlCapabilities | undefined;
  rateLimited?: boolean;
  /** Lets the surrounding page badge follow a terminal outcome from the stream. */
  onTerminalStatus?: ((status: OarWorkerTerminalStatus | null) => void) | undefined;
  onRecordsChange?: ((records: readonly StreamRecord[]) => void) | undefined;
  /** Lifecycle and error records feed the header status chip, never chat rows. */
  onStreamStatus?: ((status: OarStreamBadgeStatus | null) => void) | undefined;
  /** The task's model picker (its override); null where the conversation belongs to no task. */
  model?: ModelControl | null | undefined;
  /** What sits above the composer for this task's changes (`TaskShipBar`), from the stream it reads. */
  changes?:
    | ((stream: { records: readonly StreamRecord[]; running: boolean }) => ReactNode)
    | undefined;
  account?: TaskAccount | null | undefined;
  onAccountSwitch?: ((record: AccountSwitchRecord | null) => void) | undefined;
  helpers?: readonly OarSession[] | undefined;
  onOpenHelper?: ((helper: OarSession) => void) | undefined;
  onStopHelper?: ((helperId: string) => void) | undefined;
}

/** A task's conversation: the Coordinator's own conversation component at the `steps` disclosure. */
export function WorkerConversation({
  sessionId,
  draftScope,
  capabilities,
  rateLimited = false,
  onTerminalStatus,
  onRecordsChange,
  onStreamStatus,
  model = null,
  changes,
  account = null,
  onAccountSwitch,
  helpers = [],
  onOpenHelper,
  onStopHelper,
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
  const badge = streamBadgeStatusOf({ items: state.items, connection: state.status });
  const terminal = terminalStatusOfRecords(state.records);
  useEffect(() => {
    onTerminalStatus?.(terminal);
  }, [onTerminalStatus, terminal]);
  useEffect(() => {
    onRecordsChange?.(state.records);
  }, [onRecordsChange, state.records]);
  useEffect(() => {
    onStreamStatus?.(badge);
  }, [onStreamStatus, badge]);
  const accountSwitch = useMemo(() => latestAccountSwitch(state.items), [state.items]);
  useEffect(() => {
    onAccountSwitch?.(accountSwitch);
  }, [onAccountSwitch, accountSwitch]);
  return (
    <WorkerConversationView
      sessionId={sessionId}
      draftScope={draftScope}
      stream={stream}
      model={model}
      account={account}
      accountSwitch={accountSwitch}
      rateLimited={rateLimited || terminal === 'rate_limited'}
      changes={changes?.({ records: state.records, running: badge === 'running' })}
      helpers={helpers}
      onOpenHelper={onOpenHelper}
      onStopHelper={onStopHelper}
    />
  );
}

export function WorkerConversationView({
  sessionId,
  draftScope,
  stream: { state, sendInput, loadOlder },
  model = null,
  account = null,
  accountSwitch = null,
  rateLimited = false,
  changes = null,
  helpers = [],
  onOpenHelper,
  onStopHelper,
}: {
  sessionId: string;
  draftScope: string;
  stream: OarWorkerStreamControllerHandle;
  model?: ModelControl | null;
  account?: TaskAccount | null;
  accountSwitch?: AccountSwitchRecord | null;
  rateLimited?: boolean;
  changes?: ReactNode;
  helpers?: readonly OarSession[];
  onOpenHelper?: ((helper: OarSession) => void) | undefined;
  onStopHelper?: ((helperId: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const mentionGroups = useMentionGroups();
  const badge = streamBadgeStatusOf({ items: state.items, connection: state.status });
  const accountHost = account?.host ?? null;
  const switching =
    accountSwitch?.state === 'switching' ||
    (account?.autoSwitch === true && limitUnsettled(state.items));
  const recorded = useMemo(
    () => workerChiefStream(state.items, badge, accountSwitchNotes(state.items, accountHost, t)),
    [state.items, badge, accountHost, t],
  );
  const sends = useWorkerSends(sendInput, recorded);
  const stream = [...recorded, ...sends.rows];
  const context = useMemo(() => workerContextOf(state.records), [state.records]);
  const nativeSubagents = useMemo(() => extractNativeSubagents(state.items), [state.items]);
  const handleStopHelper = (helperId: string) => {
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
  };
  const hasHelpersBar = helpers.length > 0 || nativeSubagents.length > 0;
  const composerFacts: ComposerFacts = {
    model,
    context,
    loading: state.status === 'loading',
  };

  const unsupported = unsupportedOperationsOf(state.capabilities);
  const steerUnsupported = unsupported.includes('steer');
  const resumeUnsupported = unsupported.includes('resume');
  const [sideOpen, setSideOpen] = useState(false);
  const [sideInput, setSideInput] = useState('');
  const [sideAnswer, setSideAnswer] = useState<string | null>(null);
  const [sideBusy, setSideBusy] = useState(false);
  const [compacting, setCompacting] = useState(false);

  const handleSideAsk = () => {
    const q = sideInput.trim();
    if (!q || sideBusy) return;
    setSideBusy(true);
    setSideAnswer(null);
    askOarSideQuestion(sessionId, { question: q }).then(
      (res) => {
        setSideBusy(false);
        if (res.kind === 'ok') {
          setSideAnswer(res.answer);
          setSideInput('');
        } else {
          toast(res.reason || t('旁路提问暂不支持'));
        }
      },
      (error: unknown) => {
        setSideBusy(false);
        toastError(t('旁路提问失败，请重试。'), error);
      },
    );
  };

  const handleCompactWorker = () => {
    if (compacting) return;
    setCompacting(true);
    compactOarSession(sessionId).then(
      (res) => {
        setCompacting(false);
        toast(res.ok ? t('已压缩上下文') : (res.error ?? t('当前运行方式不支持手动压缩')));
      },
      (error: unknown) => {
        setCompacting(false);
        toastError(t('压缩失败，请重试。'), error);
      },
    );
  };
  // The server stops any worker's turn; an answer that stopped nothing says what the turn is doing instead.
  const stop = () => {
    stopOarWorker(sessionId).then(
      (result) => {
        if (!result.aborted)
          toast(result.status === 'stopping' ? t('正在停止') : t('这次运行已结束'));
      },
      (error: unknown) => toastError(t('停止失败，请重试。'), error),
    );
  };
  const settled = badge !== null && badge !== 'running';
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
            account={account}
            record={accountSwitch}
            rateLimited={rateLimited}
            switching={switching}
            resetsAt={limitResetsAt(state.items)}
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

  return (
    <ChiefScrollProvider>
      <ChiefConversation
        disclosure="steps"
        streamKey={`worker:${sessionId}`}
        chief={{
          bound: true,
          threadTitle: sessionId,
          stream,
          hasEarlier: state.hasOlder === true,
          running: badge === 'running',
        }}
        composerFacts={composerFacts}
        mentionGroups={mentionGroups}
        onSend={steerUnsupported ? undefined : sends.send}
        onStop={stop}
        unsent={sends.unsent}
        earlier={{
          loading: state.loadingOlder === true,
          failed: olderError !== '',
          onLoad: () => void loadOlder(),
        }}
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
          showEmpty ? (
            <div
              data-testid="oar-worker-empty"
              className="py-8 text-center text-ui text-content-secondary"
            >
              <p className="m-0 text-foreground">{t('暂无记录')}</p>
              <p className="m-0">{t('任务开始运行后，它的每一步会出现在这里。')}</p>
            </div>
          ) : undefined
        }
        heroCollapsed={!showEmpty}
        draftScope={draftScope}
        draftStorageKey={`cairn.draft.${draftScope}`}
        placeholder={placeholder}
        steeringPlaceholder={placeholder}
        notice={
          notices.length > 0 || changes != null || hasHelpersBar || badge === 'running' ? (
            <div data-testid="oar-worker-notices" className={COMPOSER_NOTICE_WRAP_CLS}>
              {hasHelpersBar && (
                <WorkerHelpersBar
                  helpers={helpers}
                  nativeSubagents={nativeSubagents}
                  onOpenHelper={onOpenHelper}
                  onStopHelper={handleStopHelper}
                />
              )}
              {badge === 'running' && (
                <div className="flex flex-col gap-1.5 rounded-(--radius-control) border border-(--hairline) bg-(--surface-2) px-2.5 py-1.5 text-caption">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-content-secondary">
                      {t('运行中可旁路提问（不打断当前任务）')}
                    </span>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="oar-worker-compact-btn"
                        disabled={compacting}
                        onClick={handleCompactWorker}
                        className="h-6 cursor-pointer px-2 text-caption font-normal"
                      >
                        {compacting ? t('压缩中…') : t('压缩')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="oar-worker-side-question-toggle"
                        onClick={() => setSideOpen((prev) => !prev)}
                        className="h-6 cursor-pointer px-2 text-caption font-normal"
                      >
                        {sideOpen ? t('收起') : t('旁路提问')}
                      </Button>
                    </div>
                  </div>
                  {sideOpen && (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={sideInput}
                          onChange={(e) => setSideInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleSideAsk();
                          }}
                          placeholder={t('输入旁路问题（不进入主对话历史）…')}
                          data-testid="oar-worker-side-question-input"
                          className="h-7 min-w-0 flex-1 rounded-(--radius-control) border border-(--hairline) bg-background px-2 text-ui text-foreground outline-none"
                        />
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={sideBusy || sideInput.trim() === ''}
                          onClick={handleSideAsk}
                          data-testid="oar-worker-side-question-submit"
                          className="h-7 cursor-pointer px-2.5 text-caption"
                        >
                          {sideBusy ? t('提问中…') : t('发送')}
                        </Button>
                      </div>
                      {sideAnswer !== null && (
                        <p
                          data-testid="oar-worker-side-question-answer"
                          className="m-0 rounded-(--radius-control) bg-background px-2 py-1.5 text-ui whitespace-pre-wrap text-foreground"
                        >
                          {sideAnswer}
                        </p>
                      )}
                    </div>
                  )}
                </div>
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
