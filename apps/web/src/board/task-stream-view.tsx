import type { AccountSwitchRecord, StreamSummary } from '@cairn/shared';
import { cn } from 'cn';
import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { useTaskModelControl } from '../api/conversation-model.js';
import { useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useTaskAccount } from '../components/accounts/task-account.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip, PANE_ICON_BTN, TOOLBAR_GLYPH_OPEN } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { StatusChip, type StatusTone } from '../components/ui/status-chip.js';
import { useComposerModel } from '../coordinator/composer-model-chip.js';
import { useI18n } from '../i18n/provider.js';
import { useKeyCommand } from '../keymap/keymap.js';
import { oarSessionIdOfTodo, priorOarSessionIdsOfTodo } from '../oar/session-link.js';
import type { OarWorkerControlCapabilities } from '../oar/stream-controller.js';
import type { OarStreamBadgeStatus } from '../oar/stream-model.js';
import { useOarSessionStatus } from '../oar/use-session-status.js';
import type { OarWorkerStreamDependencies } from '../oar/use-worker-stream.js';
import { WorkerConversation } from '../oar/worker-conversation.js';
import { composeColumn } from '../overlay/compose-column.js';
import { isEndPhase, taskStatus } from '../phase.js';
import type { TodoRecord } from '../types/records.js';
import { ArtifactScopeContext } from './artifact/artifact-scope.js';
import { DrawerHead } from './drawer-head.js';
import { quotaWaitWord, STATUS_WORDS, type StatusWord } from './status-words.js';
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
    case 'queued':
      return `queued:${view.receipt?.files.join(',') ?? ''}:${view.target ?? ''}:${view.ahead}:${runFlag}`;
    case 'shipping':
      return `shipping:${view.receipt?.files.join(',') ?? ''}:${view.target ?? ''}:${runFlag}`;
    case 'shipped':
      return `shipped:${view.target ?? ''}:${view.headSha ?? ''}:${runFlag}`;
    case 'pull-request':
      return `pr:${view.prUrl}:${view.reason ?? ''}:${runFlag}`;
    case 'failed':
      return `failed:${view.target ?? ''}:${view.reason ?? ''}:${runFlag}`;
    case 'stuck':
      return `stuck:${view.receipt?.headSha ?? ''}:${view.conflictFiles.join(',')}:${view.reason}:${runFlag}`;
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
  docked?: boolean;
  covered?: boolean;
  onBack: () => void;
  /** Closes the drawer, from the head's close button. */
  onClose: () => void;
  toolbarSlot: ReactNode;
}

export function headStatusOf(
  todo: Pick<TodoRecord, 'phase' | 'waitingOn' | 'ship' | 'mergeConflict' | 'quotaWait'>,
  status: OarStreamBadgeStatus | null,
  changesShipping: boolean,
): { tone: StatusTone; label: StatusWord } | null {
  const { phase } = todo;
  const catchingUp = todo.mergeConflict?.state === 'handing_back';
  if ((todo.ship?.state === 'shipping' && !catchingUp) || changesShipping) {
    return { tone: 'running', label: STATUS_WORDS.merging };
  }
  if (todo.ship?.state === 'queued' && todo.waitingOn?.on !== 'machine') {
    return { tone: 'idle', label: STATUS_WORDS.mergeQueued };
  }
  const phaseStatus = (of: TodoRecord['phase']) => {
    const { tone, word } = taskStatus(of);
    return { tone, label: word };
  };
  if (isEndPhase(phase) && status !== 'running') return phaseStatus(phase);
  if (todo.waitingOn?.on === 'machine' && (status === 'running' || status === null)) {
    return { tone: 'idle', label: STATUS_WORDS.waitingMachine };
  }
  if (phase === 'queued' && status === null) return phaseStatus('queued');
  switch (status) {
    case 'running':
      return phaseStatus('building');
    case 'waiting_merge':
      return phaseStatus('waiting_merge');
    case 'done':
      return phaseStatus('done');
    case 'failed':
      return phaseStatus('failed');
    case 'cancelled':
      return phaseStatus('stopped');
    case 'limited':
      return { tone: 'confirm', label: quotaWaitWord(todo.quotaWait?.kind ?? 'quota') };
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

function TaskRunEnded({ todo }: { todo: TodoRecord }) {
  const { t } = useI18n();
  return (
    <EmptyState
      testId="task-stream-ended"
      className="py-8"
      title={todo.phase === 'failed' ? t(failureCauseCopy(todo)) : t(taskStatus(todo.phase).word)}
      description={t('没有可看的步骤。')}
    />
  );
}

function TaskWithoutSession({ todo }: { todo: TodoRecord }) {
  const { t } = useI18n();
  if (todo.latestBuildId !== null) return <TaskRunEnded todo={todo} />;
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
 * An opened task in the drawer (C14): the drawer's one head row with back, the task's title, its status and 详情, then
 * the task's conversation, the Coordinator's own one at the steps disclosure, its composer docked at the bottom. The
 * model is picked in the composer like the Coordinator's; a task not yet started has no composer, so its head carries
 * the model picker instead.
 */
export function TaskStreamView({
  todo,
  docked = false,
  covered = false,
  onBack,
  onClose,
  toolbarSlot,
  createController,
  createClientMessageId,
  capabilities,
}: TaskStreamViewProps) {
  const { t } = useI18n();
  const [streamStatus, setStreamStatus] = useState<OarStreamBadgeStatus | null>(null);
  const sessionId = oarSessionIdOfTodo(todo);
  const priorKey = priorOarSessionIdsOfTodo(todo).join('\n');
  const priorSessionIds = useMemo(() => (priorKey === '' ? [] : priorKey.split('\n')), [priorKey]);
  const sessionStatus = useOarSessionStatus(sessionId);
  const narrow = useNarrow();
  const model = useTaskModelControl(todo.id);
  const notStartedModel = useComposerModel(sessionId === null ? model : null, narrow, {
    mark: true,
  }).chip;
  const [changesOpen, setChangesOpen] = useState(false);
  const [changesState, setChangesState] = useState<ChangesBridgeState>({
    key: 'none:0',
    view: null,
    running: false,
  });
  const chip = headStatusOf(todo, streamStatus, changesState.view?.state === 'shipping');
  const [accountSwitch, setAccountSwitch] = useState<AccountSwitchRecord | null>(null);
  const account = useTaskAccount(sessionId, accountSwitch);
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
      const view = taskShipView({
        ship: todo.ship,
        project,
        latest: summary?.gitReceipt ?? null,
        conflict: todo.mergeConflict,
      });
      return <ChangesStateBridge view={view} running={running} onSync={syncChangesState} />;
    },
    [project, sessionId, syncChangesState, todo.ship, todo.mergeConflict],
  );
  useEffect(() => {
    setChangesOpen(false);
    setChangesState({ key: 'none:0', view: null, running: false });
  }, [todo.id]);
  useEffect(() => {
    if (changesState.view === null) setChangesOpen(false);
  }, [changesState.view]);
  useKeyCommand('task.back', onBack, !covered);
  return (
    <div
      {...composeColumn}
      data-testid="task-stream-view"
      data-session-id={sessionId ?? ''}
      className="@container/task-view flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <DrawerHead
        toolbarSlot={toolbarSlot}
        onClose={docked ? onBack : onClose}
        closeLabel={docked ? t('收起') : t('关闭')}
        closeTestId={docked ? 'task-stream-back' : 'side-panel-close'}
      >
        {!docked && (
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
        )}
        <h2
          data-testid="task-stream-title"
          title={todo.title}
          className={cn(
            'm-0 min-w-10 flex-1 truncate text-ui leading-5 font-medium text-foreground',
            docked ? 'pr-1 pl-1.5' : 'px-1',
          )}
        >
          {todo.title}
        </h2>
        {notStartedModel}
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
      </DrawerHead>
      {sessionId !== null ? (
        <div
          data-testid="task-stream-panel"
          data-session-id={sessionId}
          className="relative flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden"
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <ArtifactScopeContext.Provider value={todo.id}>
              <WorkerConversation
                key={sessionId}
                sessionId={sessionId}
                priorSessionIds={priorSessionIds}
                draftScope={`todo:${todo.id}`}
                taskPhase={todo.phase}
                sessionStatus={sessionStatus}
                onStreamStatus={setStreamStatus}
                account={account}
                onAccountSwitch={setAccountSwitch}
                model={model}
                rateLimited={streamStatus === 'limited' || model?.model?.out != null}
                changes={renderChanges}
                endedEmpty={<TaskRunEnded todo={todo} />}
                {...(capabilities !== undefined ? { capabilities } : {})}
                {...(createController !== undefined ? { createController } : {})}
                {...(createClientMessageId !== undefined ? { createClientMessageId } : {})}
              />
            </ArtifactScopeContext.Provider>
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
  covered?: boolean;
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
  covered = false,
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
      covered={covered}
      onBack={() => onOpenTask(null)}
      onClose={onClose}
      toolbarSlot={toolbarSlot}
      {...(capabilities !== undefined ? { capabilities } : {})}
      {...(createController !== undefined ? { createController } : {})}
      {...(createClientMessageId !== undefined ? { createClientMessageId } : {})}
    />
  );
}
