import { type ProjectIcon, projectIconOrAuto } from '@cairn/shared';
import { cn } from 'cn';
import { Archive, Box, ChevronRight } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
} from 'react';
import { PROJECT_ICON_COMPONENTS } from '../../board/project-icon-map.js';
import { GrowText } from '../growth.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Skeleton } from '../ui/skeleton.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';

export interface SidebarRename {
  label: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
}

export interface SidebarProjectRowProps {
  rowId?: string;
  dragging?: boolean;
  onRowPointerDown?: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onRowKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  grow?: boolean;
  name: string;
  icon?: ProjectIcon | null | undefined;
  active?: boolean;
  waiting?: string | null;
  status?: string | null;
  archived?: string | null;
  onClick?: () => void;
  onPointerEnter?: () => void;
  onFocus?: () => void;
  menu?: ReactNode;
  rename?: SidebarRename | null;
}

// A sidebar row is Rex's capsule: 32px tall on a 34px pitch (the list's 2px gap), fully round, inside the sidebar's 8px
// gutter, so the tile column starts at x 20 and the label column at x 48. Labels rest in ink-2 and turn ink on hover and
// when current. Hover is a flat 8% fill; the current row is the selection capsule (--select-fill, --select-edge); the
// press step comes from the shared rules in styles/app.css.
export const SIDEBAR_ROW =
  'h-(--row-h) w-full justify-start gap-2 rounded-(--radius-button) border-none pr-2 pl-3 text-ui font-normal pointer-coarse:h-11';

export const SIDEBAR_ROW_REST = 'text-content-secondary hover:text-foreground';

export const SIDEBAR_ROW_CURRENT =
  'bg-(--select-fill) text-foreground shadow-(--select-edge) hover:bg-(--select-fill) dark:bg-(--select-fill) dark:hover:bg-(--select-fill)';

// A row's icon slot: the bare vector glyph in the row's own ink, no tile, edge or shadow around it (OWN-2: an icon in a
// plate inside a row reads as a shell inside a shell). The 20px slot keeps the icon column at x 20 and the label at x 48.
// Projects carry no colour (V11, L3).
export const SIDEBAR_ICON = 'relative grid size-5 flex-none place-items-center text-current';

// The trailing control on a row (Rex's `•••`): plate-less ink-2 at rest, centred 17px from the capsule's end.
export const SIDEBAR_ROW_ACTION =
  'size-5.5 rounded-full p-0 text-content-secondary hover:text-foreground pointer-coarse:size-11 [&_svg:not([class*=size-])]:size-4 pointer-coarse:[&_svg:not([class*=size-])]:size-5';

const ACTION_SLOT =
  'absolute top-1/2 right-1.5 -translate-y-1/2 items-center gap-1 group-focus-within/row:inline-flex group-hover/row:inline-flex has-aria-expanded:inline-flex [@media(hover:none)]:inline-flex';

const REVEAL_PAD =
  'group-focus-within/row:pr-8 group-hover/row:pr-8 group-has-aria-expanded/row:pr-8 [@media(hover:none)]:pr-12';

const HIDE_ON_REVEAL =
  '[@media(hover:hover)]:group-focus-within/row:invisible [@media(hover:hover)]:group-hover/row:invisible [@media(hover:hover)]:group-has-aria-expanded/row:invisible';

const TAG_HIDE_ON_REVEAL =
  '[@media(hover:hover)]:group-focus-within/row:hidden [@media(hover:hover)]:group-hover/row:hidden [@media(hover:hover)]:group-has-aria-expanded/row:hidden';

// The row keeps its hover face (fill and ink) while the pointer is on its trailing control or its menu is open.
const ROW_FILL =
  'group-hover/row:bg-sidebar-hover group-hover/row:text-foreground group-has-aria-expanded/row:bg-sidebar-hover group-has-aria-expanded/row:text-foreground dark:group-hover/row:bg-sidebar-hover';

export function ProjectGlyph({
  icon,
  name,
  className = 'size-4',
}: {
  icon?: ProjectIcon | null | undefined;
  name?: string;
  className?: string;
}) {
  const resolved = projectIconOrAuto(icon, name);
  const auto = icon == null && resolved !== 'box';
  const Glyph = PROJECT_ICON_COMPONENTS[resolved] ?? Box;
  return (
    <Glyph
      data-slot="project-glyph"
      data-project-icon={auto || icon != null ? resolved : undefined}
      data-project-icon-auto={auto || undefined}
      className={cn('flex-none', className)}
      strokeWidth={1.75}
    />
  );
}

// The project icon: the 16px glyph in a 20px slot (V14).
export function ProjectIconSlot({
  icon,
  name,
  grow = false,
  children,
}: {
  icon?: ProjectIcon | null | undefined;
  name?: string;
  grow?: boolean;
  children?: ReactNode;
}) {
  return (
    <span data-slot="sidebar-icon" className={cn(SIDEBAR_ICON, grow && 'grow-pop')}>
      <ProjectGlyph icon={icon} name={name} />
      {children}
    </span>
  );
}

function SidebarNameField({
  name,
  rename,
  className,
  textClassName = 'text-ui md:text-ui',
  children,
}: {
  name: string;
  rename: SidebarRename;
  className?: string;
  textClassName?: string;
  children?: ReactNode;
}) {
  const settled = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const finish = (value: string) => {
    if (settled.current) return;
    settled.current = true;
    const next = value.trim();
    if (next === '' || next === name) rename.onCancel();
    else rename.onCommit(next);
  };
  return (
    <div
      data-slot="sidebar-rename"
      className={cn(
        SIDEBAR_ROW,
        'flex items-center bg-background inset-ring-1 inset-ring-(--focus-ring)',
        className,
      )}
    >
      {children}
      <Input
        aria-label={rename.label}
        defaultValue={name}
        ref={field}
        onBlur={(event) => finish(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            finish(event.currentTarget.value);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            settled.current = true;
            rename.onCancel();
          }
        }}
        className={cn(
          'h-auto min-w-0 flex-1 -ml-0.5 border-0 bg-transparent py-0 pr-0 pl-0.5 text-foreground outline-hidden focus-visible:border-0 focus-visible:ring-0 dark:bg-transparent',
          textClassName,
        )}
      />
    </div>
  );
}

export function SidebarRowActions({
  children,
  pinned = false,
}: {
  children: ReactNode;
  pinned?: boolean;
}) {
  return <span className={cn(ACTION_SLOT, pinned ? 'inline-flex' : 'hidden')}>{children}</span>;
}

export function SidebarProjectRow({
  rowId,
  dragging = false,
  onRowPointerDown,
  onRowKeyDown,
  name,
  icon,
  active = false,
  waiting = null,
  status = null,
  archived = null,
  onClick,
  onPointerEnter,
  onFocus,
  menu,
  rename = null,
  grow = false,
}: SidebarProjectRowProps) {
  if (rename !== null) {
    return (
      <div className="group/row relative flex flex-none">
        <SidebarNameField name={name} rename={rename}>
          <ProjectIconSlot icon={icon} name={name} />
        </SidebarNameField>
      </div>
    );
  }
  const button = (
    <Button
      variant="ghost"
      onClick={onClick}
      onPointerDown={onRowPointerDown}
      onKeyDown={onRowKeyDown}
      onPointerEnter={onPointerEnter}
      onFocus={onFocus}
      aria-current={active ? 'page' : undefined}
      aria-description={status ?? archived ?? undefined}
      data-slot="sidebar-project-row"
      data-archived={archived != null ? '' : undefined}
      className={cn(
        SIDEBAR_ROW,
        active ? SIDEBAR_ROW_CURRENT : cn(SIDEBAR_ROW_REST, ROW_FILL),
        menu != null && REVEAL_PAD,
      )}
    >
      <ProjectIconSlot icon={icon} name={name} grow={grow} />
      <span className="min-w-0 flex-1 truncate text-left" title={name}>
        {grow ? <GrowText text={name} /> : name}
      </span>
      {archived != null && (
        <Archive
          aria-hidden
          data-slot="archived-tag"
          strokeWidth={1.75}
          className={cn(
            'size-4 flex-none text-content-secondary',
            menu != null && TAG_HIDE_ON_REVEAL,
            menu != null && '[@media(hover:none)]:hidden',
          )}
        />
      )}
      {waiting != null && (
        <span
          role="img"
          aria-label={waiting}
          data-slot="needs-you-dot"
          className={cn(
            'mr-1 size-1.5 flex-none rounded-full bg-(--card-button)',
            menu != null && HIDE_ON_REVEAL,
          )}
        />
      )}
    </Button>
  );
  return (
    <div
      data-sidebar-project-id={rowId}
      data-dragging={dragging ? 'true' : undefined}
      data-grow={grow ? '' : undefined}
      className={cn(
        'group/row relative flex flex-none',
        dragging &&
          'z-20 rounded-(--radius-button) bg-(--select-fill) shadow-(--shadow-popover) [&>button]:text-foreground',
      )}
    >
      {(status ?? archived) === null ? (
        button
      ) : (
        <Tooltip>
          <TooltipTrigger render={button} />
          <TooltipContent side="right" sideOffset={8}>
            {status ?? archived}
          </TooltipContent>
        </Tooltip>
      )}
      {menu != null && <SidebarRowActions>{menu}</SidebarRowActions>}
    </div>
  );
}

export function SidebarProjectRowSkeleton() {
  return (
    <div className={cn(SIDEBAR_ROW, 'flex items-center')}>
      <Skeleton className="size-5 flex-none rounded-(--radius-tile)" />
      <Skeleton className="h-3.5 w-28" />
    </div>
  );
}

// A group header is Rex's section label: caption size in ink-2 (plan D5), on the tile column, folding its group. Its
// own aria-expanded is the fold, so only an open menu (aria-haspopup) holds its hover face.
const GROUP_HEAD =
  'h-7 w-full cursor-pointer justify-start gap-1 rounded-(--radius-button) border-none pr-2 pl-3 text-caption text-content-secondary hover:text-foreground aria-expanded:bg-transparent aria-expanded:text-content-secondary aria-expanded:hover:text-foreground pointer-coarse:h-11';

const GROUP_HEAD_FILL =
  'group-hover/row:bg-sidebar-hover group-hover/row:text-foreground group-has-[[aria-haspopup][aria-expanded=true]]/row:bg-sidebar-hover group-has-[[aria-haspopup][aria-expanded=true]]/row:text-foreground dark:group-hover/row:bg-sidebar-hover';

export function SidebarProjectGroupHeader({
  name,
  expanded,
  count,
  waiting = null,
  spaced = false,
  onToggle,
  menu,
  rename = null,
}: {
  name: string;
  expanded: boolean;
  count: number;
  waiting?: string | null;
  spaced?: boolean;
  onToggle: () => void;
  menu?: ReactNode;
  rename?: SidebarRename | null;
}) {
  if (rename !== null) {
    return (
      <div className={cn('group/row relative flex flex-none', spaced && 'mt-1')}>
        <SidebarNameField
          name={name}
          rename={rename}
          className="h-7"
          textClassName="text-caption md:text-caption"
        />
      </div>
    );
  }
  return (
    <div className={cn('group/row relative flex flex-none', spaced && 'mt-1')}>
      <Button
        variant="ghost"
        data-testid="project-group-header"
        aria-expanded={expanded}
        onClick={onToggle}
        className={cn(GROUP_HEAD, GROUP_HEAD_FILL, menu != null && REVEAL_PAD)}
      >
        <span className="min-w-0 truncate">{name}</span>
        <ChevronRight
          aria-hidden
          className={cn(
            'size-4 flex-none transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
            expanded && 'rotate-90',
          )}
          strokeWidth={1.75}
        />
        {!expanded && (
          <span data-slot="group-count" className="tabular-nums">
            {count}
          </span>
        )}
        {!expanded && waiting != null && (
          <span
            role="img"
            aria-label={waiting}
            data-slot="needs-you-dot"
            className={cn(
              'mr-1 ml-auto size-1.5 flex-none rounded-full bg-(--card-button)',
              menu != null && HIDE_ON_REVEAL,
            )}
          />
        )}
      </Button>
      {menu != null && <SidebarRowActions>{menu}</SidebarRowActions>}
    </div>
  );
}
