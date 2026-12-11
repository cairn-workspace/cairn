import type { ModelRef, StreamRecord } from '@cairn/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { taskModelControl } from '../api/conversation-model.js';
import { useLiveData } from '../api/provider.js';
import {
  ChiefConversation,
  ChiefScrollProvider,
  useMentionGroups,
} from '../chief/chief-conversation.js';
import type { ComposerFacts } from '../chief/composer-surface.js';
import type { UnsentSends } from '../chief/outbox.js';
import { COMPOSER_NOTICE_WRAP_CLS } from '../components/chat/composer-notice.js';
import { NoticeLine } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { toast } from '../components/ui/toaster.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { randomId } from '../lib/random-id.js';
import { readOarSessionRecords } from './api.js';
import {
  type OarWorkerControlCapabilities,
  type OarWorkerTerminalStatus,
  terminalStatusOfRecords,
} from './stream-controller.js';
import {
  coalesceStreamDisplayItems,
  type OarStreamBadgeStatus,
  type OarStreamDisplayItem,
  settleStreamToolItems,
  streamBadgeStatusOf,
  workerContextOf,
  workerModelOf,
} from './stream-model.js';
import {
  type OarWorkerStreamControllerHandle,
  type OarWorkerStreamDependencies,
  unsupportedOperationsOf,
  useOarWorkerStreamController,
} from './use-worker-stream.js';

/**
 * A worker's records as conversation rows: what the owner sent and the worker's replies become the same user and
 * reply rows the Coordinator chat draws; its thinking, tool calls, questions and approvals become `step` rows; an
 * error is the same 未完成 row. Usage, lifecycle and raw runtime frames belong to RunTrace, not the conversation.
 */
export function workerChiefStream(
  items: readonly OarStreamDisplayItem[],
  status: OarStreamBadgeStatus | null,
): ChiefStreamItem[] {
  return settleStreamToolItems(coalesceStreamDisplayItems(items), status).flatMap(
    (item): ChiefStreamItem[] => {
      const createdAt = item.at;
      switch (item.kind) {
        case 'user':
          return [{ kind: 'user', id: item.id, text: item.markdown || item.text, createdAt }];
        case 'assistant':
          return [{ kind: 'robot', id: item.id, markdown: item.markdown, seconds: '', createdAt }];
        case 'thinking':
        case 'tool':
        case 'question':
        case 'approval':
          return [{ kind: 'step', id: item.id, step: item, createdAt }];
        case 'error':
          return [{ kind: 'error', id: item.id, text: item.text, createdAt }];
        default:
          return [];
      }
    },
  );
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

const NO_RECORDS: readonly StreamRecord[] = [];

/**
 * The first records of a worker session, which hold the `model` record of its first run. The stream itself opens on
 * its newest page, so for a long session that record is not among the records it has read.
 */
function useWorkerSessionHead(sessionId: string): readonly StreamRecord[] {
  const { live } = useLiveData();
  const head = useQuery({
    queryKey: ['oar-worker-head', sessionId],
    queryFn: () => readOarSessionRecords(sessionId, { viewKind: 'worker', afterSeq: 0, limit: 10 }),
    enabled: live,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return head.data?.records ?? NO_RECORDS;
}

export interface WorkerConversationProps extends OarWorkerStreamDependencies {
  sessionId: string;
  /** Where the unsent draft is kept (`todo:<id>`). */
  draftScope: string;
  capabilities?: OarWorkerControlCapabilities | undefined;
  rateLimited?: boolean;
  /** Lets the surrounding page badge follow a terminal outcome from the stream. */
  onTerminalStatus?: ((status: OarWorkerTerminalStatus | null) => void) | undefined;
  /** Lifecycle and error records feed the header status chip, never chat rows. */
  onStreamStatus?: ((status: OarStreamBadgeStatus | null) => void) | undefined;
  /** The model the task runs on, for the head's model chip. */
  onModel?: ((model: ModelRef | null) => void) | undefined;
}

/** A task's conversation: the Coordinator's own conversation component at the `steps` disclosure. */
export function WorkerConversation({
  sessionId,
  draftScope,
  capabilities,
  rateLimited = false,
  onTerminalStatus,
  onStreamStatus,
  onModel,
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
  const head = useWorkerSessionHead(sessionId);
  const badge = streamBadgeStatusOf({ items: state.items, connection: state.status });
  const terminal = terminalStatusOfRecords(state.records);
  const model = useMemo(() => workerModelOf([...head, ...state.records]), [head, state.records]);
  const provider = model?.provider ?? null;
  const modelId = model?.modelId ?? null;
  useEffect(() => {
    onTerminalStatus?.(terminal);
  }, [onTerminalStatus, terminal]);
  useEffect(() => {
    onStreamStatus?.(badge);
  }, [onStreamStatus, badge]);
  useEffect(() => {
    onModel?.(provider === null || modelId === null ? null : { provider, modelId });
  }, [onModel, provider, modelId]);
  return (
    <WorkerConversationView
      sessionId={sessionId}
      draftScope={draftScope}
      stream={stream}
      model={model}
      rateLimited={rateLimited || terminal === 'rate_limited'}
    />
  );
}

export function WorkerConversationView({
  sessionId,
  draftScope,
  stream: { state, sendInput, loadOlder },
  model = workerModelOf(state.records),
  rateLimited = false,
}: {
  sessionId: string;
  draftScope: string;
  stream: OarWorkerStreamControllerHandle;
  /** The model the task runs on; left out, read from the records the stream holds. */
  model?: ModelRef | null;
  rateLimited?: boolean;
}) {
  const { t } = useI18n();
  const mentionGroups = useMentionGroups();
  const badge = streamBadgeStatusOf({ items: state.items, connection: state.status });
  const recorded = useMemo(() => workerChiefStream(state.items, badge), [state.items, badge]);
  const sends = useWorkerSends(sendInput, recorded);
  const stream = [...recorded, ...sends.rows];
  const context = useMemo(() => workerContextOf(state.records), [state.records]);
  const composerFacts: ComposerFacts = {
    model: taskModelControl(model, t('任务的模型暂不支持更换')),
    context,
    loading: state.status === 'loading',
  };

  const unsupported = unsupportedOperationsOf(state.capabilities);
  const steerUnsupported = unsupported.includes('steer');
  const sideUnsupported = unsupported.filter((operation) => operation !== 'steer');
  const sideReason =
    sideUnsupported.length === 0
      ? null
      : sideUnsupported.length === 2
        ? t('当前运行方式不支持停止与恢复')
        : sideUnsupported[0] === 'abort'
          ? t('当前运行方式不支持停止')
          : t('当前运行方式不支持恢复运行');
  const settled = badge === 'done' || badge === 'failed' || badge === 'cancelled';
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
    rateLimited && (
      <NoticeLine
        key="rate-limited"
        testId="oar-worker-rate-limited"
        tone="waiting"
        waiting
        label={<span data-testid="oar-worker-rate-limited-label">{t('已限流，请稍后重试。')}</span>}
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
    sideReason !== null && (
      <NoticeLine
        key="capability"
        testId="oar-worker-capability-disabled"
        tone="neutral"
        label={<span data-testid="oar-worker-capability-disabled-label">{sideReason}</span>}
        data-operations={sideUnsupported.join(',')}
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
        attachBlocked={t('任务暂不支持附件')}
        mentionGroups={mentionGroups}
        onSend={steerUnsupported ? undefined : sends.send}
        onStop={() => toast(t('任务暂不支持停止当前回复'))}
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
            <p
              data-testid="oar-worker-empty"
              className="py-8 text-center text-ui text-content-secondary"
            >
              {t('暂无记录')}
            </p>
          ) : undefined
        }
        heroCollapsed={!showEmpty}
        draftScope={draftScope}
        draftStorageKey={`cairn.draft.${draftScope}`}
        placeholder={placeholder}
        steeringPlaceholder={placeholder}
        notice={
          notices.length > 0 ? (
            <div data-testid="oar-worker-notices" className={COMPOSER_NOTICE_WRAP_CLS}>
              {notices}
            </div>
          ) : undefined
        }
      />
    </ChiefScrollProvider>
  );
}
