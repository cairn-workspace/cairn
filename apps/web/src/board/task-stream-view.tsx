import { ArrowLeft } from 'lucide-react';
import { useEffect, useState } from 'react';
import { EmptyState } from '../components/empty-state.js';
import { Button } from '../components/ui/button.js';
import { StatusChip } from '../components/ui/status-chip.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { oarSessionIdOfTodo } from '../oar/session-link.js';
import type {
  OarWorkerControlCapabilities,
  OarWorkerStreamController,
  OarWorkerStreamControllerOptions,
} from '../oar/stream-controller.js';
import type { OarStreamBadgeStatus } from '../oar/stream-model.js';
import { OarWorkerStreamPanel } from '../oar/worker-stream-panel.js';
import { isEditableTarget } from '../overlay/hotkeys.js';
import { PHASE_UI } from '../phase.js';
import { RunTraceLink } from '../runs/run-trace-link.js';
import { hasBlockingLayer } from './artifact/viewers/zoom.js';
import { TasksPanel, type TasksPanelProps } from './tasks-panel.js';

interface StreamDependencies {
  /** Test seam; production uses the panel's shared OAR controller and transport. */
  createController?: (options: OarWorkerStreamControllerOptions) => OarWorkerStreamController;
  createClientMessageId?: () => string;
  /** Session/runtime flags passed to the right-panel controls. */
  capabilities?: OarWorkerControlCapabilities | undefined;
}

export interface TaskStreamViewProps extends StreamDependencies {
  todo: TodoRecord;
  onBack: () => void;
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
    default:
      return null;
  }
}

/** The task detail shown in the right-hand tasks pane, with its live worker stream. */
export function TaskStreamView({
  todo,
  onBack,
  createController,
  createClientMessageId,
  capabilities,
}: TaskStreamViewProps) {
  const { t } = useI18n();
  const [streamStatus, setStreamStatus] = useState<OarStreamBadgeStatus | null>(null);
  const sessionId = oarSessionIdOfTodo(todo);
  const chip = statusChipOf(streamStatus);
  // The 详情 link opens the one global RunTrace dialog on this OAR session,
  // exactly as the Coordinator's run links do.
  const traceId = sessionId ?? todo.id;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        isEditableTarget(event.target) ||
        hasBlockingLayer()
      ) {
        return;
      }
      event.preventDefault();
      onBack();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onBack]);
  return (
    <div
      data-testid="task-stream-view"
      data-session-id={sessionId ?? ''}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <header className="flex h-12 flex-none items-center gap-2 border-b border-border px-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="task-stream-back"
          onClick={onBack}
          className="flex-none gap-1 text-ui text-content-secondary"
        >
          <ArrowLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
          {t('返回')}
        </Button>
        <h2
          data-testid="task-stream-title"
          className="m-0 min-w-0 flex-1 truncate text-ui font-medium text-foreground"
        >
          {todo.title}
        </h2>
        {sessionId !== null ? (
          chip !== null && (
            <span
              data-testid="task-stream-status"
              data-status={streamStatus ?? ''}
              className="flex-none"
            >
              <StatusChip tone={chip.tone}>{t(chip.label)}</StatusChip>
            </span>
          )
        ) : (
          <span data-testid="task-stream-status" className="flex-none">
            <StatusChip tone="idle">{t(PHASE_UI[todo.phase].chip)}</StatusChip>
          </span>
        )}
        {sessionId !== null && (
          <span data-testid="task-stream-trace-link" className="flex-none">
            <RunTraceLink runId={traceId} />
          </span>
        )}
      </header>
      {sessionId !== null ? (
        <div
          data-testid="task-stream-panel"
          data-session-id={sessionId}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <OarWorkerStreamPanel
            sessionId={sessionId}
            onStreamStatus={setStreamStatus}
            {...(capabilities !== undefined ? { capabilities } : {})}
            {...(createController !== undefined ? { createController } : {})}
            {...(createClientMessageId !== undefined ? { createClientMessageId } : {})}
          />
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

export interface TasksPaneBodyProps extends StreamDependencies {
  todos: readonly TodoRecord[];
  openedTaskId: string | null;
  onOpenTask: (id: string | null) => void;
  panel: Omit<TasksPanelProps, 'onOpenThread'>;
}

/**
 * The tasks pane is either the list or the selected task's detail. HomeC owns
 * `openedTaskId` so chat mentions and task clicks share one path into it.
 */
export function TasksPaneBody({
  todos,
  openedTaskId,
  onOpenTask,
  panel,
  createController,
  createClientMessageId,
  capabilities,
}: TasksPaneBodyProps) {
  const openedTodo =
    openedTaskId === null ? null : (todos.find((item) => item.id === openedTaskId) ?? null);
  if (openedTodo !== null) {
    return (
      <TaskStreamView
        todo={openedTodo}
        onBack={() => onOpenTask(null)}
        {...(capabilities !== undefined ? { capabilities } : {})}
        {...(createController !== undefined ? { createController } : {})}
        {...(createClientMessageId !== undefined ? { createClientMessageId } : {})}
      />
    );
  }
  return <TasksPanel {...panel} onOpenThread={(id) => onOpenTask(id)} />;
}
