import { cn } from 'cn';
import { type ReactNode, useId } from 'react';
import { BrandGlyph } from '../brand-glyph.js';
import { IconTooltip } from '../icon-tooltip.js';
import { type GlyphKind, StatusGlyph } from '../status-glyph.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';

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
  why?: string;
  menu?: ReactNode;
  below?: ReactNode;
  onOpen?: () => void;
  open?: boolean;
  onIntent?: () => void;
  grow?: boolean;
}

const LEAD_BOX = 'flex size-7 flex-none items-center justify-center';

function Glyph({ glyph }: { glyph: TaskRowGlyph }) {
  if (glyph === 'question')
    return <BrandGlyph className="size-4 flex-none text-content-secondary" />;
  return <StatusGlyph kind={glyph} outlined className="text-content-secondary" />;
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
  why,
  menu,
  below,
  onOpen,
  open,
  onIntent,
  grow = false,
}: TaskRowProps) {
  const descriptionId = useId();
  const checkable = check !== undefined && check !== 'none';
  const status = `${place === undefined ? '' : `${place.name} · `}${word} · ${what}${waiting && where !== null ? ` → ${where}` : ''}${age === '' ? '' : ` · ${age}`}`;
  const placeLine = place?.shown === true ? place.name : undefined;
  const dated = date !== undefined && date !== '';
  const stamped = !dated && stamp !== undefined && stamp !== '';
  const row = (
    <Tooltip>
      <TooltipTrigger
        render={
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
              'h-auto w-full items-start justify-start gap-4 rounded-(--radius-tile) px-2.5 py-2 text-left font-normal whitespace-normal hover:bg-(--menu-hover) dark:hover:bg-(--menu-hover)',
              menu != null && 'pointer-coarse:pr-12',
              below != null && 'hover:bg-transparent dark:hover:bg-transparent',
            )}
          />
        }
      >
        <span data-slot="task-row-lead" className={LEAD_BOX}>
          {!checkable && why === undefined && <Glyph glyph={glyph} />}
        </span>
        <span className="flex min-h-7 min-w-0 flex-1 flex-col justify-center">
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
                className={cn(
                  'flex-none text-caption leading-5 text-content-secondary tabular-nums',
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
                  'flex-none text-caption leading-5 text-content-secondary tabular-nums',
                  menu != null &&
                    'pointer-fine:group-hover/task:mr-7 pointer-fine:group-focus-within/task:mr-7 pointer-fine:group-has-aria-expanded/task:mr-7',
                )}
              >
                {stamp}
              </span>
            )}
          </span>
          {(waiting || showWhat || placeLine !== undefined) && (
            <span className="min-w-0 truncate text-ui leading-4.5 tabular-nums text-content-secondary">
              {placeLine !== undefined && <span data-slot="task-row-place">{placeLine}</span>}
              {placeLine !== undefined && (waiting || showWhat) && (
                <span aria-hidden="true">{' · '}</span>
              )}
              {(waiting || showWhat) && <span data-slot="task-row-what">{what}</span>}
            </span>
          )}
        </span>
      </TooltipTrigger>
      <TooltipContent side="left" sideOffset={8} data-slot="task-row-tooltip">
        {status}
      </TooltipContent>
    </Tooltip>
  );
  return (
    <div
      data-slot="task-row-frame"
      data-grow={grow ? '' : undefined}
      className={cn(
        'group/task relative',
        grow && 'grow-enter',
        below != null && 'rounded-(--radius-tile) hover:bg-(--menu-hover)',
        checkable && check.checked === true && 'rounded-(--radius-tile) bg-(--menu-hover)',
        open === true && 'rounded-(--radius-tile) bg-(--sidebar-active)',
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
        <Checkbox
          aria-label={check.label}
          checked={check.checked ?? false}
          onCheckedChange={check.onCheck}
          data-waiting={waiting ? '' : undefined}
          className="absolute top-3.5 left-4 data-waiting:border-(--card-button)"
        />
      )}
      {!checkable && why !== undefined && (
        <IconTooltip
          label={why}
          trigger={
            <Button
              variant="ghost"
              tabIndex={-1}
              data-slot="task-row-why"
              onClick={onOpen}
              className={cn(
                LEAD_BOX,
                'absolute top-2 left-2.5 rounded-(--radius-control) p-0 hover:bg-transparent dark:hover:bg-transparent',
              )}
            />
          }
        >
          <Glyph glyph={glyph} />
        </IconTooltip>
      )}
      {menu != null && (
        <div
          data-slot="task-row-menu"
          className="absolute top-3 right-2 opacity-0 transition-opacity duration-(--dur-fast) ease-(--ease-standard) group-focus-within/task:opacity-100 group-hover/task:opacity-100 has-aria-expanded:opacity-100 motion-reduce:transition-none pointer-coarse:top-0.5 pointer-coarse:right-0 pointer-coarse:opacity-100"
        >
          {menu}
        </div>
      )}
    </div>
  );
}
