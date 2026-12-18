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
import {
  CircleCheck,
  CircleHelp,
  CircleMinus,
  CircleX,
  Clock3,
  GripVertical,
  OctagonX,
  Pencil,
  TriangleAlert,
} from 'lucide-react';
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
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useMediaQuery } from '../../board/use-narrow.js';
import { useFocusReturn } from '../../hooks/focus-return.js';
import { useI18n } from '../../i18n/provider.js';
import { safeLocalStorage, safeSetItem } from '../../safe-storage.js';
import { SettingsPanel } from '../settings-list.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { RingSpinner } from '../ui/ring-spinner.js';
import { Separator } from '../ui/separator.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';

export type ProviderMark = ComponentType<SVGProps<SVGSVGElement>>;

export type ProviderTone = 'ok' | 'warn' | 'fail' | 'off';
export type ProviderStatus = keyof typeof PROVIDER_STATUS;

export const PROVIDER_STATUS = {
  ok: { Icon: CircleCheck, tone: 'ok', label: '可用' },
  warn: { Icon: TriangleAlert, tone: 'warn', label: '需要处理' },
  fail: { Icon: OctagonX, tone: 'fail', label: '测试未通过' },
  off: { Icon: CircleHelp, tone: 'off', label: '未检查' },
  cooling: { Icon: Clock3, tone: 'off', label: '冷却中' },
  exhausted: { Icon: CircleMinus, tone: 'off', label: '额度用尽' },
  expired: { Icon: CircleX, tone: 'warn', label: '已过期' },
} as const;

export function isVisibleProviderStatus(glyph: ProviderStatus): boolean {
  return glyph !== 'ok' && glyph !== 'off';
}

export interface ProviderItem {
  id: string;
  name: string;
  secondary?: string | null;
  Mark: ProviderMark;
  version?: string | null;
  statusLabel: string;
  statusGlyph: ProviderStatus;
  tone: ProviderTone;
  aside?: ReactNode;
}

const TONE_INK: Record<ProviderTone, string> = {
  ok: 'text-running-text',
  warn: 'text-tint-wait-ink',
  fail: 'text-tint-fail-ink',
  off: 'text-content-secondary',
};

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
  grip,
}: {
  item: ProviderItem;
  selected: boolean;
  onSelect: () => void;
  grip?: ReactNode;
  rowRef?: (node: HTMLElement | null) => void;
  rowListeners?: DOMAttributes<HTMLDivElement>;
  selectRef?: Ref<HTMLButtonElement>;
  selectProps?: Record<string, unknown>;
  style?: CSSProperties;
  dragging?: boolean;
}) {
  const { t } = useI18n();
  const { Icon: StatusIcon, tone, label } = PROVIDER_STATUS[item.statusGlyph];
  const statusLabel = item.statusLabel || t(label);
  const showStatusMark = isVisibleProviderStatus(item.statusGlyph);
  return (
    <div
      ref={rowRef}
      style={style}
      {...rowListeners}
      data-testid="provider-instance"
      data-instance-id={item.id}
      data-tone={tone}
      data-dragging={dragging ? 'true' : undefined}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'group/row relative flex min-h-12 items-center gap-2 rounded-(--radius-control) px-2 py-1',
        grip !== undefined && 'pl-0.5',
        dragging
          ? 'z-10 cursor-grabbing bg-popover shadow-(--popover-edge)'
          : selected
            ? 'bg-(--menu-hover)'
            : 'hover:bg-sidebar-hover',
      )}
    >
      {grip}
      <Button
        ref={selectRef}
        variant="ghost"
        {...selectProps}
        aria-label={[
          item.name,
          item.secondary ?? null,
          item.version == null ? null : `v${item.version}`,
          statusLabel,
        ]
          .filter(Boolean)
          .join(' ')}
        onClick={onSelect}
        className="h-auto min-h-9 min-w-0 flex-1 items-center justify-start gap-2 border-0 p-0 text-left font-normal whitespace-normal pointer-coarse:min-h-11 hover:bg-transparent dark:hover:bg-transparent"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2 p-px">
          <item.Mark aria-hidden className="size-4 flex-none text-content-secondary" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1.5">
              <span title={item.name} className="truncate text-ui font-medium text-foreground">
                {item.name}
              </span>
              {item.version != null && (
                <code className="flex-none text-caption text-content-secondary">
                  v{item.version}
                </code>
              )}
            </span>
            {item.secondary != null && item.secondary !== '' && (
              <span
                data-testid="provider-secondary"
                title={item.secondary}
                className="truncate text-caption leading-4 text-content-secondary"
              >
                {item.secondary}
              </span>
            )}
          </span>
        </span>
        {(item.aside !== undefined || showStatusMark) && (
          <span className="flex flex-none flex-row items-center justify-end gap-1.5 self-stretch">
            {item.aside}
            {showStatusMark ? (
              <span
                data-testid="provider-status-mark"
                data-status={item.statusGlyph}
                role="img"
                aria-label={statusLabel}
                title={statusLabel}
                className={cn('flex size-4 items-center justify-center', TONE_INK[tone])}
              >
                <StatusIcon aria-hidden className="size-4" />
              </span>
            ) : item.aside === undefined ? (
              <span data-testid="provider-status-slot" aria-hidden className="size-4 flex-none" />
            ) : null}
          </span>
        )}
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
    const timer = setTimeout(() => setOptimisticIds(null), 150);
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
          grip={<SortableGrip dragging={bind.dragging} testId="provider-drag-grip" />}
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

const LIST_CAPTION_CLS = 'm-0 px-2 pt-2 pb-1 text-caption font-medium text-content-secondary';

export const PROVIDER_PANE_WIDTH_DEFAULT = 264;
export const PROVIDER_PANE_WIDTH_MIN = 204;
export const PROVIDER_PANE_WIDTH_MAX = 360;
const PROVIDER_PANE_WIDTH_STEP = 16;
const PROVIDER_PANE_WIDTH_STORAGE_KEY = 'cairn:provider-list-width';

export function providerPaneMaxWidth(containerWidth?: number): number {
  if (containerWidth === undefined || containerWidth <= 0) return PROVIDER_PANE_WIDTH_MAX;
  return Math.max(
    PROVIDER_PANE_WIDTH_MIN,
    Math.min(PROVIDER_PANE_WIDTH_MAX, Math.floor(containerWidth * 0.45)),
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
  editorBleed = false,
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
  editorBleed?: boolean;
  children: ReactNode;
}) {
  const narrow = useMediaQuery('(max-width: 767px)');
  const splitRef = useRef<HTMLDivElement>(null);
  const [paneWidth, setPaneWidth] = useState<number>(() => readStoredPaneWidth());
  const [containerWidth, setContainerWidth] = useState<number | undefined>(undefined);

  useLayoutEffect(() => {
    const node = splitRef.current;
    if (node === null || typeof ResizeObserver === 'undefined') return;
    const measure = () => setContainerWidth(node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [fixedLayout, narrow]);

  const maxWidth = providerPaneMaxWidth(containerWidth);
  const effectiveWidth = clampProviderPaneWidth(paneWidth, containerWidth);

  const handleResizeWidth = useCallback((next: number, persist: boolean) => {
    setPaneWidth(next);
    if (persist) {
      safeSetItem(PROVIDER_PANE_WIDTH_STORAGE_KEY, String(next));
    }
  }, []);

  if (items.length === 0 && lead === undefined)
    return (
      <div data-testid="provider-editor" className="flex min-w-0 flex-col py-8">
        {empty}
      </div>
    );

  const listInner = (
    <>
      {lead !== undefined && (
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
          {caption !== undefined && <p className={cn(LIST_CAPTION_CLS, 'pt-3')}>{caption}</p>}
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
        <div ref={splitRef} className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
          <div
            data-testid="provider-list"
            style={{ width: `${effectiveWidth}px` }}
            className="flex h-full min-h-0 flex-none flex-col overflow-hidden"
          >
            <div
              data-testid="provider-list-scroll"
              className="flex min-h-0 flex-1 flex-col overflow-y-auto p-1.5"
            >
              {listInner}
            </div>
            {footer !== undefined && (
              <>
                <Separator />
                <div className="flex-none p-1.5">{footer}</div>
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
            {editorBleed ? (
              children
            ) : (
              <div
                data-testid="provider-editor-scroll"
                className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4"
              >
                {children}
              </div>
            )}
          </div>
        </div>
      </SettingsPanel>
    );
  }

  return (
    <SettingsPanel header={header}>
      <div className="flex min-w-0 flex-col">
        <div data-testid="provider-list" className="flex flex-col p-1.5">
          {listInner}
          {footer !== undefined && <div className="pt-1.5">{footer}</div>}
        </div>
        <Separator />
        <div
          data-testid="provider-editor"
          className={cn(
            'flex min-w-0 flex-col [&_[data-variant=destructive]]:text-foreground',
            editorBleed ? 'p-0' : 'gap-5 p-4',
          )}
        >
          {children}
        </div>
      </div>
    </SettingsPanel>
  );
}

function RenameTitle({ name, onRename }: { name: string; onRename: (next: string) => unknown }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string | null>(null);
  const renameRef = useRef<HTMLButtonElement>(null);
  useFocusReturn(draft !== null, () => renameRef.current);
  if (draft !== null) {
    const commit = () => {
      const next = draft.trim();
      if (next === '' || next === name) {
        setDraft(null);
        return;
      }
      Promise.resolve(onRename(next)).then(
        () => setDraft(null),
        () => {},
      );
    };
    return (
      <Input
        autoFocus
        aria-label={t('名称')}
        data-testid="provider-rename-input"
        value={draft}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
          if (event.key === 'Escape') {
            event.stopPropagation();
            setDraft(null);
          }
        }}
        className="-ml-1.5 h-7 rounded-(--radius-control) px-1.5 text-body font-medium md:text-body"
      />
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            ref={renameRef}
            variant="ghost"
            data-testid="provider-rename"
            onClick={() => setDraft(name)}
            className="group/rename -ml-1.5 h-7 max-w-full justify-start gap-1 px-1.5 text-body font-medium text-foreground"
          />
        }
      >
        <span className="truncate">{name}</span>
        <Pencil
          aria-hidden
          className="hidden size-4 flex-none text-content-secondary group-hover/rename:block group-focus-visible/rename:block"
        />
      </TooltipTrigger>
      <TooltipContent sideOffset={6}>{t('点击改名')}</TooltipContent>
    </Tooltip>
  );
}

export function ProviderEditorHead({
  Mark,
  name,
  kind,
  version,
  aside,
  onRename,
}: {
  Mark: ProviderMark;
  name: string;
  /** The parts of the line under the name, joined by ` · `; a line wraps only after a dot, never inside a part. */
  kind: readonly string[];
  version?: string | null;
  aside?: ReactNode;
  onRename?: (next: string) => unknown;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <ProviderMarkTile Mark={Mark} />
      {/* Narrower than 8rem, the version and actions wrap to a second row so the name and its line keep their words. */}
      <div className="flex min-w-32 flex-1 basis-0 flex-col items-start">
        {onRename === undefined ? (
          <h2 className="m-0 max-w-full truncate text-body font-medium text-foreground">{name}</h2>
        ) : (
          <h2 className="m-0 flex max-w-full min-w-0 self-stretch">
            <RenameTitle key={name} name={name} onRename={onRename} />
          </h2>
        )}
        <span className="max-w-full wrap-anywhere text-ui text-content-secondary tabular-nums">
          {kind.map((part, index) => (
            <Fragment key={part}>
              {index > 0 && ' '}
              <span className="inline-block max-w-full">
                {part}
                {index < kind.length - 1 && ' ·'}
              </span>
            </Fragment>
          ))}
        </span>
      </div>
      {version != null && <code className="text-ui text-content-secondary">v{version}</code>}
      {aside != null && <div className="ml-auto flex-none">{aside}</div>}
    </div>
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
