import type { AccountSwitchRecord, OarSession } from '@cairn/shared';
import { ArrowLeft, Square } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { useTaskModelControl } from '../api/conversation-model.js';
import { useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useComposerModel } from '../chief/composer-model-chip.js';
import {
  TaskAccountLine,
  taskAccountLine,
  useTaskAccount,
} from '../components/accounts/task-account.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip, PANE_ICON_BTN, TOOLBAR_GLYPH_OPEN } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { StatusChip } from '../components/ui/status-chip.js';
import { toast, toastError } from '../components/ui/toaster.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { useKeyCommand } from '../keymap/keymap.js';
import { stopOarWorker } from '../oar/api.js';
import {
  groupHelpersByParent,
  helperWorkspaceModeLabelKey,
  isActiveHelperStatus,
} from '../oar/helper-sessions.js';
import { RuntimeBrandIcon, runtimeDisplayName } from '../oar/runtime-brand-icon.js';
import { oarSessionIdOfTodo } from '../oar/session-link.js';
import type { OarWorkerControlCapabilities } from '../oar/stream-controller.js';
import type { OarStreamBadgeStatus } from '../oar/stream-model.js';
import type { OarWorkerStreamDependencies } from '../oar/use-worker-stream.js';
import { WorkerConversation } from '../oar/worker-conversation.js';
import { PHASE_UI } from '../phase.js';
import { RunTraceLink } from '../runs/run-trace-link.js';
import { DrawerHead } from './drawer-head.js';
import { readChangesUiMode, TaskChangesPanel, TaskChangesToggle } from './task-changes-panel.js';
import { TaskShipBar, type TaskShipView, taskShipView } from './task-ship.js';
import { useNarrow } from './use-narrow.js';

interface ChangesBridgeState {
  key: string;
  view: TaskShipView | null;
  running: boolean;
}

function buildChangesViewKey(view: TaskShipView | null, running: boolean): string {
  const runFlag = running ? '1' : '0';
  if (view === null) return `none:${runFlag}`;
  switch (view.state) {
    case 'ready':
      return `ready:${view.receipt.files.join(',')}:${view.target ?? ''}:${view.custom ? '1' : '0'}:${runFlag}`;
    case 'shipping':
      return `shipping:${view.receipt?.files.join(',') ?? ''}:${view.target ?? ''}:${runFlag}`;
    case 'shipped':
      return `shipped:${view.target ?? ''}:${view.headSha ?? ''}:${runFlag}`;
    case 'pull-request':
      return `pr:${view.prUrl}:${view.reason ?? ''}:${runFlag}`;
    case 'failed':
      return `failed:${view.target ?? ''}:${view.reason ?? ''}:${runFlag}`;
  }
}

function ChangesStateBridge({
  view,
  running,
  onSync,
}: {
  view: TaskShipView | null;
  running: boolean;
  onSync: (next: ChangesBridgeState) => void;
}) {
  const key = buildChangesViewKey(view, running);
  useEffect(() => {
    onSync({ key, view, running });
  }, [key, onSync, running, view]);
  return null;
}

interface StreamDependencies extends OarWorkerStreamDependencies {
  /** Session/runtime flags passed to the right-panel controls. */
  capabilities?: OarWorkerControlCapabilities | undefined;
}

export type TaskHeaderDirection = 'dirA' | 'dirB' | 'dirC';

const DEFAULT_HEADER_DIRECTION: TaskHeaderDirection = 'dirA';

export interface TaskStreamViewProps extends StreamDependencies {
  todo: TodoRecord;
  onBack: () => void;
  /** Closes the drawer, from the head's close button. */
  onClose: () => void;
  toolbarSlot: ReactNode;
  headerDirection?: TaskHeaderDirection;
  helpers?: readonly OarSession[] | undefined;
  initialHelper?: OarSession | null | undefined;
  openedHelperId?: string | null | undefined;
  onOpenHelper?: ((helper: OarSession | null) => void) | undefined;
  onStopHelper?: ((helperId: string) => void) | undefined;
  onSessionStopped?: ((sessionId: string) => void) | undefined;
}

function statusChipOf(
  status: OarStreamBadgeStatus | null,
): { tone: 'idle' | 'done' | 'failed'; label: string } | null {
  switch (status) {
    case 'running':
      return { tone: 'idle', label: '运行中' };
    case 'done':
      return { tone: 'done', label: '已完成' };
    case 'failed':
      return { tone: 'failed', label: '失败' };
    case 'cancelled':
      return { tone: 'idle', label: '已取消' };
    case 'limited':
      return { tone: 'idle', label: '额度用完' };
    default:
      return null;
  }
}

/**
 * An opened task in the drawer (C14): the drawer's one head row with back, the task's title, its model, its status and
 * 详情, then the task's conversation, the Coordinator's own one at the steps disclosure, its composer docked at the
 * bottom. The model is the Coordinator's model picker on the task's override: on a desktop it opens from the model's
 * mark in the head (the head row leaves no room for its name), on a phone from the composer's + menu.
 */
export function TaskStreamView({
  todo,
  onBack,
  onClose,
  toolbarSlot,
  headerDirection = DEFAULT_HEADER_DIRECTION,
  helpers = [],
  initialHelper = null,
  openedHelperId,
  onOpenHelper,
  onStopHelper,
  onSessionStopped,
  createController,
  createClientMessageId,
  capabilities,
}: TaskStreamViewProps) {
  const { t } = useI18n();
  const sessionId = oarSessionIdOfTodo(todo);
  const [streamStatus, setStreamStatus] = useState<OarStreamBadgeStatus | null>(null);
  const [internalHelper, setInternalHelper] = useState<OarSession | null>(initialHelper);
  const selectHelper = useCallback(
    (next: OarSession | null) => {
      setInternalHelper(next);
      onOpenHelper?.(next);
    },
    [onOpenHelper],
  );
  const activeHelperId =
    openedHelperId !== undefined ? openedHelperId : (internalHelper?.id ?? null);
  const openedHelper =
    activeHelperId === null
      ? null
      : (helpers.find((item) => item.id === activeHelperId) ??
        (internalHelper?.id === activeHelperId ? internalHelper : null));
  const stopWorker = useCallback(() => {
    if (sessionId === null) return;
    stopOarWorker(sessionId).then(
      (result) => {
        onSessionStopped?.(sessionId);
        if (!result.aborted) {
          toast(result.status === 'stopping' ? t('正在停止') : t('这次运行已结束'));
        }
      },
      (error: unknown) => toastError(t('停止失败，请重试。'), error),
    );
  }, [onSessionStopped, sessionId, t]);
  const workerStoppable =
    sessionId !== null &&
    (streamStatus === 'running' || (streamStatus === null && todo.phase === 'building'));
  const stopHelper = useCallback(
    (helperId: string) => {
      if (onStopHelper !== undefined) {
        onStopHelper(helperId);
        return;
      }
      stopOarWorker(helperId).then(
        (result) => {
          onSessionStopped?.(helperId);
          if (!result.aborted) {
            toast(result.status === 'stopping' ? t('正在停止') : t('这次运行已结束'));
          }
        },
        (error: unknown) => toastError(t('停止失败，请重试。'), error),
      );
    },
    [onSessionStopped, onStopHelper, t],
  );
  const narrow = useNarrow();
  const model = useTaskModelControl(sessionId === null ? null : todo.id);
  const headModel = useComposerModel(narrow ? null : model, narrow, { mark: true }).chip;
  const chip = statusChipOf(streamStatus);
  const [accountSwitch, setAccountSwitch] = useState<AccountSwitchRecord | null>(null);
  const account = useTaskAccount(sessionId, accountSwitch);
  const accountLine = taskAccountLine(account, t);
  // The 详情 link opens the one global RunTrace dialog on this OAR session,
  // exactly as the Coordinator's run links do.
  const traceId = sessionId ?? todo.id;
  const { live, teamId } = useLiveData();
  const project = useProjects(teamId, live, { includeArchived: true }).data?.find(
    (row) => row.id === todo.projectId,
  );
  const changesUiMode = useMemo(() => readChangesUiMode(), []);
  const [changesOpen, setChangesOpen] = useState(false);
  const [changesState, setChangesState] = useState<ChangesBridgeState>({
    key: 'none:0',
    view: null,
    running: false,
  });
  const syncChangesState = useCallback((next: ChangesBridgeState) => {
    setChangesState((prev) => (prev.key === next.key ? prev : next));
  }, []);
  useEffect(() => {
    setChangesOpen(false);
    setChangesState({ key: 'none:0', view: null, running: false });
  }, [todo.id]);
  useEffect(() => {
    if (changesState.view === null) setChangesOpen(false);
  }, [changesState.view]);
  useKeyCommand('task.back', () => {
    if (openedHelper !== null) {
      selectHelper(null);
      return;
    }
    onBack();
  });
  if (openedHelper !== null) {
    const modeKey = helperWorkspaceModeLabelKey(openedHelper.workspaceMode);
    const helperActive = isActiveHelperStatus(openedHelper.status);
    return (
      <div
        data-testid="helper-stream-view"
        data-session-id={openedHelper.id}
        data-helper-status={openedHelper.status}
        data-parent-session-id={openedHelper.parentSessionId ?? sessionId ?? ''}
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <DrawerHead toolbarSlot={toolbarSlot} onClose={onClose}>
          <IconTooltip
            label={t('返回')}
            side="bottom"
            trigger={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="helper-stream-back"
                aria-label={t('返回')}
                onClick={() => selectHelper(null)}
                className={PANE_ICON_BTN}
              />
            }
          >
            <ArrowLeft aria-hidden="true" {...TOOLBAR_GLYPH_OPEN} />
          </IconTooltip>
          <RuntimeBrandIcon runtime={openedHelper.runtime} />
          <h2
            data-testid="helper-stream-title"
            className="m-0 min-w-0 flex-1 truncate px-1 text-ui leading-5 font-medium text-foreground"
          >
            {runtimeDisplayName(openedHelper.runtime)}
          </h2>
          <span className="flex-none text-caption text-content-secondary">{t(modeKey)}</span>
          {helperActive && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="helper-stream-stop"
              aria-label={t('停止助手')}
              onClick={() => stopHelper(openedHelper.id)}
              className="h-7 flex-none gap-1 px-2 text-caption"
            >
              <Square aria-hidden="true" className="size-3" strokeWidth={1.75} />
              {t('停止')}
            </Button>
          )}
          <span data-testid="helper-stream-trace-link" className="flex-none">
            <RunTraceLink runId={openedHelper.id} appearance="toolbar" />
          </span>
        </DrawerHead>
        <p
          data-testid="helper-parent-link"
          className="m-0 flex h-6 flex-none items-center gap-1 truncate px-4 text-caption leading-5 text-content-secondary"
        >
          <button
            type="button"
            onClick={() => selectHelper(null)}
            className="min-w-0 truncate text-left text-content-secondary hover:text-foreground"
          >
            {t('属于：{parent}', { parent: todo.title })}
          </button>
        </p>
        <WorkerConversation
          key={openedHelper.id}
          sessionId={openedHelper.id}
          draftScope={`helper:${openedHelper.id}`}
          onStreamStatus={setStreamStatus}
          onStopped={onSessionStopped}
          {...(capabilities !== undefined ? { capabilities } : {})}
          {...(createController !== undefined ? { createController } : {})}
          {...(createClientMessageId !== undefined ? { createClientMessageId } : {})}
        />
      </div>
    );
  }

  return (
    <div
      data-testid="task-stream-view"
      data-session-id={sessionId ?? ''}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <DrawerHead toolbarSlot={toolbarSlot} onClose={onClose}>
        <IconTooltip
          label={t('返回')}
          side="bottom"
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="task-stream-back"
              aria-label={t('返回')}
              onClick={onBack}
              className={PANE_ICON_BTN}
            />
          }
        >
          <ArrowLeft aria-hidden="true" {...TOOLBAR_GLYPH_OPEN} />
        </IconTooltip>
        {headerDirection === 'dirC' ? (
          <div className="min-w-0 flex-1" />
        ) : (
          <h2
            data-testid="task-stream-title"
            className="m-0 min-w-0 flex-1 truncate px-1 text-ui leading-5 font-medium text-foreground"
          >
            {todo.title}
          </h2>
        )}
        {headModel}
        {sessionId !== null ? (
          chip !== null && (
            <span
              data-testid="task-stream-status"
              data-status={streamStatus ?? ''}
              className="flex-none"
            >
              <StatusChip tone={chip.tone} variant="inline">
                {t(chip.label)}
              </StatusChip>
            </span>
          )
        ) : (
          <span data-testid="task-stream-status" className="flex-none">
            <StatusChip tone="idle" variant="inline">
              {t(PHASE_UI[todo.phase].chip)}
            </StatusChip>
          </span>
        )}
        {workerStoppable && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="task-stream-stop"
            aria-label={t('停止任务')}
            onClick={stopWorker}
            className="h-7 flex-none gap-1 px-2 text-caption"
          >
            <Square aria-hidden="true" className="size-3" strokeWidth={1.75} />
            {t('停止')}
          </Button>
        )}
        {sessionId !== null && changesUiMode !== 'before' && changesState.view !== null && (
          <TaskChangesToggle
            view={changesState.view}
            open={changesOpen}
            onToggle={() => setChangesOpen((prev) => !prev)}
          />
        )}
        {sessionId !== null && (
          <span data-testid="task-stream-trace-link" className="flex-none">
            <RunTraceLink
              runId={traceId}
              appearance="toolbar"
              iconOnly={headerDirection === 'dirB'}
            />
          </span>
        )}
      </DrawerHead>
      {headerDirection === 'dirC' && (
        <div className="flex-none border-b border-border/60 px-4 pt-1 pb-2.5">
          <h2
            data-testid="task-stream-title"
            className="m-0 truncate text-title leading-6 font-semibold text-foreground"
          >
            {todo.title}
          </h2>
        </div>
      )}
      {sessionId !== null ? (
        <div
          data-testid="task-stream-panel"
          data-session-id={sessionId}
          className="relative flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden"
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <TaskAccountLine sessionId={sessionId} account={account} accountLine={accountLine} />
            <WorkerConversation
              key={sessionId}
              sessionId={sessionId}
              draftScope={`todo:${todo.id}`}
              onStreamStatus={setStreamStatus}
              account={account}
              onAccountSwitch={setAccountSwitch}
              model={model}
              helpers={helpers}
              onOpenHelper={selectHelper}
              onStopHelper={stopHelper}
              onStopped={onSessionStopped}
              changes={({ records, running }) => {
                const view = taskShipView({ ship: todo.ship, project, records });
                if (changesUiMode === 'before') {
                  return (
                    view !== null && (
                      <TaskShipBar
                        sessionId={sessionId}
                        view={view}
                        running={running}
                        shipAt={todo.ship?.at ?? null}
                      />
                    )
                  );
                }
                return (
                  <ChangesStateBridge view={view} running={running} onSync={syncChangesState} />
                );
              }}
              {...(capabilities !== undefined ? { capabilities } : {})}
              {...(createController !== undefined ? { createController } : {})}
              {...(createClientMessageId !== undefined ? { createClientMessageId } : {})}
            />
          </div>
          {changesUiMode !== 'before' && changesOpen && changesState.view !== null && (
            <TaskChangesPanel
              sessionId={sessionId}
              view={changesState.view}
              wrapLines={headerDirection === 'dirB'}
              onClose={() => setChangesOpen(false)}
            />
          )}
        </div>
      ) : (
        <EmptyState
          testId="task-stream-waiting"
          className="py-8"
          title={todo.title}
          description={t(PHASE_UI[todo.phase].chip)}
        />
      )}
    </div>
  );
}

export interface OpenedTaskDrawerProps extends StreamDependencies {
  todos: readonly TodoRecord[];
  openedTaskId: string | null;
  onOpenTask: (id: string | null) => void;
  onClose: () => void;
  toolbarSlot: ReactNode;
  helperSessions?: readonly OarSession[] | undefined;
  openedHelperId?: string | null | undefined;
  onOpenHelper?: ((helper: OarSession | null) => void) | undefined;
  onStopHelper?: ((helperId: string) => void) | undefined;
  onSessionStopped?: ((sessionId: string) => void) | undefined;
  /** The drawer as it is with no task open: its tabs and the section body. */
  children: ReactNode;
}

/**
 * While a task is open the drawer is that task's thread, its head and conversation in place of the drawer's tabs and
 * body; otherwise it is `children`. HomeC owns `openedTaskId`, so chat mentions and task clicks share one path into it.
 */
export function OpenedTaskDrawer({
  todos,
  openedTaskId,
  onOpenTask,
  onClose,
  toolbarSlot,
  helperSessions = [],
  openedHelperId,
  onOpenHelper,
  onStopHelper,
  onSessionStopped,
  children,
  createController,
  createClientMessageId,
  capabilities,
}: OpenedTaskDrawerProps) {
  const openedTodo =
    openedTaskId === null ? null : (todos.find((item) => item.id === openedTaskId) ?? null);
  if (openedTodo === null) return children;
  const parentSessionId = oarSessionIdOfTodo(openedTodo);
  const helpersByParent = groupHelpersByParent(helperSessions);
  const taskHelpers = parentSessionId === null ? [] : (helpersByParent.get(parentSessionId) ?? []);
  return (
    <TaskStreamView
      key={openedTodo.id}
      todo={openedTodo}
      onBack={() => {
        onOpenHelper?.(null);
        onOpenTask(null);
      }}
      onClose={onClose}
      toolbarSlot={toolbarSlot}
      helpers={taskHelpers}
      openedHelperId={openedHelperId}
      onOpenHelper={onOpenHelper}
      onStopHelper={onStopHelper}
      onSessionStopped={onSessionStopped}
      {...(capabilities !== undefined ? { capabilities } : {})}
      {...(createController !== undefined ? { createController } : {})}
      {...(createClientMessageId !== undefined ? { createClientMessageId } : {})}
    />
  );
}
