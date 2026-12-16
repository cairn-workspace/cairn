import type {
  TodoBoardMemberRole,
  TodoBoardMemberState,
  TodoBoardSenderKind,
  TodoSwarmSummary,
} from '@cairn/shared';
import { cn } from 'cn';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { useFixtureSwarmSummary } from '../api/todo-board.js';
import { useOpenSwarmBoard } from '../board/open-task-context.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';

export interface SwarmStageMeta {
  labelKey: string;
  labelParams?: Record<string, string | number>;
  dotClass: string;
  inkClass: string;
  badgeClass: string;
}

export function hasSwarmActivity(
  swarm: TodoSwarmSummary | null | undefined,
): swarm is TodoSwarmSummary {
  if (swarm == null) return false;
  return swarm.messageCount > 0 || (swarm.members?.length ?? 0) > 0;
}

export function swarmStageMeta(swarm: TodoSwarmSummary): SwarmStageMeta {
  switch (swarm.stage) {
    case 'authoring':
      return {
        labelKey: '编写中',
        dotClass: 'bg-running',
        inkClass: 'text-running-text',
        badgeClass: 'bg-tint-quiet text-running-text',
      };
    case 'verifying':
      return {
        labelKey: '独立复核中',
        dotClass: 'bg-tint-working-ink',
        inkClass: 'text-tint-working-ink',
        badgeClass: 'bg-tint-working text-tint-working-ink',
      };
    case 'bounced':
      return {
        labelKey: swarm.bounceRound > 0 ? '打回重修 #{round}' : '待修订',
        ...(swarm.bounceRound > 0 ? { labelParams: { round: swarm.bounceRound } } : {}),
        dotClass: 'bg-pebble-waiting',
        inkClass: 'text-tint-wait-ink',
        badgeClass: 'bg-tint-wait text-tint-wait-ink',
      };
    case 'approved':
      return {
        labelKey: '复核通过',
        dotClass: 'bg-running',
        inkClass: 'text-running-text',
        badgeClass: 'bg-tint-quiet text-running-text',
      };
    case 'escalated':
      return {
        labelKey: '需协调处理',
        dotClass: 'bg-destructive',
        inkClass: 'text-tint-fail-ink',
        badgeClass: 'bg-tint-fail text-tint-fail-ink',
      };
  }
}

export function swarmStageLabel(swarm: TodoSwarmSummary, t: TFunc): string {
  const meta = swarmStageMeta(swarm);
  return t(meta.labelKey, meta.labelParams);
}

export function swarmMemberRoleKey(kind: TodoBoardMemberRole | TodoBoardSenderKind): string {
  switch (kind) {
    case 'author':
      return '编写者';
    case 'verifier':
      return '复核者';
    case 'chief':
      return 'Coordinator';
    case 'monitor':
      return '巡检';
    case 'owner':
      return '你';
  }
}

export function swarmMemberStateMeta(state: TodoBoardMemberState): {
  labelKey: string;
  dotClass: string;
  inkClass: string;
} {
  switch (state) {
    case 'working':
      return {
        labelKey: '工作中',
        dotClass: 'bg-running',
        inkClass: 'text-running-text',
      };
    case 'sleeping':
      return {
        labelKey: '休眠',
        dotClass: 'bg-content-faint',
        inkClass: 'text-content-secondary',
      };
    case 'done':
      return {
        labelKey: '已完成',
        dotClass: 'bg-(--col-dot-done)',
        inkClass: 'text-content-secondary',
      };
    case 'failed':
      return {
        labelKey: '失败',
        dotClass: 'bg-destructive',
        inkClass: 'text-destructive',
      };
  }
}

export function SwarmCapsule({
  todoId,
  swarm,
  rooted,
}: {
  todoId: string;
  swarm: TodoSwarmSummary;
  rooted: boolean;
}) {
  const { t } = useI18n();
  const openBoard = useOpenSwarmBoard();
  const liveSwarm = useFixtureSwarmSummary(todoId, swarm) ?? swarm;
  const [expanded, setExpanded] = useState(false);
  if (!hasSwarmActivity(liveSwarm)) return null;
  const meta = swarmStageMeta(liveSwarm);
  const stageText = t(meta.labelKey, meta.labelParams);
  const members = liveSwarm.members ?? [];
  const hasRoster = members.length > 0;
  const countText =
    liveSwarm.messageCount > 0
      ? t('{n} 条黑板', { n: liveSwarm.messageCount })
      : hasRoster
        ? t('{n} 位成员', { n: members.length })
        : null;

  return (
    <div
      data-slot="swarm-capsule"
      data-testid="swarm-capsule"
      data-todo-id={todoId}
      data-stage={liveSwarm.stage}
      className={cn(
        rooted ? 'ml-7 max-w-[calc(100%-1.75rem)]' : 'max-w-full',
        'mt-0.5 mb-1 flex flex-col gap-1.5 rounded-(--radius-control) bg-group px-2 py-1 select-none',
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-1.5">
        {hasRoster ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="swarm-capsule-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="h-6 min-w-0 flex-1 justify-start gap-1 rounded-(--radius-tile) px-1 text-caption font-normal text-content-secondary hover:bg-(--menu-hover) hover:text-foreground pointer-coarse:h-11"
          >
            <span
              aria-hidden="true"
              className={cn('size-1.5 flex-none rounded-full', meta.dotClass)}
            />
            <span className={cn('flex-none font-medium', meta.inkClass)}>{stageText}</span>
            {countText !== null && (
              <>
                <span aria-hidden="true" className="flex-none text-content-faint">
                  ·
                </span>
                <span className="min-w-0 truncate text-content-secondary tabular-nums">
                  {countText}
                </span>
              </>
            )}
            {expanded ? (
              <ChevronDown
                aria-hidden="true"
                className="size-3 flex-none text-content-faint"
                strokeWidth={1.75}
              />
            ) : (
              <ChevronRight
                aria-hidden="true"
                className="size-3 flex-none text-content-faint"
                strokeWidth={1.75}
              />
            )}
          </Button>
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-1.5 px-1 text-caption text-content-secondary">
            <span
              aria-hidden="true"
              className={cn('size-1.5 flex-none rounded-full', meta.dotClass)}
            />
            <span className={cn('truncate font-medium', meta.inkClass)}>{stageText}</span>
            {countText !== null && (
              <>
                <span aria-hidden="true" className="flex-none text-content-faint">
                  ·
                </span>
                <span className="flex-none text-content-secondary tabular-nums">{countText}</span>
              </>
            )}
          </span>
        )}
        {openBoard !== null && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="swarm-capsule-open-board"
            onClick={() => openBoard(todoId)}
            className="h-6 flex-none rounded-full px-2 text-caption font-medium text-(--chat-link) hover:bg-(--menu-hover) hover:text-(--chat-link) pointer-coarse:h-11"
          >
            {t('查看黑板')}
          </Button>
        )}
      </div>
      {expanded && hasRoster && (
        <div
          data-testid="swarm-capsule-roster"
          className="flex flex-wrap items-center gap-1.5 px-1 pb-0.5"
        >
          {members.map((member) => {
            const stateMeta = swarmMemberStateMeta(member.state);
            return (
              <span
                key={`${member.role}:${member.name}`}
                data-testid="swarm-capsule-member"
                className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-card px-2 py-0.5 text-caption text-content-secondary"
              >
                <span
                  aria-hidden="true"
                  className={cn('size-1.5 flex-none rounded-full', stateMeta.dotClass)}
                />
                <span className="truncate font-medium text-foreground">
                  {t(swarmMemberRoleKey(member.role))}
                </span>
                <span className={cn('flex-none', stateMeta.inkClass)}>{t(stateMeta.labelKey)}</span>
                {member.readOnly === true && (
                  <span className="flex-none text-content-faint">{t('只读')}</span>
                )}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function SwarmRowBadge({
  todoId,
  swarm,
  onOpenBoard,
}: {
  todoId: string;
  swarm: TodoSwarmSummary;
  onOpenBoard?: ((id: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const liveSwarm = useFixtureSwarmSummary(todoId, swarm) ?? swarm;
  if (!hasSwarmActivity(liveSwarm)) return null;
  const meta = swarmStageMeta(liveSwarm);
  const stageText = t(meta.labelKey, meta.labelParams);
  return (
    <div
      data-testid="task-row-swarm-badge"
      className="flex min-w-0 flex-wrap items-center gap-1.5 pt-1 text-caption"
    >
      <span
        className={cn(
          'inline-flex h-5 max-w-full items-center gap-1.5 rounded-full px-2 font-medium',
          meta.badgeClass,
        )}
      >
        <span aria-hidden="true" className={cn('size-1.5 flex-none rounded-full', meta.dotClass)} />
        <span className="truncate">{stageText}</span>
      </span>
      {liveSwarm.messageCount > 0 && (
        <span className="text-content-faint tabular-nums">
          {t('{n} 条黑板', { n: liveSwarm.messageCount })}
        </span>
      )}
      {onOpenBoard !== undefined && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="task-row-open-board"
          onClick={() => onOpenBoard(todoId)}
          className="h-6 rounded-full px-2 text-caption font-medium text-(--chat-link) hover:bg-(--menu-hover) hover:text-(--chat-link) pointer-coarse:h-11"
        >
          {t('查看黑板')}
        </Button>
      )}
    </div>
  );
}
