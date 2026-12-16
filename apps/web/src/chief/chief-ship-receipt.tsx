import type { TaskShipConflictReason } from '@cairn/shared';
import { cn } from 'cn';
import { GitBranch } from 'lucide-react';
import { useState } from 'react';
import { clockTime } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import {
  FINAL_SHIP_CONFLICTS,
  pullRequestNumber,
  SHIP_CONFLICT_WORDS,
} from '../board/task-ship.js';
import { ThreadLink } from '../board/thread-link.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError } from '../components/ui/toaster.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { TaskGlyph } from '../detail/segments.js';
import { useI18n } from '../i18n/provider.js';
import { shipOarSession, taskShipConflictOf } from '../oar/api.js';
import type { ChiefDeliveryShipItem, DeliveryTodo, PendingMergeItem } from './chief-delivery.js';

export function ChiefShipReceipt({
  item,
  onFixtureShip,
  readOnly = false,
}: {
  item: ChiefDeliveryShipItem;
  onFixtureShip?: ((todoId: string, target: string | null) => void) | undefined;
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const { todo, sessionId, view, running, shipAt } = item;
  const [pressed, setPressed] = useState<{ shipAt: number | null } | null>(null);
  const moment = `${shipAt ?? ''}:${running}:${view.state}`;
  const [refusal, setRefusal] = useState<{ reason: TaskShipConflictReason; moment: string } | null>(
    null,
  );
  const refused = refusal !== null && refusal.moment === moment ? refusal.reason : null;
  const pending =
    pressed !== null &&
    pressed.shipAt === shipAt &&
    (view.state === 'ready' || view.state === 'failed');
  const busy = pending || view.state === 'shipping';
  const waiting = running && !busy;
  const target = 'target' in view ? view.target : null;

  const press = () => {
    if (readOnly || running || busy) return;
    setRefusal(null);
    setPressed({ shipAt });
    if (!live && onFixtureShip !== undefined) {
      onFixtureShip(todo.id, target);
      return;
    }
    shipOarSession(sessionId).then(
      () => undefined,
      (error: unknown) => {
        setPressed(null);
        const reason = taskShipConflictOf(error);
        if (reason !== null) setRefusal({ reason, moment });
        else toastError(t('未能开始合并，请重试。'), error);
      },
    );
  };

  const showButton =
    !readOnly &&
    (view.state === 'ready' || view.state === 'failed') &&
    !busy &&
    !(refused !== null && FINAL_SHIP_CONFLICTS.has(refused));
  const actionLabel =
    view.state === 'failed'
      ? t('重试')
      : view.state === 'ready' && view.custom
        ? t('合并')
        : target === null || target === 'main'
          ? t('合并到 main')
          : t('合并到 {target}', { target });

  const actionButton = showButton ? (
    <button
      type="button"
      data-testid="chief-ship-button"
      aria-disabled={waiting || undefined}
      onClick={press}
      className={cn(
        'inline pointer-coarse:inline-flex pointer-coarse:h-11 pointer-coarse:items-center cursor-pointer appearance-none border-0 bg-transparent p-0 align-baseline font-inherit text-[length:inherit] leading-[inherit] font-normal text-(--chat-link) underline decoration-(--chat-link)/40 underline-offset-3 hover:decoration-(--chat-link) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        waiting && 'cursor-default text-content-faint no-underline hover:no-underline',
      )}
    >
      {actionLabel}
    </button>
  ) : null;

  const wrappedButton =
    actionButton === null ? null : waiting ? (
      <Tooltip>
        <TooltipTrigger render={<span className="inline" />}>{actionButton}</TooltipTrigger>
        <TooltipContent>{t('任务运行结束后才能合并')}</TooltipContent>
      </Tooltip>
    ) : (
      actionButton
    );

  const inlineBody = (() => {
    if (refused !== null && !busy) {
      return <span className="text-content-secondary">{t(SHIP_CONFLICT_WORDS[refused])}</span>;
    }
    if (busy) {
      return (
        <span className="inline text-content-secondary">
          <RingSpinner className="mr-1 inline-block size-3 align-[-0.12em]" />
          <span>
            {target === null || target === 'main'
              ? t('正在合并…')
              : t('正在合并到 {target}…', { target })}
          </span>
        </span>
      );
    }
    switch (view.state) {
      case 'ready':
        return wrappedButton;
      case 'shipped':
        return (
          <span className="inline text-content-secondary">
            <span>
              {target === null || target === 'main'
                ? t('已合入 main')
                : t('已合入 {target}', { target })}
            </span>
            {view.headSha !== null && (
              <>
                <span> · </span>
                <span className="select-text font-mono text-[0.92em]" title={view.headSha}>
                  {view.headSha.slice(0, 7)}
                </span>
              </>
            )}
          </span>
        );
      case 'pull-request': {
        const prNum = pullRequestNumber(view.prUrl);
        return (
          <span className="inline text-content-secondary">
            <span>{t('已创建')} </span>
            <a
              href={view.prUrl}
              target="_blank"
              rel="noreferrer"
              className="text-(--chat-link) underline decoration-(--chat-link)/40 underline-offset-3 hover:decoration-(--chat-link)"
            >
              {prNum === null ? t('PR 链接') : t('PR #{n}', { n: prNum })}
            </a>
          </span>
        );
      }
      case 'failed':
        return (
          <span className="inline">
            <span className="text-destructive">{t('合并失败')}</span>
            {wrappedButton !== null && (
              <>
                <span>，</span>
                {wrappedButton}
              </>
            )}
          </span>
        );
    }
  })();

  return (
    <span
      data-testid="chief-ship-receipt"
      data-todo-id={todo.id}
      data-state={busy ? 'shipping' : view.state}
      role="status"
      className="inline select-none tabular-nums"
    >
      <span data-testid="chief-ship-summary" className="inline">
        {inlineBody}
      </span>
      {(view.state === 'failed' || view.state === 'pull-request') && view.reason !== null && (
        <span
          data-testid="task-ship-reason"
          className="mt-1 block select-text text-caption leading-5 text-pretty text-content-secondary [overflow-wrap:anywhere]"
        >
          {view.reason}
        </span>
      )}
    </span>
  );
}

export function DeliveryTurnAnchor({
  todo,
  projectName,
  createdAt,
}: {
  todo: DeliveryTodo;
  projectName: string | null;
  createdAt?: number | undefined;
}) {
  return (
    <div
      data-testid="chief-delivery-anchor"
      className="mb-1.5 flex w-full min-w-0 items-center gap-2 text-caption text-content-secondary tabular-nums"
    >
      <TaskGlyph phase={todo.phase} className="size-3.5 flex-none" />
      <ThreadLink
        todoId={todo.id}
        className="min-w-0 max-w-[65%] truncate font-medium text-content-secondary no-underline hover:text-foreground hover:underline"
      >
        {todo.title}
      </ThreadLink>
      {projectName !== null && projectName !== '' && (
        <span className="hidden truncate text-content-faint sm:inline">{projectName}</span>
      )}
      <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border-subtle" />
      {createdAt !== undefined && (
        <span className="flex-none text-content-faint">{clockTime(createdAt)}</span>
      )}
    </div>
  );
}

export function PendingMergeStrip({
  items,
  onJumpToMessage,
  onOpenTask,
}: {
  items: readonly PendingMergeItem[];
  onJumpToMessage: (messageId: string) => void;
  onOpenTask: (todoId: string) => void;
}) {
  const { t } = useI18n();
  const [cursor, setCursor] = useState(0);
  if (items.length === 0) return null;
  const activeIndex = cursor % items.length;
  const current = items[activeIndex];
  if (current === undefined) return null;
  const jumpTo = (item: PendingMergeItem) => {
    if (item.deliveryMessageId !== null) {
      onJumpToMessage(item.deliveryMessageId);
    } else {
      onOpenTask(item.todo.id);
    }
    if (items.length > 1) {
      setCursor((prev) => (prev + 1) % items.length);
    }
  };

  return (
    <div
      data-testid="chief-pending-merge-hint"
      className="mx-auto mb-2 flex min-h-8 w-[calc(100%-2rem)] max-w-chat items-center gap-2 rounded-full bg-group px-3 py-1 text-caption text-content-secondary tabular-nums"
    >
      <GitBranch aria-hidden="true" className="size-3.5 flex-none text-content-secondary" />
      <span className="flex-none">{t('{n} 项待合并', { n: items.length })}</span>
      <span aria-hidden="true" className="text-content-faint">
        ·
      </span>
      <button
        type="button"
        onClick={() => jumpTo(current)}
        className="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-caption font-medium text-foreground hover:underline"
      >
        {current.todo.title}
      </button>
      {items.length > 1 && (
        <span className="flex-none text-content-faint">
          {activeIndex + 1}/{items.length}
        </span>
      )}
      <Button
        variant="ghost"
        size="xs"
        data-testid="pending-merge-inline-jump"
        onClick={() => jumpTo(current)}
        className="h-6 flex-none rounded-full px-2 text-caption font-medium text-(--chat-link) hover:bg-(--menu-hover) pointer-coarse:h-11"
      >
        {t('定位')}
      </Button>
    </div>
  );
}
