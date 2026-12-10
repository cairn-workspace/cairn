import { type ProjectIcon, projectIconOrAuto } from '@cairn/shared';
import { cn } from 'cn';
import { Archive, Box, ChevronRight, Folder } from 'lucide-react';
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

export type TreePlace = 'only' | 'first' | 'middle' | 'last';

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
  place?: TreePlace;
  waiting?: string | null;
  status?: string | null;
  subtitle?: string | null;
  tile?: boolean;
  archived?: string | null;
  flat?: boolean;
  onClick?: () => void;
  onPointerEnter?: () => void;
  onFocus?: () => void;
  menu?: ReactNode;
  rename?: SidebarRename | null;
}

// A sidebar row is Rex's capsule: 32px tall on a 34px pitch, fully round. Hover is a flat 8% fill; the current row is
// the selection capsule (--select-fill, --select-edge); the press step comes from the shared rules in styles/app.css.
export const SIDEBAR_ROW =
  'my-px h-(--row-h) w-full justify-start gap-3 rounded-(--radius-button) border-none text-ui font-normal pointer-coarse:h-11';

export const SIDEBAR_ROW_CURRENT =
  'bg-(--select-fill) text-foreground shadow-(--select-edge) hover:bg-(--select-fill) dark:bg-(--select-fill) dark:hover:bg-(--select-fill)';

export const SIDEBAR_ROW_ACTION =
  'size-5.5 rounded-full p-0 text-foreground pointer-coarse:size-11 [&_svg:not([class*=size-])]:size-4 pointer-coarse:[&_svg:not([class*=size-])]:size-5';

const ACTION_SLOT =
  'absolute top-1/2 right-1 -translate-y-1/2 items-center gap-1 group-focus-within/row:inline-flex group-hover/row:inline-flex has-aria-expanded:inline-flex [@media(hover:none)]:inline-flex';

const REVEAL_PAD =
  'group-focus-within/row:pr-8 group-hover/row:pr-8 group-has-aria-expanded/row:pr-8 [@media(hover:none)]:pr-12';

const HIDE_ON_REVEAL =
  '[@media(hover:hover)]:group-focus-within/row:invisible [@media(hover:hover)]:group-hover/row:invisible [@media(hover:hover)]:group-has-aria-expanded/row:invisible';

const TAG_HIDE_ON_REVEAL =
  '[@media(hover:hover)]:group-focus-within/row:hidden [@media(hover:hover)]:group-hover/row:hidden [@media(hover:hover)]:group-has-aria-expanded/row:hidden';

const ROW_FILL =
  'group-hover/row:bg-sidebar-hover group-has-aria-expanded/row:bg-sidebar-hover dark:group-hover/row:bg-sidebar-hover';

export function ProjectGlyph({
  icon,
  name,
  className = 'size-5',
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
      className={cn('flex-none text-sidebar-ink', className)}
      strokeWidth={1.75}
    />
  );
}

export function TreeGuide({ place, grow = false }: { place: TreePlace; grow?: boolean }) {
  const first = place === 'only' || place === 'first';
  const last = place === 'only' || place === 'last';
  return (
    <>
      {!last && (
        <span
          aria-hidden
          data-slot="tree-guide"
          className={cn(
            'pointer-events-none absolute -left-2 bottom-0 w-px bg-(--tree-line) pointer-coarse:hidden',
            first ? 'top-1.25' : '-top-0.5',
            grow && 'grow-guide',
          )}
        />
      )}
      <span
        aria-hidden
        data-slot="tree-guide"
        className={cn(
          'pointer-events-none absolute -left-2 w-2 rounded-bl-(--cds-radius-sm) border-b border-l border-(--tree-line) pointer-coarse:hidden',
          first ? 'top-1.25 h-3' : '-top-0.5 h-4.75',
          grow && 'grow-guide',
        )}
      />
    </>
  );
}

function SidebarNameField({
  name,
  rename,
  className,
  children,
}: {
  name: string;
  rename: SidebarRename;
  className: string;
  children: ReactNode;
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
        className="h-auto min-w-0 flex-1 -ml-0.5 border-0 bg-transparent py-0 pr-0 pl-0.5 text-ui text-foreground outline-hidden focus-visible:border-0 focus-visible:ring-0 md:text-ui dark:bg-transparent"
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
  place = 'only',
  waiting = null,
  status = null,
  subtitle = null,
  tile = false,
  archived = null,
  flat = false,
  onClick,
  onPointerEnter,
  onFocus,
  menu,
  rename = null,
  grow = false,
}: SidebarProjectRowProps) {
  const effectiveFlat = flat || tile;
  if (rename !== null) {
    return (
      <div className={cn('group/row relative flex flex-none', !effectiveFlat && 'ml-5.5')}>
        {!effectiveFlat && <TreeGuide place={place} />}
        <SidebarNameField
          name={name}
          rename={rename}
          className={effectiveFlat ? 'pr-2 pl-1.5' : 'pr-2 pl-2.5'}
        >
          <ProjectGlyph icon={icon} name={name} />
        </SidebarNameField>
      </div>
    );
  }
  const subline = subtitle ?? status;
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
        tile
          ? 'h-auto min-h-14.5 gap-3 rounded-xl px-2 py-2'
          : effectiveFlat
            ? 'pr-2 pl-1.5'
            : 'pr-2 pl-2.5',
        active
          ? SIDEBAR_ROW_CURRENT
          : cn(
              archived != null ? 'text-content-secondary' : 'text-foreground',
              'hover:bg-sidebar-hover hover:text-foreground dark:hover:bg-sidebar-hover',
              ROW_FILL,
            ),
        menu != null && REVEAL_PAD,
      )}
    >
      {tile ? (
        <span
          className={cn(
            'relative grid size-10 flex-none place-items-center rounded-xl inset-ring-1 inset-ring-border',
            active ? 'bg-card shadow-(--shadow-lift)' : 'bg-(--hover-1)',
            grow && 'grow-pop',
          )}
        >
          <ProjectGlyph icon={icon} name={name} className="size-5 text-foreground" />
          {waiting != null && (
            <span
              role="img"
              aria-label={waiting}
              data-slot="needs-you-dot"
              className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-(--card-button) ring-2 ring-(--sidebar-surface)"
            />
          )}
        </span>
      ) : (
        <span className={cn('flex flex-none', grow && 'grow-pop')}>
          <ProjectGlyph icon={icon} name={name} />
        </span>
      )}
      {tile ? (
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
          <span className="truncate text-ui leading-5 font-medium text-foreground" title={name}>
            {grow ? <GrowText text={name} /> : name}
          </span>
          {subline != null && subline !== '' && (
            <span className="truncate text-caption leading-4 text-content-secondary">
              {subline}
            </span>
          )}
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate text-left" title={name}>
          {grow ? <GrowText text={name} /> : name}
        </span>
      )}
      {archived != null && (
        <span
          aria-hidden
          data-slot="archived-tag"
          className={cn(
            'grid size-5.5 flex-none place-items-center rounded-full border border-border text-content-secondary',
            menu != null && TAG_HIDE_ON_REVEAL,
            menu != null && '[@media(hover:none)]:hidden',
          )}
        >
          <Archive className="size-4" strokeWidth={1.75} />
        </span>
      )}
      {!tile && waiting != null && (
        <span
          role="img"
          aria-label={waiting}
          data-slot="needs-you-dot"
          className={cn(
            'mr-0.5 size-1.5 flex-none rounded-full bg-(--card-button)',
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
        !effectiveFlat && 'ml-5.5',
        dragging && 'z-20 rounded-xl bg-(--composer-fill) shadow-(--shadow-popover)',
      )}
    >
      {!effectiveFlat && <TreeGuide place={place} grow={grow} />}
      {tile || (status ?? archived) === null ? (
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

export function SidebarProjectRowSkeleton({ place }: { place: TreePlace }) {
  return (
    <div className="relative ml-5.5 flex flex-none">
      <TreeGuide place={place} />
      <div className={cn(SIDEBAR_ROW, 'flex items-center pr-2 pl-2.5')}>
        <Skeleton className="size-5 flex-none" />
        <Skeleton className="h-3.5 w-28" />
      </div>
    </div>
  );
}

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
      <div className={cn('group/row relative flex flex-none', spaced && 'mt-4')}>
        <SidebarNameField name={name} rename={rename} className="h-6.5 pr-2 pl-1.5">
          <Folder className="size-5 flex-none text-sidebar-ink" strokeWidth={1.75} />
        </SidebarNameField>
      </div>
    );
  }
  return (
    <div className={cn('group/row relative flex flex-none', spaced && 'mt-4')}>
      <Button
        variant="ghost"
        data-testid="project-group-header"
        aria-expanded={expanded}
        onClick={onToggle}
        className={cn(
          SIDEBAR_ROW,
          'h-6.5 cursor-pointer pr-2 pl-1.5 text-foreground hover:bg-sidebar-hover aria-expanded:bg-transparent aria-expanded:hover:bg-sidebar-hover dark:hover:bg-sidebar-hover',
          ROW_FILL,
          menu != null && REVEAL_PAD,
        )}
      >
        <Folder className="size-5 flex-none text-sidebar-ink" strokeWidth={1.75} />
        <span className="flex min-w-0 items-center gap-1">
          <span className="min-w-0 truncate">{name}</span>
          <ChevronRight
            aria-hidden
            className={cn(
              'size-4 flex-none text-content-secondary transition-transform duration-(--dur-fast) ease-(--ease-out-strong) motion-reduce:transition-none',
              expanded && 'rotate-90',
            )}
            strokeWidth={1.75}
          />
          {!expanded && (
            <span data-slot="group-count" className="text-content-secondary tabular-nums">
              {count}
            </span>
          )}
        </span>
        {!expanded && waiting != null && (
          <span
            role="img"
            aria-label={waiting}
            data-slot="needs-you-dot"
            className={cn(
              'mr-0.5 ml-auto size-1.5 flex-none rounded-full bg-(--card-button)',
              menu != null && HIDE_ON_REVEAL,
            )}
          />
        )}
      </Button>
      {menu != null && <SidebarRowActions>{menu}</SidebarRowActions>}
    </div>
  );
}
