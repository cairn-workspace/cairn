import { type ProjectIcon, projectIconOrAuto } from '@cairn/shared';
import { cn } from 'cn';
import { Archive, Box, ChevronRight, Folder } from 'lucide-react';
import {
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
} from 'react';
import { PROJECT_ICON_COMPONENTS } from '../../board/project-icon-map.js';
import { isImeComposing } from '../../lib/ime.js';
import { GrowText } from '../growth.js';
import { StatusGlyph } from '../status-glyph.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Skeleton } from '../ui/skeleton.js';
import { statusToneInk } from '../ui/status-chip.js';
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
  working?: boolean;
  status?: string | null;
  archived?: string | null;
  rail?: boolean;
  onClick?: () => void;
  onPointerEnter?: () => void;
  onFocus?: () => void;
  menu?: ReactNode;
  rename?: SidebarRename | null;
}

// A sidebar row is Rex's capsule: 32px tall on a 34px pitch (the list's 2px gap), fully round, inside the sidebar's 8px
// gutter, so the tile column starts at x 20 and the label column at x 48. The Coordinator and every project share it
// (one height, one pitch); position and the section label set the Coordinator apart, never size. Labels rest in ink-2
// and turn ink on hover and when current. Hover is a flat 8% fill; the current row is the selection capsule
// (--select-fill, --select-edge); the press step comes from the shared rules in styles/app.css.
export const SIDEBAR_ROW =
  'h-(--row-h) w-full justify-start gap-2 rounded-full border-none pr-2 pl-3 text-ui font-normal pointer-coarse:h-11';

// The same row folded into the 84px rail: a 44px-wide capsule centred in the rail, the label kept for screen readers
// only. It keeps the row's height and its place in the list, so every icon stays at the height it had unfolded.
export const SIDEBAR_ROW_RAIL = 'w-11 justify-center gap-0 px-0';

// A rail row's wrapper centres the 44px capsule in the rail.
export const SIDEBAR_RAIL_WRAP = 'justify-center';

export const SIDEBAR_ROW_REST = 'text-content-secondary hover:text-foreground';

export const SIDEBAR_ROW_CURRENT =
  'bg-(--select-fill) text-foreground shadow-(--select-edge) hover:bg-(--select-fill) dark:bg-(--select-fill) dark:hover:bg-(--select-fill)';

// A row's icon slot: the bare vector glyph in the row's own ink, no tile, edge or shadow around it (OWN-2: an icon in a
// plate inside a row reads as a shell inside a shell). The 20px slot keeps the icon column at x 20 and the label at x 48.
// Projects carry no colour (V11, L3).
export const SIDEBAR_ICON = 'relative grid size-5 flex-none place-items-center text-current';

// A rail row's status mark at its glyph's lower right (direction A): ochre when the project needs you, ink-2 while it
// runs; ringed in the rail's own ground, or the capsule's when current, so it reads as cut out of the glyph.
export function railMarkClass(current: boolean): string {
  return cn(
    'absolute -right-1 -bottom-0.75 size-1.75 rounded-full ring-2',
    current ? 'ring-(--select-fill)' : 'ring-(--sidebar-surface)',
  );
}

// A row's tooltip: the status beside an unfolded row (only when it has one), the name and status beside a rail row.
// Hover and keyboard focus both open it (C4).
export function SidebarRowTip({
  content,
  children,
}: {
  content: string | null;
  children: ReactElement;
}) {
  return (
    <Tooltip disabled={content === null}>
      <TooltipTrigger render={children} />
      <TooltipContent side="right" sideOffset={8}>
        {content}
      </TooltipContent>
    </Tooltip>
  );
}

export function railTip(name: string, status: string | null): string {
  return status === null ? name : `${name} · ${status}`;
}

// The trailing control on a row (Rex's `•••`): plate-less ink-2 at rest, centred 17px from the capsule's end.
export const SIDEBAR_ROW_ACTION =
  'size-5.5 rounded-full p-0 text-content-secondary hover:text-foreground pointer-coarse:size-11 [&_svg:not([class*=size-])]:size-4 pointer-coarse:[&_svg:not([class*=size-])]:size-5';

const ACTION_SLOT = 'absolute top-1/2 right-1.5 inline-flex -translate-y-1/2 items-center gap-1';

const ACTION_SLOT_CONCEALED =
  'pointer-events-none opacity-0 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 has-aria-expanded:pointer-events-auto has-aria-expanded:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100';

const REVEAL_PAD = 'pr-8 [@media(hover:none)]:pr-12';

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

function useRenameFocusReturn(renaming: boolean) {
  const rowRef = useRef<HTMLButtonElement>(null);
  const pendingFocusReturn = useRef(false);
  useEffect(() => {
    if (!renaming && pendingFocusReturn.current) {
      pendingFocusReturn.current = false;
      rowRef.current?.focus();
    }
  }, [renaming]);
  return {
    rowRef,
    markKeyboardDismiss: () => {
      pendingFocusReturn.current = true;
    },
  };
}

function SidebarNameField({
  name,
  rename,
  onKeyboardDismiss,
  className,
  textClassName = 'text-ui md:text-ui',
  children,
}: {
  name: string;
  rename: SidebarRename;
  onKeyboardDismiss?: () => void;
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
          if (isImeComposing(event)) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            onKeyboardDismiss?.();
            finish(event.currentTarget.value);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            settled.current = true;
            onKeyboardDismiss?.();
            rename.onCancel();
          }
        }}
        className={cn(
          'h-auto min-w-0 flex-1 -ml-0.5 border-0 bg-transparent py-0 pr-0 pl-0.5 text-foreground outline-hidden focus-visible:border-0 focus-visible:ring-0 pointer-coarse:h-auto dark:bg-transparent',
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
  return <span className={cn(ACTION_SLOT, !pinned && ACTION_SLOT_CONCEALED)}>{children}</span>;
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
  working = false,
  status = null,
  archived = null,
  rail = false,
  onClick,
  onPointerEnter,
  onFocus,
  menu,
  rename = null,
  grow = false,
}: SidebarProjectRowProps) {
  const renaming = rename !== null && !rail;
  const { rowRef, markKeyboardDismiss } = useRenameFocusReturn(renaming);
  if (renaming) {
    return (
      <div className="group/row relative flex flex-none">
        <SidebarNameField name={name} rename={rename} onKeyboardDismiss={markKeyboardDismiss}>
          <ProjectIconSlot icon={icon} name={name} />
        </SidebarNameField>
      </div>
    );
  }
  const actions = rail ? undefined : menu;
  const description = status ?? archived;
  const button = (
    <Button
      ref={rowRef}
      variant="ghost"
      onClick={onClick}
      onPointerDown={onRowPointerDown}
      onKeyDown={onRowKeyDown}
      onPointerEnter={onPointerEnter}
      onFocus={onFocus}
      aria-current={active ? 'page' : undefined}
      aria-description={description ?? undefined}
      data-slot="sidebar-project-row"
      data-archived={archived != null ? '' : undefined}
      className={cn(
        SIDEBAR_ROW,
        rail && SIDEBAR_ROW_RAIL,
        active ? SIDEBAR_ROW_CURRENT : cn(SIDEBAR_ROW_REST, ROW_FILL),
        actions != null && REVEAL_PAD,
      )}
    >
      <ProjectIconSlot icon={icon} name={name} grow={grow}>
        {rail && (waiting != null || working) && (
          <span
            aria-hidden
            data-slot={waiting != null ? 'needs-you-dot' : 'running-dot'}
            className={cn(
              railMarkClass(active),
              waiting != null ? 'bg-(--card-button)' : 'bg-running',
            )}
          />
        )}
      </ProjectIconSlot>
      <span className={cn('min-w-0 flex-1 truncate text-left', rail && 'sr-only')} title={name}>
        {grow ? <GrowText text={name} /> : name}
      </span>
      {!rail && archived != null && (
        <Archive
          aria-hidden
          data-slot="archived-tag"
          strokeWidth={1.75}
          className={cn(
            'size-4 flex-none text-content-secondary',
            actions != null && TAG_HIDE_ON_REVEAL,
            actions != null && '[@media(hover:none)]:hidden',
          )}
        />
      )}
      {!rail && waiting != null && (
        <span
          role="img"
          aria-label={waiting}
          data-slot="needs-you-dot"
          className={cn(
            'mr-0.5 inline-flex flex-none items-center justify-center',
            actions != null && HIDE_ON_REVEAL,
          )}
        >
          <StatusGlyph kind="attention" className={cn('size-4', statusToneInk('confirm'))} />
        </span>
      )}
      {!rail && waiting == null && working && (
        <span
          aria-hidden
          data-slot="running-spinner"
          className={cn(
            'mr-0.5 inline-flex flex-none items-center justify-center',
            actions != null && HIDE_ON_REVEAL,
          )}
        >
          <StatusGlyph kind="working" className={cn('size-4', statusToneInk('running'))} />
        </span>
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
        rail && SIDEBAR_RAIL_WRAP,
        dragging &&
          'z-20 rounded-full bg-(--select-fill) shadow-(--popover-edge) [&>button]:text-foreground',
      )}
    >
      <SidebarRowTip content={rail ? railTip(name, description) : description}>
        {button}
      </SidebarRowTip>
      {actions != null && <SidebarRowActions>{actions}</SidebarRowActions>}
    </div>
  );
}

export function SidebarProjectRowSkeleton({ rail = false }: { rail?: boolean }) {
  return (
    <div className={cn('flex flex-none', rail && SIDEBAR_RAIL_WRAP)}>
      <div className={cn(SIDEBAR_ROW, rail && SIDEBAR_ROW_RAIL, 'flex items-center')}>
        <Skeleton className="size-5 flex-none rounded-(--radius-tile)" />
        {!rail && <Skeleton className="h-3.5 w-28" />}
      </div>
    </div>
  );
}

// A group header is Rex's section label: caption size in ink-2 (plan D5), on the tile column, folding its group. Its
// own aria-expanded is the fold, so only an open menu (aria-haspopup) holds its hover face. It takes the rows' hover and
// press (styles/app.css), never a ghost plate, so its rail tooltip opening does not paint it pressed.
const GROUP_HEAD =
  'h-7 w-full cursor-pointer justify-start gap-1 rounded-full border-none pr-2 pl-3 text-caption text-content-secondary hover:text-foreground aria-expanded:bg-transparent aria-expanded:text-content-secondary aria-expanded:hover:text-foreground pointer-coarse:h-11';

const GROUP_HEAD_FILL =
  'group-hover/row:bg-sidebar-hover group-hover/row:text-foreground group-has-[[aria-haspopup][aria-expanded=true]]/row:bg-sidebar-hover group-has-[[aria-haspopup][aria-expanded=true]]/row:text-foreground dark:group-hover/row:bg-sidebar-hover';

export function SidebarProjectGroupHeader({
  name,
  expanded,
  count,
  waiting = null,
  spaced = false,
  rail = false,
  onToggle,
  menu,
  rename = null,
}: {
  name: string;
  expanded: boolean;
  count: number;
  waiting?: string | null;
  spaced?: boolean;
  rail?: boolean;
  onToggle: () => void;
  menu?: ReactNode;
  rename?: SidebarRename | null;
}) {
  const renaming = rename !== null && !rail;
  const { rowRef, markKeyboardDismiss } = useRenameFocusReturn(renaming);
  if (renaming) {
    return (
      <div className={cn('group/row relative flex flex-none', spaced && 'mt-1')}>
        <SidebarNameField
          name={name}
          rename={rename}
          onKeyboardDismiss={markKeyboardDismiss}
          className="h-7"
          textClassName="text-caption md:text-caption"
        />
      </div>
    );
  }
  // On the rail an open group's header keeps its height but shows nothing and takes no focus, so the rows under it stay
  // at the height they had unfolded. A folded group's header stays reachable there (its projects are not on the rail): a
  // 44px capsule at the header's own height holding a folder glyph, the ochre dot at its lower right while a project in
  // it waits on you, named "name · count" in its tooltip, opening the group on click.
  const railBlank = rail && expanded;
  const railFolder = rail && !expanded;
  return (
    <div
      aria-hidden={railBlank || undefined}
      inert={railBlank}
      className={cn(
        'group/row relative flex flex-none',
        spaced && 'mt-1',
        rail && SIDEBAR_RAIL_WRAP,
        railBlank && 'invisible',
      )}
    >
      <SidebarRowTip
        content={railFolder ? [name, String(count), waiting].filter(Boolean).join(' · ') : null}
      >
        <Button
          ref={rowRef}
          variant="ghost"
          data-slot="sidebar-group-row"
          data-testid="project-group-header"
          aria-expanded={expanded}
          aria-description={railFolder ? (waiting ?? undefined) : undefined}
          onClick={onToggle}
          className={cn(
            GROUP_HEAD,
            GROUP_HEAD_FILL,
            rail ? SIDEBAR_ROW_RAIL : menu != null && REVEAL_PAD,
          )}
        >
          {railFolder && (
            <span data-slot="group-glyph" className={SIDEBAR_ICON}>
              <Folder aria-hidden className="size-4" strokeWidth={1.75} />
              {waiting != null && (
                <span
                  aria-hidden
                  data-slot="needs-you-dot"
                  className={cn(railMarkClass(false), 'bg-(--card-button)')}
                />
              )}
            </span>
          )}
          <span className={cn('min-w-0 truncate', rail && 'sr-only')}>{name}</span>
          {!rail && (
            <ChevronRight
              aria-hidden
              className={cn(
                'size-4 flex-none transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
                expanded && 'rotate-90',
              )}
              strokeWidth={1.75}
            />
          )}
          {!expanded && (
            <span data-slot="group-count" className={cn('tabular-nums', rail && 'sr-only')}>
              {count}
            </span>
          )}
          {!rail && !expanded && waiting != null && (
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
      </SidebarRowTip>
      {menu != null && !rail && <SidebarRowActions>{menu}</SidebarRowActions>}
    </div>
  );
}
