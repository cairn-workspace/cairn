import { cn } from 'cn';
import { CornerDownLeft } from 'lucide-react';
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import { NoticeLine, type NoticeTone } from '../components/chat/notice-line.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from '../components/ui/input-group.js';
import { GenuiCapabilitiesProvider } from '../genui/capabilities-context.js';
import { useI18n } from '../i18n/provider.js';
import { randomId } from '../lib/random-id.js';
import {
  createOarWorkerStreamController,
  OAR_WORKER_CONTROL_OPERATIONS,
  type OarWorkerControlCapabilities,
  type OarWorkerControlOperation,
  type OarWorkerStreamController,
  type OarWorkerStreamControllerOptions,
  type OarWorkerStreamState,
  type OarWorkerStreamStatus,
  type OarWorkerTerminalStatus,
  terminalStatusOfRecords,
} from './stream-controller.js';
import { type OarStreamBadgeStatus, streamBadgeStatusOf } from './stream-model.js';
import { OarStreamView } from './stream-view.js';

export type OarWorkerSendState = 'idle' | 'sending' | 'sent' | 'failed';

export interface OarWorkerStreamPanelDependencies {
  createController?: (options: OarWorkerStreamControllerOptions) => OarWorkerStreamController;
  createClientMessageId?: () => string;
}

interface WorkerStatusLine {
  label: string;
  tone: NoticeTone;
  waiting: boolean;
}

function workerStatusLine(
  status: OarWorkerStreamStatus,
  t: (key: string) => string,
): WorkerStatusLine {
  switch (status) {
    case 'loading':
      return { label: t('正在连接'), tone: 'waiting', waiting: true };
    case 'live':
      return { label: t('已连接'), tone: 'neutral', waiting: false };
    case 'reconnecting':
      return { label: t('正在重连'), tone: 'waiting', waiting: true };
    case 'error':
      return { label: t('无法连接'), tone: 'danger', waiting: false };
  }
}

function loadingState(sessionId: string): OarWorkerStreamState {
  return {
    sessionId,
    status: 'loading',
    afterSeq: 0,
    hasOlder: false,
    loadingOlder: false,
    olderLoaded: false,
    loadOlderError: null,
    records: [],
    items: [],
    error: null,
    capabilities: {},
    controlRejection: null,
  };
}

/** Only an explicit `unsupported` flag removes a control; unprobed stays available. */
export function unsupportedOperationsOf(
  capabilities: OarWorkerControlCapabilities | undefined,
): OarWorkerControlOperation[] {
  return OAR_WORKER_CONTROL_OPERATIONS.filter(
    (operation) => capabilities?.[operation] === 'unsupported',
  );
}

export interface OarWorkerStreamControllerHandle {
  state: OarWorkerStreamState;
  sendInput: (text: string) => Promise<void>;
  loadOlder: () => Promise<void>;
}

export function useOarWorkerStreamController({
  sessionId,
  capabilities,
  createController,
  createClientMessageId,
}: {
  sessionId: string;
  capabilities?: OarWorkerControlCapabilities | undefined;
} & OarWorkerStreamPanelDependencies): OarWorkerStreamControllerHandle {
  const factory = createController ?? createOarWorkerStreamController;
  const newClientMessageId = createClientMessageId ?? randomId;
  const [controller, setController] = useState<OarWorkerStreamController | null>(null);
  const [state, setState] = useState<OarWorkerStreamState>(() => loadingState(sessionId));

  useEffect(() => {
    const next = factory({
      sessionId,
      ...(capabilities === undefined ? {} : { capabilities }),
    });
    setController(next);
    setState(next.getState());
    const unsubscribe = next.subscribe(setState);
    return () => {
      unsubscribe();
      next.dispose();
    };
  }, [capabilities, factory, sessionId]);

  const sendInput = useCallback(
    async (text: string): Promise<void> => {
      if (controller === null) throw new Error('OAR worker stream is not connected');
      await controller.sendInput(text, { clientMessageId: newClientMessageId() });
    },
    [controller, newClientMessageId],
  );

  const loadOlder = useCallback(async (): Promise<void> => {
    if (controller === null) return;
    await controller.loadOlder?.();
  }, [controller]);

  const visible = state.sessionId === sessionId ? state : loadingState(sessionId);
  return { state: visible, sendInput, loadOlder };
}

export interface OarWorkerComposer {
  draft: string;
  sendState: OarWorkerSendState;
  setDraft: (value: string) => void;
  submit: () => void;
}

export function useOarWorkerComposer(
  sendInput: (text: string) => Promise<void>,
): OarWorkerComposer {
  const [draft, setDraftState] = useState('');
  const [sendState, setSendState] = useState<OarWorkerSendState>('idle');

  const setDraft = useCallback((value: string) => {
    setDraftState(value);
    setSendState((previous) => (previous === 'sending' ? previous : 'idle'));
  }, []);

  const submit = useCallback(() => {
    const text = draft.trim();
    if (text === '' || sendState === 'sending') return;
    setSendState('sending');
    sendInput(text).then(
      () => {
        setDraftState('');
        setSendState('sent');
      },
      () => setSendState('failed'),
    );
  }, [draft, sendState, sendInput]);

  return { draft, sendState, setDraft, submit };
}

export interface OarWorkerStreamPanelViewProps {
  state: OarWorkerStreamState;
  draft: string;
  sendState: OarWorkerSendState;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onLoadOlder?: (() => void) | undefined;
  /** Session/stream says the run is waiting on a provider rate limit. */
  rateLimited?: boolean;
  /** §11 GUI ⇄ TUI exclusive handoff state. */
  handoffState?: 'OAR_ACTIVE' | 'HANDOFF_DRAINING' | 'TUI_ACTIVE';
  onReturnToGui?: () => void;
  className?: string;
}

export function OarWorkerStreamPanelView({
  state,
  draft,
  sendState,
  onDraftChange,
  onSend,
  onLoadOlder,
  rateLimited = false,
  handoffState = 'OAR_ACTIVE',
  onReturnToGui,
  className,
}: OarWorkerStreamPanelViewProps) {
  const { t } = useI18n();
  // `live` and `loading` are healthy: no banner competes with the conversation.
  const connectionNotice =
    state.status === 'reconnecting' || state.status === 'error'
      ? workerStatusLine(state.status, t)
      : null;
  const badge = streamBadgeStatusOf({ items: state.items, connection: state.status });
  const settled = badge === 'done' || badge === 'failed' || badge === 'cancelled';
  const text = draft.trim();
  const unsupported = unsupportedOperationsOf(state.capabilities);
  const tuiLocked = handoffState !== 'OAR_ACTIVE';
  const steerUnsupported = unsupported.includes('steer') || tuiLocked;
  const sideUnsupported = unsupported.filter((operation) => operation !== 'steer');
  const sideReason =
    sideUnsupported.length === 0
      ? null
      : sideUnsupported.length === 2
        ? t('当前运行方式不支持停止与恢复')
        : sideUnsupported[0] === 'abort'
          ? t('当前运行方式不支持停止')
          : t('当前运行方式不支持恢复运行');

  const note = steerUnsupported
    ? t('当前运行方式不支持追问')
    : sendState === 'sending'
      ? t('正在发送')
      : sendState === 'sent'
        ? t('已发出。')
        : sendState === 'failed'
          ? t('未能发送，请重试。')
          : '';

  const submit = () => {
    if (steerUnsupported || text === '' || sendState === 'sending') return;
    onSend();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  const errorDetail =
    state.status === 'error' && state.error !== null && state.error.message.trim() !== ''
      ? { lines: [], raw: state.error.message }
      : undefined;

  const olderErrorMessage =
    state.loadOlderError === undefined || state.loadOlderError === null
      ? ''
      : state.loadOlderError.trim();

  const itemsRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const onItemsScroll = useCallback(() => {
    const el = itemsRef.current;
    if (el === null) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
  }, []);
  useEffect(() => {
    const el = itemsRef.current;
    if (el === null || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [state.items.length, state.sessionId]);

  return (
    <section
      data-testid="oar-worker-stream-panel"
      data-status={state.status}
      className={cn('flex min-h-0 min-w-0 flex-1 flex-col', className)}
    >
      {connectionNotice !== null && (
        <NoticeLine
          testId="oar-worker-status"
          layout="separator"
          tone={connectionNotice.tone}
          waiting={connectionNotice.waiting}
          label={<span data-testid="oar-worker-status-label">{connectionNotice.label}</span>}
          detail={errorDetail}
          detailTestId="oar-worker-status-error"
        />
      )}
      {rateLimited && (
        <NoticeLine
          testId="oar-worker-rate-limited"
          layout="separator"
          tone="waiting"
          waiting
          label={
            <span data-testid="oar-worker-rate-limited-label">{t('已限流，请稍后重试。')}</span>
          }
        />
      )}
      {state.controlRejection != null && (
        <NoticeLine
          testId="oar-worker-control-rejected"
          layout="separator"
          tone="danger"
          label={
            <span data-testid="oar-worker-control-rejected-label">{t('操作被运行方式拒绝')}</span>
          }
          detail={{ lines: [], raw: state.controlRejection.raw }}
          detailTestId="oar-worker-control-rejected-raw"
          data-request-id={state.controlRejection.requestId ?? undefined}
        />
      )}
      {sideReason !== null && (
        <NoticeLine
          testId="oar-worker-capability-disabled"
          layout="separator"
          tone="neutral"
          label={<span data-testid="oar-worker-capability-disabled-label">{sideReason}</span>}
          data-operations={sideUnsupported.join(',')}
        />
      )}
      <div
        ref={itemsRef}
        onScroll={onItemsScroll}
        data-testid="oar-worker-items"
        className="min-h-0 flex-1 overflow-y-auto scroll-fade-b scrollbar-thin px-4 pt-3 pb-4 [--scroll-fade-size:24px]"
      >
        {olderErrorMessage !== '' && (
          <NoticeLine
            testId="oar-worker-older-error"
            layout="separator"
            tone="danger"
            label={t('未能加载，重试')}
            detail={{ lines: [], raw: olderErrorMessage }}
            detailTestId="oar-worker-older-error-raw"
            actions={
              onLoadOlder === undefined ? undefined : (
                <Button
                  data-testid="oar-worker-older-retry"
                  variant="secondary"
                  size="sm"
                  className="pointer-coarse:h-11"
                  onClick={onLoadOlder}
                >
                  {t('重试')}
                </Button>
              )
            }
          />
        )}
        {state.items.length > 0 ? (
          <OarStreamView
            items={state.items}
            displayMode="worker"
            streamStatus={badge}
            hasOlder={state.hasOlder === true}
            loadingOlder={state.loadingOlder === true}
            olderLoaded={state.olderLoaded === true}
            onLoadOlder={onLoadOlder}
          />
        ) : state.status === 'live' || state.status === 'reconnecting' ? (
          <p className="py-8 text-center text-ui text-content-secondary">{t('暂无记录')}</p>
        ) : null}
      </div>
      <div className="flex-none px-3 pt-1 pb-3">
        {tuiLocked && (
          <NoticeLine
            testId="oar-worker-tui-locked-banner"
            layout="separator"
            tone="waiting"
            label={<span>{t('此会话当前已在终端中打开')}</span>}
            actions={
              onReturnToGui === undefined ? undefined : (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  data-testid="oar-worker-return-to-gui"
                  onClick={onReturnToGui}
                >
                  {t('回到对话')}
                </Button>
              )
            }
          />
        )}
        <InputGroup
          data-slot="worker-stream-composer"
          className="h-auto flex-none rounded-(--radius-composer) border-0 bg-(--composer-fill) px-3 py-2 shadow-(--shadow-composer) focus-within:border-inherit focus-within:shadow-(--shadow-composer-focus) focus-within:ring-0 has-disabled:opacity-100"
        >
          <InputGroupTextarea
            data-testid="oar-worker-composer"
            aria-label={t('给这个任务补充说明')}
            placeholder={
              steerUnsupported
                ? t('当前运行方式不支持追问')
                : settled
                  ? t('继续这个任务…')
                  : t('给这个任务补充说明…')
            }
            rows={1}
            disabled={steerUnsupported}
            readOnly={sendState === 'sending'}
            value={draft}
            onChange={(event) => onDraftChange(event.target.value)}
            onKeyDown={onKeyDown}
            className="min-h-7 px-0.5 py-0.75 text-ui"
          />
          <InputGroupAddon align="block-end" className="justify-between gap-2 px-0 pt-1 pb-0">
            <span
              data-state={sendState}
              data-testid={steerUnsupported ? 'oar-worker-steer-disabled' : undefined}
              className="min-w-0 truncate text-caption font-normal text-content-secondary data-[state=failed]:text-destructive"
            >
              {note}
            </span>
            <IconTooltip
              label={t('发送')}
              trigger={
                <InputGroupButton
                  data-testid="oar-worker-send"
                  size="icon-xs"
                  variant="ghost"
                  className={cn(
                    'size-7 cursor-pointer rounded-(--radius-control) pointer-coarse:size-11 hover:bg-(--menu-hover)',
                    text !== '' ? 'text-foreground' : 'text-(--text-secondary)',
                  )}
                  disabled={steerUnsupported || text === '' || sendState === 'sending'}
                  onClick={submit}
                />
              }
            >
              <CornerDownLeft aria-hidden="true" className="size-4" />
            </IconTooltip>
          </InputGroupAddon>
        </InputGroup>
      </div>
    </section>
  );
}

export interface OarWorkerStreamPanelProps extends OarWorkerStreamPanelDependencies {
  sessionId: string;
  className?: string;
  /** Lets the surrounding page badge follow a terminal outcome from the stream. */
  onTerminalStatus?: ((status: OarWorkerTerminalStatus | null) => void) | undefined;
  /** Lifecycle/error records feed the header status pill, never chat rows. */
  onStreamStatus?: ((status: OarStreamBadgeStatus | null) => void) | undefined;
  /** Session/runtime flags; `unsupported` disables the matching control. */
  capabilities?: OarWorkerControlCapabilities | undefined;
  rateLimited?: boolean;
}

export function OarWorkerStreamPanel({
  sessionId,
  className,
  createController,
  createClientMessageId,
  onTerminalStatus,
  onStreamStatus,
  capabilities,
  rateLimited = false,
}: OarWorkerStreamPanelProps) {
  const handle = useOarWorkerStreamController({
    sessionId,
    capabilities,
    createController,
    createClientMessageId,
  });
  const composer = useOarWorkerComposer(handle.sendInput);
  const streamTerminal = terminalStatusOfRecords(handle.state.records);

  useEffect(() => {
    onTerminalStatus?.(streamTerminal);
  }, [onTerminalStatus, streamTerminal]);

  const badge = streamBadgeStatusOf({
    items: handle.state.items,
    connection: handle.state.status,
  });
  useEffect(() => {
    onStreamStatus?.(badge);
  }, [onStreamStatus, badge]);

  return (
    <GenuiCapabilitiesProvider
      sessionId={sessionId}
      sendPrompt={(prompt) => {
        void handle.sendInput(prompt);
      }}
    >
      <OarWorkerStreamPanelView
        state={handle.state}
        draft={composer.draft}
        sendState={composer.sendState}
        onDraftChange={composer.setDraft}
        onSend={composer.submit}
        onLoadOlder={() => void handle.loadOlder()}
        rateLimited={rateLimited || streamTerminal === 'rate_limited'}
        className={className}
      />
    </GenuiCapabilitiesProvider>
  );
}
