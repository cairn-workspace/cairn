import { cn } from 'cn';
import { type ReactNode, useId } from 'react';
import { DRAWER_ROW_CURRENT } from '../../board/drawer-rows.js';
import {
  dismissTaskHoverCard,
  TaskHoverCard,
  type TaskHoverCardData,
} from '../../detail/task-hover-card.js';
import type { Phase } from '../../fixtures/records.js';
import { IconTooltip } from '../icon-tooltip.js';
import { type GlyphKind, StatusGlyph } from '../status-glyph.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';

export type TaskRowGlyph = GlyphKind | 'question';

export interface TaskRowProps {
  title: string;
  glyph: TaskRowGlyph;
  word: string;
  what: string;
  where: string | null;
  age: string;
  stamp?: string;
  date?: string;
  waiting: boolean;
  showWhat?: boolean;
  place?: { name: string; shown: boolean };
  muted?: boolean;
  check?: { label: string; onCheck: () => void; checked?: boolean } | 'none';
  selectionActive?: boolean;
  why?: string;
  actions?: ReactNode;
  menu?: ReactNode;
  below?: ReactNode;
  onOpen?: () => void;
  open?: boolean;
  onIntent?: () => void;
  grow?: boolean;
  hoverCard?: TaskHoverCardData | undefined;
}

const MARK_FALLBACK_PHASE: Record<TaskMark, Phase> = {
  running: 'building',
  waiting: 'needs_input',
  failed: 'failed',
  done: 'done',
  idle: 'todo',
};

// The lead column holds one status mark, centred on the title's line (plan S7): 14px wide, at x 20 inside the drawer's
// 8px list inset, so titles start at x 50 (Rex's label column).
const LEAD_BOX = 'flex h-5 w-4 flex-none items-center justify-center';

// A one-line row is Rex's 32px row and takes the row capsule; a row with a second line grows by that line and takes
// the tall-row shape (D4: Rex's session card, r12). Lead mark, checkbox and menu sit on the title's line in both, at
// the row's top padding; on touch the padding grows to a 44px row (A8).
const ROW_PAD = 'py-1.5 pointer-coarse:py-3';
const LEAD_AT = 'top-1.5 pointer-coarse:top-3';

export type TaskMark = 'waiting' | 'running' | 'failed' | 'done' | 'idle';

// One square per row, its state told by edge and fill (round 2 item 4): needs you = ochre edge, running = neutral
// fill, failed = danger tint, done = filled ink-3, not started = outline.
export function taskMarkOf(glyph: TaskRowGlyph, waiting: boolean): TaskMark {
  if (waiting || glyph === 'question') return 'waiting';
  if (glyph === 'failed') return 'failed';
  if (glyph === 'done' || glyph === 'closed') return 'done';
  if (glyph === 'todo') return 'idle';
  return 'running';
}

function Mark({ mark }: { mark: TaskMark }) {
  const glyph =
    mark === 'running'
      ? { kind: 'working' as const, ink: 'text-tint-working-ink' }
      : mark === 'waiting'
        ? { kind: 'attention' as const, ink: 'text-(--waiting-ink)' }
        : mark === 'failed'
          ? { kind: 'failed' as const, ink: 'text-destructive' }
          : mark === 'done'
            ? { kind: 'done' as const, ink: 'text-running-text' }
            : { kind: 'todo' as const, ink: 'text-content-secondary' };
  return (
    <span
      aria-hidden="true"
      data-slot="task-status-icon"
      data-status-icon={mark}
      className="inline-flex size-4 items-center justify-center"
    >
      <StatusGlyph kind={glyph.kind} className={cn('size-4', glyph.ink)} />
    </span>
  );
}

export function TaskRow({
  title,
  glyph,
  word,
  what,
  where,
  age,
  stamp,
  date,
  waiting,
  showWhat = false,
  place,
  muted = false,
  check,
  selectionActive = false,
  why,
  actions,
  menu,
  below,
  onOpen,
  open,
  onIntent,
  grow = false,
  hoverCard,
}: TaskRowProps) {
  const descriptionId = useId();
  const checkable = check !== undefined && check !== 'none';
  const placeLine = place?.shown === true ? place.name : undefined;
  const dated = date !== undefined && date !== '';
  const stamped = !dated && stamp !== undefined && stamp !== '';
  const mark = taskMarkOf(glyph, waiting);
  const twoLine = waiting || showWhat || placeLine !== undefined;
  const shape = twoLine ? 'rounded-(--radius-card)' : 'rounded-full';
  const resolvedHoverCard: TaskHoverCardData = hoverCard ?? {
    label: title,
    phase: MARK_FALLBACK_PHASE[mark],
    ageText: age,
    ...(place !== undefined ? { projectName: place.name } : {}),
    statusLabel: word,
    waitNotice: waiting ? what : null,
    ...(mark === 'failed' ? { failureCause: what } : {}),
  };
  const row = (
    <TaskHoverCard
      card={resolvedHoverCard}
      side="left"
      align="start"
      sideOffset={8}
      collisionPadding={12}
      testId="task-row-hover-card"
      trigger={
        <Button
          variant="ghost"
          data-slot="task-row"
          data-waiting={waiting ? '' : undefined}
          aria-describedby={descriptionId}
          aria-current={open === true ? 'true' : undefined}
          data-thread-row={open === undefined ? undefined : ''}
          onClick={onOpen}
          onPointerEnter={onIntent}
          onFocus={onIntent}
          className={cn(
            'flex w-full items-start justify-start gap-4 border-0 pr-2.5 pl-3 text-left font-normal whitespace-normal',
            ROW_PAD,
            twoLine ? 'h-auto' : 'h-(--row-h) pointer-coarse:h-11',
            shape,
            actions != null &&
              (menu != null ? 'pr-22 pointer-coarse:pr-36' : 'pr-22 pointer-coarse:pr-28'),
            actions == null && menu != null && 'pointer-coarse:pr-12',
            below != null && 'hover:bg-transparent dark:hover:bg-transparent',
            open === true && DRAWER_ROW_CURRENT,
          )}
        />
      }
    >
      <span data-slot="task-row-lead" className={LEAD_BOX}>
        {(checkable || why === undefined) && (
          <span
            className={cn(
              'inline-flex items-center justify-center transition-opacity duration-(--dur-fast)',
              checkable &&
                (check.checked === true || selectionActive
                  ? 'opacity-0'
                  : 'opacity-100 group-hover/task:opacity-0 group-focus-within/task:opacity-0'),
            )}
          >
            <Mark mark={mark} />
          </span>
        )}
      </span>
      <span className="flex min-h-5 min-w-0 flex-1 flex-col justify-center">
        <span className="flex min-w-0 items-center gap-3">
          <span
            data-slot="task-row-title"
            className={cn(
              'min-w-0 flex-1 truncate text-ui leading-5',
              muted ? 'text-content-secondary' : 'text-foreground',
            )}
          >
            {title}
          </span>
          {dated && (
            <span
              data-slot="task-row-date"
              className={cn(
                'flex-none text-caption text-content-secondary tabular-nums',
                menu != null &&
                  'pointer-fine:group-hover/task:invisible pointer-fine:group-focus-within/task:invisible pointer-fine:group-has-aria-expanded/task:invisible',
              )}
            >
              {date}
            </span>
          )}
          {stamped && (
            <span
              data-slot="task-row-stamp"
              className={cn(
                'flex-none text-caption text-content-secondary tabular-nums',
                actions == null &&
                  menu != null &&
                  'pointer-fine:group-hover/task:invisible pointer-fine:group-focus-within/task:invisible pointer-fine:group-has-aria-expanded/task:invisible',
              )}
            >
              {stamp}
            </span>
          )}
        </span>
        {twoLine && (
          <span className="min-w-0 truncate text-ui tabular-nums text-content-secondary">
            {placeLine !== undefined && <span data-slot="task-row-place">{placeLine}</span>}
            {placeLine !== undefined && (waiting || showWhat) && (
              <span aria-hidden="true">{' · '}</span>
            )}
            {(waiting || showWhat) && <span data-slot="task-row-what">{what}</span>}
          </span>
        )}
      </span>
    </TaskHoverCard>
  );
  return (
    <div
      data-slot="task-row-frame"
      data-grow={grow ? '' : undefined}
      className={cn(
        'group/task relative',
        grow && 'grow-enter',
        (below != null || (checkable && check.checked === true) || open === true) && shape,
        below != null && 'hover:bg-(--sidebar-hover)',
        checkable && check.checked === true && 'bg-(--sidebar-hover)',
        open === true && 'bg-(--select-fill) shadow-(--select-edge)',
      )}
    >
      {row}
      {below}
      <span id={descriptionId} data-slot="task-row-description" className="sr-only">
        {`${place === undefined ? '' : `${place.name} · `}${word} · ${what}`}
        {waiting && where !== null && <span data-slot="task-row-where">{` → ${where}`}</span>}
        {age !== '' && ` · ${age}`}
      </span>
      {checkable && (
        <span className={cn(LEAD_BOX, LEAD_AT, 'pointer-events-none absolute left-3')}>
          <Checkbox
            aria-label={check.label}
            checked={check.checked ?? false}
            onPointerEnter={dismissTaskHoverCard}
            onCheckedChange={() => {
              dismissTaskHoverCard();
              check.onCheck();
            }}
            data-waiting={waiting ? '' : undefined}
            className={cn(
              'pointer-events-auto transition-opacity duration-(--dur-fast) data-waiting:not-data-checked:border-(--card-button)',
              check.checked === true || selectionActive
                ? 'opacity-100'
                : 'opacity-0 group-hover/task:opacity-100 group-focus-within/task:opacity-100',
            )}
          />
        </span>
      )}
      {!checkable && why !== undefined && (
        <IconTooltip
          label={why}
          trigger={
            <Button
              variant="ghost"
              tabIndex={-1}
              data-slot="task-row-why"
              onPointerEnter={dismissTaskHoverCard}
              onClick={onOpen}
              className={cn(
                LEAD_BOX,
                LEAD_AT,
                "absolute left-3 rounded-(--radius-mark) p-0 after:absolute after:content-[''] max-sm:after:-inset-4 pointer-coarse:after:-inset-4 hover:bg-transparent dark:hover:bg-transparent",
              )}
            />
          }
        >
          <Mark mark={mark} />
        </IconTooltip>
      )}
      {(actions != null || menu != null) && (
        <div
          data-slot="task-row-trailing"
          onPointerEnter={dismissTaskHoverCard}
          onPointerDown={dismissTaskHoverCard}
          className={cn(
            'absolute top-1 right-2 flex items-center gap-0.5 pointer-coarse:top-0 pointer-coarse:right-0',
            actions == null &&
              'opacity-0 transition-opacity duration-(--dur-fast) ease-(--ease-standard) group-focus-within/task:opacity-100 group-hover/task:opacity-100 has-aria-expanded:opacity-100 pointer-coarse:opacity-100',
          )}
        >
          {menu != null && (
            <div
              data-slot="task-row-menu"
              className={cn(
                actions != null &&
                  'opacity-0 transition-opacity duration-(--dur-fast) ease-(--ease-standard) group-focus-within/task:opacity-100 group-hover/task:opacity-100 has-aria-expanded:opacity-100 pointer-coarse:opacity-100',
              )}
            >
              {menu}
            </div>
          )}
          {actions != null && (
            <div data-slot="task-row-actions" className="flex items-center gap-0.5">
              {actions}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
