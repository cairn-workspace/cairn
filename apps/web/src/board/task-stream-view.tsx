import type { ModelRef } from '@cairn/shared';
import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useModelCatalog } from '../api/conversation-model.js';
import { modelNameOf, optionOf } from '../chief/model-pane-data.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip, PANE_ICON_BTN, TOOLBAR_GLYPH_OPEN } from '../components/icon-tooltip.js';
import { modelMarkFor } from '../components/model-identity.js';
import { Button } from '../components/ui/button.js';
import { StatusChip } from '../components/ui/status-chip.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { useKeyCommand } from '../keymap/keymap.js';
import { oarSessionIdOfTodo } from '../oar/session-link.js';
import type { OarWorkerControlCapabilities } from '../oar/stream-controller.js';
import type { OarStreamBadgeStatus } from '../oar/stream-model.js';
import type { OarWorkerStreamDependencies } from '../oar/use-worker-stream.js';
import { WorkerConversation } from '../oar/worker-conversation.js';
import { PHASE_UI } from '../phase.js';
import { RunTraceLink } from '../runs/run-trace-link.js';
import { DrawerHead } from './drawer-head.js';
import { useNarrow } from './use-narrow.js';

interface StreamDependencies extends OarWorkerStreamDependencies {
  /** Session/runtime flags passed to the right-panel controls. */
  capabilities?: OarWorkerControlCapabilities | undefined;
}

export interface TaskStreamViewProps extends StreamDependencies {
  todo: TodoRecord;
  onBack: () => void;
  /** Closes the drawer, from the head's close button. */
  onClose: () => void;
  /** The folded sidebar's toolbar, at the head's start (`SheetToolbarSlot`). */
  toolbarSlot: ReactNode;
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

/**
 * The model a task runs on, in its head on a desktop: its mark, named by the tooltip, read-only, since a task keeps the
 * model it started on (C25). The drawer's head row leaves no room for the name beside the title; a phone head has none
 * for the mark either, and 详情 lists the models there.
 */
function TaskModel({ model }: { model: ModelRef }) {
  const { t } = useI18n();
  const { options } = useModelCatalog();
  const narrow = useNarrow();
  if (narrow) return null;
  const name = modelNameOf(model, options) ?? model.modelId;
  const Mark = modelMarkFor(
    optionOf(model, options) ?? { runtime: model.provider, modelId: model.modelId },
  );
  return (
    <IconTooltip
      label={t('任务的模型：{model}', { model: name })}
      side="bottom"
      trigger={
        <span
          data-testid="task-model"
          role="img"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users reach the name the tooltip shows.
          tabIndex={0}
          className="grid size-7 flex-none place-items-center rounded-(--radius-control) text-content-secondary outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring)"
        />
      }
    >
      <Mark aria-hidden className="size-4" />
    </IconTooltip>
  );
}

/**
 * An opened task in the drawer (C14): the drawer's one head row with back, the task's title, its model, its status and
 * 详情, then the task's conversation, the Coordinator's own one at the steps disclosure, its composer docked at the
 * bottom.
 */
export function TaskStreamView({
  todo,
  onBack,
  onClose,
  toolbarSlot,
  createController,
  createClientMessageId,
  capabilities,
}: TaskStreamViewProps) {
  const { t } = useI18n();
  const [streamStatus, setStreamStatus] = useState<OarStreamBadgeStatus | null>(null);
  const [model, setModel] = useState<ModelRef | null>(null);
  const sessionId = oarSessionIdOfTodo(todo);
  const chip = statusChipOf(streamStatus);
  // The 详情 link opens the one global RunTrace dialog on this OAR session,
  // exactly as the Coordinator's run links do.
  const traceId = sessionId ?? todo.id;
  useKeyCommand('task.back', () => onBack());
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
        <h2
          data-testid="task-stream-title"
          className="m-0 min-w-0 flex-1 truncate px-1 text-ui leading-5 font-medium text-foreground"
        >
          {todo.title}
        </h2>
        {sessionId !== null && model !== null && <TaskModel model={model} />}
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
      </DrawerHead>
      {sessionId !== null ? (
        <div
          data-testid="task-stream-panel"
          data-session-id={sessionId}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <WorkerConversation
            key={sessionId}
            sessionId={sessionId}
            draftScope={`todo:${todo.id}`}
            onStreamStatus={setStreamStatus}
            onModel={setModel}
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

export interface OpenedTaskDrawerProps extends StreamDependencies {
  todos: readonly TodoRecord[];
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
    openedTaskId === null ? null : (todos.find((item) => item.id === openedTaskId) ?? null);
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
