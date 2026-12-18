import type { AccountSwitchRecord, OarSession, StreamSummary } from '@cairn/shared';
import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { useSessionModelControl, useTaskModelControl } from '../api/conversation-model.js';
import { useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useComposerModel } from '../chief/composer-model-chip.js';
import { useTaskAccount } from '../components/accounts/task-account.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip, PANE_ICON_BTN, TOOLBAR_GLYPH_OPEN } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { StatusChip, type StatusTone } from '../components/ui/status-chip.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useFocusReturn } from '../hooks/focus-return.js';
import { useI18n } from '../i18n/provider.js';
import { useKeyCommand } from '../keymap/keymap.js';
import { helperWorkspaceModeLabelKey } from '../oar/helper-sessions.js';
import { RuntimeBrandIcon, runtimeDisplayName } from '../oar/runtime-brand-icon.js';
import { oarSessionIdOfTodo } from '../oar/session-link.js';
import type { OarWorkerControlCapabilities } from '../oar/stream-controller.js';
import type { OarWorkerChipStatus } from '../oar/stream-model.js';
import { useOarSessionStatus } from '../oar/use-session-status.js';
import type { OarWorkerStreamDependencies } from '../oar/use-worker-stream.js';
import { WorkerConversation } from '../oar/worker-conversation.js';
import { isEndPhase, taskStatus } from '../phase.js';
import { RunTraceLink } from '../runs/run-trace-link.js';
import { useTraceNav } from '../runs/trace-nav.js';
import { DrawerHead } from './drawer-head.js';
import { TaskChangesPanel, TaskChangesToggle } from './task-changes-panel.js';
import { type TaskShipView, taskShipView } from './task-ship.js';
import { failureCauseCopy } from './thread-copy.js';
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

export interface TaskStreamViewProps extends StreamDependencies {
  todo: TodoRecord;
  onBack: () => void;
  /** Closes the drawer, from the head's close button. */
  onClose: () => void;
  toolbarSlot: ReactNode;
  helpers?: readonly OarSession[] | undefined;
  initialHelper?: OarSession | null | undefined;
  onStopHelper?: ((helperId: string) => void) | undefined;
}

function headStatusOf(
  phase: TodoRecord['phase'],
  status: OarWorkerChipStatus | null,
  shipping: boolean,
): { tone: StatusTone; label: string } | null {
  if (shipping) {
    return { tone: 'running', label: '合并中' };
  }
  const ended = (end: TodoRecord['phase']) => {
    const { tone, word } = taskStatus(end);
    return { tone, label: word };
  };
  if (isEndPhase(phase) && status !== 'running') return ended(phase);
  switch (status) {
    case 'running':
      return { tone: 'running', label: '运行中' };
    case 'waiting_merge':
      return ended('waiting_merge');
    case 'done':
      return ended('done');
    case 'failed':
      return ended('failed');
    case 'cancelled':
      return ended('stopped');
    case 'limited':
      return { tone: 'confirm', label: '额度用完' };
    case 'waiting_runner':
      return { tone: 'idle', label: '等待执行机上线' };
    default:
      return null;
  }
}

function HeadStatus({ tone, label, status }: { tone: StatusTone; label: string; status?: string }) {
  return (
    <span
      data-testid="task-stream-status"
      {...(status !== undefined ? { 'data-status': status } : {})}
      className="flex flex-none"
    >
      <StatusChip tone={tone} variant="inline">
        {label}
      </StatusChip>
    </span>
  );
}

function TaskRunEnded({ todo, runId }: { todo: TodoRecord; runId: string }) {
  const { t } = useI18n();
  const trace = useTraceNav();
  return (
    <EmptyState
      testId="task-stream-ended"
      className="py-8"
      title={todo.phase === 'failed' ? t(failureCauseCopy(todo)) : t(taskStatus(todo.phase).word)}
      description={t('没有可看的步骤，点「详情」查看运行记录。')}
      action={{
        label: t('详情'),
        testId: 'task-stream-ended-trace',
        onClick: () => trace.open(runId),
      }}
    />
  );
}

function TaskWithoutSession({ todo }: { todo: TodoRecord }) {
  const { t } = useI18n();
  if (todo.latestBuildId !== null) return <TaskRunEnded todo={todo} runId={todo.latestBuildId} />;
  return (
    <EmptyState
      testId="task-stream-waiting"
      className="py-8"
      title={todo.title}
      description={t(taskStatus(todo.phase).word)}
    />
  );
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
  helpers = [],
  initialHelper = null,
  onStopHelper,
  createController,
  createClientMessageId,
  capabilities,
}: TaskStreamViewProps) {
  const { t } = useI18n();
  const [streamStatus, setStreamStatus] = useState<OarWorkerChipStatus | null>(null);
  const [openedHelper, setOpenedHelper] = useState<OarSession | null>(initialHelper);
  const sessionId = oarSessionIdOfTodo(todo);
  const sessionStatus = useOarSessionStatus(sessionId);
  const helperSessionStatus = useOarSessionStatus(openedHelper?.id ?? null);
  const narrow = useNarrow();
  const model = useTaskModelControl(todo.id);
  const headModel = useComposerModel(narrow && sessionId !== null ? null : model, narrow, {
    mark: sessionId === null ? true : 'compact',
  }).chip;
  const helperModel = useSessionModelControl(openedHelper?.id ?? null);
  const helperHeadModel = useComposerModel(narrow ? null : helperModel, narrow, {
    mark: 'compact',
  }).chip;
  const [changesOpen, setChangesOpen] = useState(false);
  const [changesState, setChangesState] = useState<ChangesBridgeState>({
    key: 'none:0',
    view: null,
    running: false,
  });
  const shipping = todo.ship?.state === 'shipping' || changesState.view?.state === 'shipping';
  const chip = headStatusOf(todo.phase, streamStatus, shipping);
  const [accountSwitch, setAccountSwitch] = useState<AccountSwitchRecord | null>(null);
  const account = useTaskAccount(sessionId, accountSwitch);
  // The 详情 link opens the one global RunTrace dialog on this OAR session,
  // exactly as the Coordinator's run links do.
  const traceId = sessionId ?? todo.id;
  const { live, teamId } = useLiveData();
  const project = useProjects(teamId, live, { includeArchived: true }).data?.find(
    (row) => row.id === todo.projectId,
  );
  const syncChangesState = useCallback((next: ChangesBridgeState) => {
    setChangesState((prev) => (prev.key === next.key ? prev : next));
  }, []);
  const renderChanges = useCallback(
    ({ summary, running }: { summary: StreamSummary | null; running: boolean }) => {
      if (sessionId === null) return null;
      const view = taskShipView({ ship: todo.ship, project, latest: summary?.gitReceipt ?? null });
      return <ChangesStateBridge view={view} running={running} onSync={syncChangesState} />;
    },
    [project, sessionId, syncChangesState, todo.ship],
  );
  useEffect(() => {
    setChangesOpen(false);
    setChangesState({ key: 'none:0', view: null, running: false });
  }, [todo.id]);
  useEffect(() => {
    if (changesState.view === null) setChangesOpen(false);
  }, [changesState.view]);
  useFocusReturn(openedHelper !== null, () =>
    document.querySelector<HTMLElement>('[data-testid="task-stream-back"]'),
  );
  useKeyCommand('task.back', () => {
    if (openedHelper !== null) {
      setOpenedHelper(null);
      return;
    }
    onBack();
  });
  if (openedHelper !== null) {
    const modeKey = helperWorkspaceModeLabelKey(openedHelper.workspaceMode);
    return (
      <div
        data-testid="helper-stream-view"
        data-session-id={openedHelper.id}
        data-parent-session-id={openedHelper.parentSessionId ?? sessionId ?? ''}
        className="@container/task-view flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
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
                onClick={() => setOpenedHelper(null)}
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
          {helperHeadModel}
          <span className="flex-none text-caption text-content-secondary">{t(modeKey)}</span>
          <span data-testid="helper-stream-trace-link" className="flex-none">
            <RunTraceLink runId={openedHelper.id} appearance="toolbar" iconOnly />
          </span>
        </DrawerHead>
        <p
          data-testid="helper-parent-link"
          className="m-0 flex h-6 flex-none items-center gap-1 truncate px-4 text-caption leading-5 text-content-secondary"
        >
          <button
            type="button"
            onClick={() => setOpenedHelper(null)}
            className="min-w-0 truncate text-left text-content-secondary hover:text-foreground"
          >
            {t('属于：{parent}', { parent: todo.title })}
          </button>
        </p>
        <WorkerConversation
          key={openedHelper.id}
          sessionId={openedHelper.id}
          draftScope={`helper:${openedHelper.id}`}
          sessionStatus={helperSessionStatus}
          onStreamStatus={setStreamStatus}
          model={helperModel}
          rateLimited={helperModel?.model?.out != null}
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
      className="@container/task-view flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <DrawerHead
        toolbarSlot={toolbarSlot}
        subRow={
          <h2
            data-testid="task-stream-title"
            title={todo.title}
            className="m-0 w-full min-w-0 truncate text-ui leading-5 font-semibold text-foreground"
          >
            {todo.title}
          </h2>
        }
        onClose={onClose}
      >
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
        <span className="flex-1" />
        {headModel}
        {sessionId !== null ? (
          chip !== null && (
            <HeadStatus tone={chip.tone} label={t(chip.label)} status={streamStatus ?? ''} />
          )
        ) : (
          <HeadStatus tone={taskStatus(todo.phase).tone} label={t(taskStatus(todo.phase).word)} />
        )}
        {sessionId !== null && changesState.view !== null && (
          <TaskChangesToggle
            view={changesState.view}
            open={changesOpen}
            onToggle={() => setChangesOpen((prev) => !prev)}
          />
        )}
        {sessionId !== null && (
          <span data-testid="task-stream-trace-link" className="flex-none">
            <RunTraceLink runId={traceId} appearance="toolbar" iconOnly />
          </span>
        )}
      </DrawerHead>
      {sessionId !== null ? (
        <div
          data-testid="task-stream-panel"
          data-session-id={sessionId}
          className="relative flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden"
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <WorkerConversation
              key={sessionId}
              sessionId={sessionId}
              draftScope={`todo:${todo.id}`}
              taskPhase={todo.phase}
              sessionStatus={sessionStatus}
              onStreamStatus={setStreamStatus}
              account={account}
              onAccountSwitch={setAccountSwitch}
              model={model}
              rateLimited={streamStatus === 'limited' || model?.model?.out != null}
              helpers={helpers}
              onOpenHelper={setOpenedHelper}
              onStopHelper={onStopHelper}
              changes={renderChanges}
              endedEmpty={<TaskRunEnded todo={todo} runId={traceId} />}
              {...(capabilities !== undefined ? { capabilities } : {})}
              {...(createController !== undefined ? { createController } : {})}
              {...(createClientMessageId !== undefined ? { createClientMessageId } : {})}
            />
          </div>
          {changesOpen && changesState.view !== null && (
            <TaskChangesPanel
              sessionId={sessionId}
              view={changesState.view}
              onClose={() => setChangesOpen(false)}
            />
          )}
        </div>
      ) : (
        <TaskWithoutSession todo={todo} />
      )}
    </div>
  );
}

export interface OpenedTaskDrawerProps extends StreamDependencies {
  todos: readonly TodoRecord[];
  archivedTodos?: readonly TodoRecord[] | undefined;
  openedTaskId: string | null;
  onOpenTask: (id: string | null) => void;
  onClose: () => void;
  toolbarSlot: ReactNode;
  /** The drawer as it is with no task open: its tabs and the section body. */
  children: ReactNode;
}

/**
 * While a task is open the drawer is that task's thread, its head and conversation in place of the drawer's tabs and
 * body; otherwise it is `children`. HomeC owns `openedTaskId`, so chat mentions and task clicks share one path into it.
 */
export function OpenedTaskDrawer({
  todos,
  archivedTodos,
  openedTaskId,
  onOpenTask,
  onClose,
  toolbarSlot,
  children,
  createController,
  createClientMessageId,
  capabilities,
}: OpenedTaskDrawerProps) {
  const openedTodo =
    openedTaskId === null
      ? null
      : (todos.find((item) => item.id === openedTaskId) ??
        archivedTodos?.find((item) => item.id === openedTaskId) ??
        null);
  if (openedTodo === null) return children;
  return (
    <TaskStreamView
      key={openedTodo.id}
      todo={openedTodo}
      onBack={() => onOpenTask(null)}
      onClose={onClose}
      toolbarSlot={toolbarSlot}
      {...(capabilities !== undefined ? { capabilities } : {})}
      {...(createController !== undefined ? { createController } : {})}
      {...(createClientMessageId !== undefined ? { createClientMessageId } : {})}
    />
  );
}
