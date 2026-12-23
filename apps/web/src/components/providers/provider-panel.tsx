import {
  type Announcements,
  type ClientRect,
  type Collision,
  type CollisionDetection,
  closestCenter,
  DndContext,
  type DragEndEvent,
  type DragStartEvent,
  KeyboardSensor,
  type Modifier,
  MouseSensor,
  TouchSensor,
  type UniqueIdentifier,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { cn } from 'cn';
import { GripVertical } from 'lucide-react';
import type {
  ComponentType,
  CSSProperties,
  DOMAttributes,
  KeyboardEvent,
  PointerEvent,
  ReactNode,
  Ref,
  SVGProps,
} from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useMediaQuery } from '../../board/use-narrow.js';
import { useI18n } from '../../i18n/provider.js';
import { safeLocalStorage, safeSetItem } from '../../safe-storage.js';
import { SettingsPanel } from '../settings-list.js';
import { SIDEBAR_ICON, SIDEBAR_ROW } from '../shell/sidebar-project.js';
import { Button } from '../ui/button.js';
import { RingSpinner } from '../ui/ring-spinner.js';
import { Separator } from '../ui/separator.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';

export type ProviderMark = ComponentType<SVGProps<SVGSVGElement>>;

export type ProviderTone = 'ok' | 'warn' | 'fail' | 'off';

export interface ProviderItem {
  id: string;
  name: string;
  Mark: ProviderMark;
}

export const TONE_DOT: Record<ProviderTone, string> = {
  ok: 'bg-running',
  warn: 'bg-(--waiting-ink)',
  fail: 'bg-destructive',
  off: 'bg-content-faint',
};

export function ProviderMarkTile({ Mark }: { Mark: ProviderMark }) {
  return (
    <span className="flex size-8 flex-none items-center justify-center rounded-(--radius-control) bg-background text-content-secondary ring-1 ring-border">
      <Mark aria-hidden className="size-4" />
    </span>
  );
}

export function ProviderInstanceRow({
  item,
  selected,
  onSelect,
  rowRef,
  rowListeners,
  selectRef,
  selectProps,
  style,
  dragging = false,
}: {
  item: ProviderItem;
  selected: boolean;
  onSelect: () => void;
  rowRef?: (node: HTMLElement | null) => void;
  rowListeners?: DOMAttributes<HTMLDivElement>;
  selectRef?: Ref<HTMLButtonElement>;
  selectProps?: Record<string, unknown>;
  style?: CSSProperties;
  dragging?: boolean;
}) {
  return (
    <div
      ref={rowRef}
      style={style}
      {...rowListeners}
      data-testid="provider-instance"
      data-instance-id={item.id}
      data-dragging={dragging ? 'true' : undefined}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'relative flex flex-none rounded-full',
        selected && 'bg-(--menu-hover)',
        dragging && 'z-10',
      )}
    >
      <Button
        ref={selectRef}
        variant="ghost"
        {...selectProps}
        data-slot="settings-nav-row"
        data-active={selected ? 'true' : undefined}
        aria-label={item.name}
        onClick={onSelect}
        className={cn(
          SIDEBAR_ROW,
          'text-foreground',
          dragging && 'cursor-grabbing bg-popover shadow-(--popover-edge)',
        )}
      >
        <span
          data-slot="settings-nav-icon"
          className={cn(SIDEBAR_ICON, "[&_svg:not([class*='size-'])]:size-4")}
        >
          <item.Mark aria-hidden />
        </span>
        <span title={item.name} className="min-w-0 flex-auto truncate text-left">
          {item.name}
        </span>
      </Button>
    </div>
  );
}

const keepInList: Modifier = ({ transform, draggingNodeRect, containerNodeRect }) => {
  if (draggingNodeRect === null || containerNodeRect === null) return { ...transform, x: 0 };
  const top = containerNodeRect.top - draggingNodeRect.top;
  const bottom = containerNodeRect.bottom - draggingNodeRect.bottom;
  return { ...transform, x: 0, y: Math.min(Math.max(transform.y, top), bottom) };
};

const COLLISION_HYSTERESIS_PX = 4;

export interface DragCollisionMemory {
  activeId: UniqueIdentifier | null;
  overId: UniqueIdentifier | null;
}

export function stabilizeClosestCollision({
  activeId,
  memory,
  collisions,
  droppableRects,
  collisionRect,
}: {
  activeId: UniqueIdentifier;
  memory: DragCollisionMemory;
  collisions: Collision[];
  droppableRects: Map<UniqueIdentifier, ClientRect>;
  collisionRect: ClientRect;
}): Collision[] {
  const closest = collisions[0];
  if (closest === undefined) {
    memory.overId = null;
    return collisions;
  }
  const closestId = closest.id;
  if (memory.activeId !== activeId) {
    memory.activeId = activeId;
    memory.overId = closestId;
    return collisions;
  }
  const previousId = memory.overId;
  if (previousId === null || previousId === closestId) {
    memory.overId = closestId;
    return collisions;
  }
  const previousRect = droppableRects.get(previousId);
  const closestRect = droppableRects.get(closestId);
  const previousCollision = collisions.find((collision) => collision.id === previousId);
  if (previousRect === undefined || closestRect === undefined || previousCollision === undefined) {
    memory.overId = closestId;
    return collisions;
  }
  const activeCenterY = collisionRect.top + collisionRect.height / 2;
  const previousCenterY = previousRect.top + previousRect.height / 2;
  const closestCenterY = closestRect.top + closestRect.height / 2;
  if (previousCenterY === closestCenterY) {
    memory.overId = closestId;
    return collisions;
  }
  const boundaryY = (previousCenterY + closestCenterY) / 2;
  const direction = Math.sign(closestCenterY - previousCenterY);
  const distancePastBoundary = (activeCenterY - boundaryY) * direction;
  if (distancePastBoundary < COLLISION_HYSTERESIS_PX) {
    return [
      previousCollision,
      ...collisions.filter((collision) => collision !== previousCollision),
    ];
  }
  memory.overId = closestId;
  return collisions;
}

function useHystereticClosestCenter() {
  const memory = useRef<DragCollisionMemory>({ activeId: null, overId: null });
  const resetCollisionMemory = useCallback(() => {
    memory.current = { activeId: null, overId: null };
  }, []);
  const collisionDetection = useCallback<CollisionDetection>(
    (args) =>
      stabilizeClosestCollision({
        activeId: args.active.id,
        memory: memory.current,
        collisions: closestCenter(args),
        droppableRects: args.droppableRects,
        collisionRect: args.collisionRect,
      }),
    [],
  );
  return { collisionDetection, resetCollisionMemory };
}

const KEYBOARD_CODES = {
  start: ['Space'],
  cancel: ['Escape'],
  end: ['Space', 'Enter'],
};

export interface SortableItemBind {
  rowRef: (node: HTMLElement | null) => void;
  rowListeners: DOMAttributes<HTMLDivElement> | undefined;
  activatorRef: (node: HTMLElement | null) => void;
  activatorProps: Record<string, unknown>;
  dragging: boolean;
  style: CSSProperties;
}

export function SortableGrip({ dragging, testId }: { dragging: boolean; testId: string }) {
  const { t } = useI18n();
  return (
    <Tooltip open={dragging ? false : undefined}>
      <TooltipTrigger
        render={
          <span
            aria-hidden
            data-testid={testId}
            className={cn(
              '-mr-1 flex h-5 w-4 flex-none items-center justify-center rounded-(--radius-mark) text-content-faint group-hover/row:text-content-secondary',
              dragging ? 'cursor-grabbing text-content-secondary' : 'cursor-grab',
            )}
          />
        }
      >
        <GripVertical className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="left" sideOffset={6}>
        {t('拖动调整优先级')}
      </TooltipContent>
    </Tooltip>
  );
}

export function SortableGripButton({
  label,
  testId,
  dragging,
  buttonRef,
  activatorProps,
}: {
  label: string;
  testId: string;
  dragging: boolean;
  buttonRef: Ref<HTMLButtonElement>;
  activatorProps: Record<string, unknown>;
}) {
  const { t } = useI18n();
  return (
    <Tooltip open={dragging ? false : undefined}>
      <TooltipTrigger
        render={
          <Button
            ref={buttonRef}
            variant="ghost"
            size="icon-xs"
            data-testid={testId}
            aria-label={label}
            {...activatorProps}
            className={cn(
              '-ml-1 flex-none text-content-faint group-hover/row:text-content-secondary hover:bg-transparent dark:hover:bg-transparent pointer-coarse:size-11',
              dragging ? 'cursor-grabbing text-content-secondary' : 'cursor-grab',
            )}
          />
        }
      >
        <GripVertical aria-hidden className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="left" sideOffset={6}>
        {t('拖动调整优先级')}
      </TooltipContent>
    </Tooltip>
  );
}

function SortableEntry<T>({
  id,
  item,
  renderItem,
}: {
  id: string;
  item: T;
  renderItem: (item: T, bind: SortableItemBind) => ReactNode;
}) {
  const { t } = useI18n();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  return renderItem(item, {
    rowRef: setNodeRef,
    rowListeners: listeners as DOMAttributes<HTMLDivElement> | undefined,
    activatorRef: setActivatorNodeRef,
    activatorProps: {
      ...attributes,
      role: undefined,
      tabIndex: undefined,
      'aria-pressed': undefined,
      'aria-roledescription': t('可拖动排序'),
    },
    dragging: isDragging,
    style: {
      transform: transform === null ? undefined : `translate3d(0, ${Math.round(transform.y)}px, 0)`,
      transition: transform === null ? undefined : transition,
    },
  });
}

export function SortableList<T>({
  items,
  getId,
  getName,
  onReorder,
  onDragStartId,
  className,
  renderItem,
}: {
  items: readonly T[];
  getId: (item: T) => string;
  getName: (item: T) => string;
  onReorder: (ids: string[]) => void;
  onDragStartId?: (id: string) => void;
  className?: string;
  renderItem: (item: T, bind: SortableItemBind) => ReactNode;
}) {
  const { t } = useI18n();
  const { collisionDetection, resetCollisionMemory } = useHystereticClosestCenter();
  const [optimisticIds, setOptimisticIds] = useState<string[] | null>(null);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: KEYBOARD_CODES,
    }),
  );
  const propIds = items.map(getId);
  const sameOrder =
    optimisticIds !== null &&
    optimisticIds.length === propIds.length &&
    optimisticIds.every((id, idx) => id === propIds[idx]);
  useEffect(() => {
    if (optimisticIds === null) return;
    if (sameOrder) {
      setOptimisticIds(null);
      return;
    }
    const OPTIMISTIC_REORDER_CLEAR_MS = 150;
    const timer = setTimeout(() => setOptimisticIds(null), OPTIMISTIC_REORDER_CLEAR_MS);
    return () => clearTimeout(timer);
  }, [optimisticIds, sameOrder]);

  const orderedItems =
    optimisticIds !== null && !sameOrder
      ? (() => {
          const byId = new Map(items.map((item) => [getId(item), item]));
          const next = optimisticIds.flatMap((id) => {
            const found = byId.get(id);
            return found === undefined ? [] : [found];
          });
          return next.length === items.length ? next : items;
        })()
      : items;
  const ids = orderedItems.map(getId);
  const nameOf = (id: string | number) => {
    const match = orderedItems.find((item) => getId(item) === id);
    return match === undefined ? String(id) : getName(match);
  };
  const positionOf = (id: string | number) => ids.indexOf(String(id)) + 1;
  const announcements: Announcements = {
    onDragStart: ({ active }) =>
      t('已拿起 {name}，在第 {n} 位', { name: nameOf(active.id), n: positionOf(active.id) }),
    onDragOver: ({ active, over }) =>
      over === null
        ? undefined
        : t('{name} 移到第 {n} 位', { name: nameOf(active.id), n: positionOf(over.id) }),
    onDragEnd: ({ active, over }) =>
      over === null
        ? t('{name} 放回原位', { name: nameOf(active.id) })
        : t('{name} 放在第 {n} 位', { name: nameOf(active.id), n: positionOf(over.id) }),
    onDragCancel: ({ active }) => t('{name} 放回原位', { name: nameOf(active.id) }),
  };
  const onDragStart = ({ active }: DragStartEvent) => {
    resetCollisionMemory();
    onDragStartId?.(String(active.id));
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    resetCollisionMemory();
    if (over === null || active.id === over.id) return;
    const nextIds = arrayMove(ids, ids.indexOf(String(active.id)), ids.indexOf(String(over.id)));
    setOptimisticIds(nextIds);
    onReorder(nextIds);
  };
  return (
    <div className="min-w-0">
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        modifiers={[keepInList]}
        autoScroll={false}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragCancel={resetCollisionMemory}
        accessibility={{
          announcements,
          screenReaderInstructions: {
            draggable: t('按空格键拿起，用上下方向键移动，再按空格键放下，按 Esc 取消。'),
          },
        }}
      >
        <SortableContext items={ids} strategy={verticalListSortingStrategy}>
          <div className={className}>
            {orderedItems.map((item) => {
              const id = getId(item);
              return <SortableEntry key={id} id={id} item={item} renderItem={renderItem} />;
            })}
          </div>
        </SortableContext>
      </DndContext>
    </div>
  );
}

function SortableRows({
  items,
  selectedId,
  onSelect,
  onReorder,
}: {
  items: ProviderItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onReorder: (ids: string[]) => void;
}) {
  return (
    <SortableList
      items={items}
      getId={(item) => item.id}
      getName={(item) => item.name}
      onReorder={onReorder}
      onDragStartId={onSelect}
      className="flex flex-col gap-0.5"
      renderItem={(item, bind) => (
        <ProviderInstanceRow
          item={item}
          selected={item.id === selectedId}
          onSelect={() => onSelect(item.id)}
          rowRef={bind.rowRef}
          rowListeners={bind.rowListeners}
          selectRef={bind.activatorRef}
          selectProps={bind.activatorProps}
          dragging={bind.dragging}
          style={bind.style}
        />
      )}
    />
  );
}

const LIST_CAPTION_CLS = 'm-0 px-3 pt-0.5 pb-1 text-caption font-medium text-content-secondary';

export const PROVIDER_PANE_WIDTH_DEFAULT = 264;
export const PROVIDER_PANE_WIDTH_MIN = 168;
export const PROVIDER_PANE_WIDTH_MAX = 360;
const PROVIDER_PANE_WIDTH_STEP = 16;
const PROVIDER_PANE_WIDTH_STORAGE_KEY = 'cairn:provider-list-width';

export function providerPaneMaxWidth(containerWidth?: number): number {
  if (containerWidth === undefined || containerWidth <= 0) return PROVIDER_PANE_WIDTH_MAX;
  return Math.max(
    PROVIDER_PANE_WIDTH_MIN,
    Math.min(PROVIDER_PANE_WIDTH_MAX, Math.floor(containerWidth * 0.35)),
  );
}

export function clampProviderPaneWidth(width: number, containerWidth?: number): number {
  const max = providerPaneMaxWidth(containerWidth);
  return Math.max(PROVIDER_PANE_WIDTH_MIN, Math.min(max, Math.round(width)));
}

function readStoredPaneWidth(): number {
  try {
    const raw = safeLocalStorage()?.getItem(PROVIDER_PANE_WIDTH_STORAGE_KEY);
    if (raw == null) return PROVIDER_PANE_WIDTH_DEFAULT;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? clampProviderPaneWidth(parsed) : PROVIDER_PANE_WIDTH_DEFAULT;
  } catch {
    return PROVIDER_PANE_WIDTH_DEFAULT;
  }
}

export function ProviderPaneResizeHandle({
  width,
  maxWidth,
  onResizeWidth,
}: {
  width: number;
  maxWidth: number;
  onResizeWidth: (next: number, persist: boolean) => void;
}) {
  const { t } = useI18n();
  const [tip, setTip] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    moved: boolean;
    nextWidth: number;
  } | null>(null);

  const setDragCursor = (active: boolean) => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.toggle('cursor-col-resize', active);
    }
  };

  useEffect(() => () => setDragCursor(false), []);

  const onPointerDown = (event: PointerEvent<HTMLHRElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    setTip(false);
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragCursor(true);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: width,
      moved: false,
      nextWidth: width,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLHRElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (!drag.moved && event.clientX === drag.startX) return;
    drag.moved = true;
    const clamped = Math.max(
      PROVIDER_PANE_WIDTH_MIN,
      Math.min(maxWidth, Math.round(drag.startWidth + event.clientX - drag.startX)),
    );
    drag.nextWidth = clamped;
    onResizeWidth(clamped, false);
  };

  const endDrag = (event: PointerEvent<HTMLHRElement>, commit: boolean) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragCursor(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (commit && drag.moved) {
      onResizeWidth(drag.nextWidth, true);
    } else if (!commit) {
      onResizeWidth(drag.startWidth, false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLHRElement>) => {
    const next =
      event.key === 'ArrowRight'
        ? width + PROVIDER_PANE_WIDTH_STEP
        : event.key === 'ArrowLeft'
          ? width - PROVIDER_PANE_WIDTH_STEP
          : event.key === 'Home'
            ? PROVIDER_PANE_WIDTH_MIN
            : event.key === 'End'
              ? maxWidth
              : null;
    if (next === null) return;
    event.preventDefault();
    const clamped = Math.max(PROVIDER_PANE_WIDTH_MIN, Math.min(maxWidth, next));
    onResizeWidth(clamped, true);
  };

  return (
    <div
      data-slot="provider-pane-resize-zone"
      className="relative flex w-px flex-none items-stretch bg-border"
    >
      <Tooltip open={tip} onOpenChange={(next) => setTip(next && dragRef.current === null)}>
        <TooltipTrigger
          render={
            <hr
              aria-orientation="vertical"
              aria-label={t('调整列表宽度')}
              aria-valuenow={width}
              aria-valuemin={PROVIDER_PANE_WIDTH_MIN}
              aria-valuemax={maxWidth}
              tabIndex={0}
              data-testid="provider-pane-resize"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={(event) => endDrag(event, true)}
              onPointerCancel={(event) => endDrag(event, false)}
              onDoubleClick={() =>
                onResizeWidth(
                  Math.max(
                    PROVIDER_PANE_WIDTH_MIN,
                    Math.min(maxWidth, PROVIDER_PANE_WIDTH_DEFAULT),
                  ),
                  true,
                )
              }
              onKeyDown={onKeyDown}
              className="absolute inset-y-0 -left-3 z-10 m-0 h-full w-6 cursor-col-resize touch-none border-0 outline-none after:absolute after:inset-y-0 after:left-1/2 after:w-0.5 after:-translate-x-1/2 after:bg-transparent after:transition-colors after:duration-(--dur-fast) after:ease-(--ease-standard) hover:after:bg-(--border) focus-visible:after:bg-(--focus-ring) active:after:bg-(--focus-ring)"
            />
          }
        />
        <TooltipContent side="right" sideOffset={8} className="pointer-events-none">
          {t('拖动调宽')}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

export function ProviderPanel({
  items,
  selectedId,
  onSelect,
  onReorder,
  onReorderLead,
  lead,
  caption,
  header,
  footer,
  empty,
  fixedLayout = false,
  children,
}: {
  items: ProviderItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onReorder?: (ids: string[]) => void;
  onReorderLead?: (ids: string[]) => void;
  lead?: { caption: string; items: ProviderItem[] };
  /** The sortable rows' caption, shown when there is a `lead`. */
  caption?: string;
  header?: ReactNode;
  footer?: ReactNode;
  empty?: ReactNode;
  fixedLayout?: boolean;
  children: ReactNode;
}) {
  const narrow = useMediaQuery('(max-width: 767px)');
  const [split, setSplit] = useState<HTMLDivElement | null>(null);
  const [paneWidth, setPaneWidth] = useState<number>(() => readStoredPaneWidth());
  const [containerWidth, setContainerWidth] = useState<number | undefined>(undefined);

  useLayoutEffect(() => {
    if (split === null || typeof ResizeObserver === 'undefined') return;
    const measure = () => setContainerWidth(split.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(split);
    return () => observer.disconnect();
  }, [split]);

  const maxWidth = providerPaneMaxWidth(containerWidth);
  const effectiveWidth = clampProviderPaneWidth(paneWidth, containerWidth);

  const handleResizeWidth = useCallback((next: number, persist: boolean) => {
    setPaneWidth(next);
    if (persist) {
      safeSetItem(PROVIDER_PANE_WIDTH_STORAGE_KEY, String(next));
    }
  }, []);

  if (items.length === 0 && (lead?.items.length ?? 0) === 0)
    return (
      <div data-testid="provider-editor" className="flex min-w-0 flex-col py-8">
        {empty}
      </div>
    );

  const listInner = (
    <>
      {lead !== undefined && lead.items.length > 0 && (
        <>
          <p className={LIST_CAPTION_CLS}>{lead.caption}</p>
          <div data-testid="provider-list-lead" className="flex flex-col gap-0.5">
            {onReorderLead === undefined ? (
              lead.items.map((item) => (
                <ProviderInstanceRow
                  key={item.id}
                  item={item}
                  selected={item.id === selectedId}
                  onSelect={() => onSelect(item.id)}
                />
              ))
            ) : (
              <SortableRows
                items={lead.items}
                selectedId={selectedId}
                onSelect={onSelect}
                onReorder={onReorderLead}
              />
            )}
          </div>
          {caption !== undefined && items.length > 0 && (
            <p className={cn(LIST_CAPTION_CLS, 'pt-4')}>{caption}</p>
          )}
        </>
      )}
      {onReorder === undefined ? (
        items.map((item) => (
          <ProviderInstanceRow
            key={item.id}
            item={item}
            selected={item.id === selectedId}
            onSelect={() => onSelect(item.id)}
          />
        ))
      ) : (
        <SortableRows
          items={items}
          selectedId={selectedId}
          onSelect={onSelect}
          onReorder={onReorder}
        />
      )}
    </>
  );

  if (fixedLayout && !narrow) {
    return (
      <SettingsPanel header={header} className="h-full min-h-0 flex-1">
        <div ref={setSplit} className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
          <div
            data-testid="provider-list"
            style={{ width: `${effectiveWidth}px` }}
            className="flex h-full min-h-0 flex-none flex-col overflow-hidden"
          >
            <div
              data-testid="provider-list-scroll"
              className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pt-2 pb-3"
            >
              {listInner}
            </div>
            {footer !== undefined && (
              <>
                <Separator />
                <div className="flex-none px-2 py-2">{footer}</div>
              </>
            )}
          </div>
          <ProviderPaneResizeHandle
            width={effectiveWidth}
            maxWidth={maxWidth}
            onResizeWidth={handleResizeWidth}
          />
          <div
            data-testid="provider-editor"
            className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden [&_[data-variant=destructive]]:text-foreground"
          >
            {children}
          </div>
        </div>
      </SettingsPanel>
    );
  }

  return (
    <SettingsPanel header={header}>
      <div className="flex min-w-0 flex-col">
        <div data-testid="provider-list" className="flex flex-col px-2 pt-2 pb-3">
          {listInner}
          {footer !== undefined && <div className="pt-1.5">{footer}</div>}
        </div>
        <Separator />
        <div
          data-testid="provider-editor"
          className="flex min-w-0 flex-col [&_[data-variant=destructive]]:text-foreground"
        >
          {children}
        </div>
      </div>
    </SettingsPanel>
  );
}

export function SignInAgainButton({
  onClick,
  pending = false,
  testId = 'subscription-sign-in-again',
}: {
  onClick: () => void;
  pending?: boolean;
  testId?: string;
}) {
  const { t } = useI18n();
  return (
    <Button variant="primary" size="sm" data-testid={testId} disabled={pending} onClick={onClick}>
      {pending && <RingSpinner aria-hidden data-icon="inline-start" />}
      {t('重新登录')}
    </Button>
  );
}
