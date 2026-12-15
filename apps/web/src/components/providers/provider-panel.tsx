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
  ChevronRight,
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
import type { ComponentType, CSSProperties, DOMAttributes, ReactNode, Ref, SVGProps } from 'react';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useMediaQuery } from '../../board/use-narrow.js';
import { useI18n } from '../../i18n/provider.js';
import { BackButton } from '../back-button.js';
import { SettingsFlat, SettingsPanel } from '../settings-list.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { RingSpinner } from '../ui/ring-spinner.js';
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
  showChevron = false,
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
  showChevron?: boolean;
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
        'group/row relative flex min-h-11 items-center gap-2 rounded-(--radius-control) px-2 py-1',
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
        className="h-auto min-h-9 min-w-0 flex-1 items-center justify-start gap-2 border-0 p-0 py-0.5 text-left font-normal whitespace-normal max-sm:min-h-11 pointer-coarse:min-h-11 hover:bg-transparent dark:hover:bg-transparent"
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
                className="truncate text-caption leading-tight text-content-secondary"
              >
                {item.secondary}
              </span>
            )}
          </span>
        </span>
        {(item.aside !== undefined || showStatusMark || showChevron) && (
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
            ) : !showChevron ? (
              <span data-testid="provider-status-slot" aria-hidden className="size-4 flex-none" />
            ) : null}
            {showChevron && (
              <ChevronRight aria-hidden className="size-4 flex-none text-content-secondary" />
            )}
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
              '-mr-1 flex h-5 w-4 flex-none items-center justify-center rounded-(--radius-mark) text-content-faint transition-opacity duration-(--dur-fast) group-hover/row:text-content-secondary group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100',
              dragging
                ? 'cursor-grabbing text-content-secondary opacity-100'
                : 'cursor-grab opacity-0',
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
              '-ml-1 flex-none text-content-faint group-hover/row:text-content-secondary hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring/50 dark:hover:bg-transparent pointer-coarse:size-11',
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
  showChevron = false,
}: {
  items: ProviderItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onReorder: (ids: string[]) => void;
  showChevron?: boolean;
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
          showChevron={showChevron}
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

const LIST_CAPTION_CLS = 'm-0 px-2.5 pt-2 pb-1 text-caption font-medium text-content-secondary';

export function ProviderPanel({
  items,
  selectedId,
  onSelect,
  onReorder,
  onReorderLead,
  lead,
  leadNotice,
  caption,
  header,
  footer,
  empty,
  narrowDetailOpen,
  onNarrowBack,
  children,
}: {
  items: ProviderItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onReorder?: (ids: string[]) => void;
  onReorderLead?: (ids: string[]) => void;
  lead?: { caption: string; items: ProviderItem[] };
  leadNotice?: ReactNode;
  /** The sortable rows' caption, shown when there is a `lead`. */
  caption?: string;
  header?: ReactNode;
  footer?: ReactNode;
  empty?: ReactNode;
  narrowDetailOpen?: boolean;
  onNarrowBack?: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const narrow = useMediaQuery('(max-width: 767px)');
  const [localDetailOpen, setLocalDetailOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const showDetail = narrow ? (narrowDetailOpen ?? localDetailOpen) : true;
  const scrollTop = () => {
    rootRef.current?.closest('.overflow-y-auto')?.scrollTo({ top: 0 });
  };
  const handleSelect = (id: string) => {
    onSelect(id);
    if (narrow) {
      setLocalDetailOpen(true);
      scrollTop();
    }
  };
  const handleBack = () => {
    setLocalDetailOpen(false);
    onNarrowBack?.();
    scrollTop();
  };
  if (items.length === 0 && lead === undefined)
    return (
      <div data-testid="provider-editor" className="flex min-w-0 flex-col py-8">
        {empty}
      </div>
    );
  const listNode = (
    <div
      data-testid="provider-list"
      className="flex min-w-0 flex-col rounded-(--radius-card) border border-border-subtle bg-group p-1"
    >
      {lead !== undefined && (
        <>
          <p className={LIST_CAPTION_CLS}>{lead.caption}</p>
          {leadNotice}
          <div data-testid="provider-list-lead" className="flex flex-col gap-0.5">
            {onReorderLead === undefined ? (
              lead.items.map((item) => (
                <ProviderInstanceRow
                  key={item.id}
                  item={item}
                  selected={!narrow && item.id === selectedId}
                  showChevron={narrow}
                  onSelect={() => handleSelect(item.id)}
                />
              ))
            ) : (
              <SortableRows
                items={lead.items}
                selectedId={narrow ? null : selectedId}
                onSelect={handleSelect}
                onReorder={onReorderLead}
                showChevron={narrow}
              />
            )}
          </div>
          {caption !== undefined && <p className={cn(LIST_CAPTION_CLS, 'pt-4')}>{caption}</p>}
        </>
      )}
      {onReorder === undefined ? (
        items.map((item) => (
          <ProviderInstanceRow
            key={item.id}
            item={item}
            selected={!narrow && item.id === selectedId}
            showChevron={narrow}
            onSelect={() => handleSelect(item.id)}
          />
        ))
      ) : (
        <SortableRows
          items={items}
          selectedId={narrow ? null : selectedId}
          onSelect={handleSelect}
          onReorder={onReorder}
          showChevron={narrow}
        />
      )}
      {footer !== undefined && <div className="p-1.5">{footer}</div>}
    </div>
  );
  const editorNode = (
    <div
      data-testid="provider-editor"
      className="flex min-w-0 flex-col gap-6 rounded-(--radius-card) bg-card p-5 shadow-(--e1) max-md:gap-5 max-md:p-4 [&_[data-variant=destructive]]:text-foreground"
    >
      {narrow && (
        <BackButton label={t('返回服务商列表')} testId="provider-back-list" onClick={handleBack} />
      )}
      {children}
    </div>
  );
  if (narrow) {
    return (
      <SettingsFlat>
        <div ref={rootRef} className="flex min-w-0 flex-col gap-3">
          {header}
          {showDetail ? editorNode : listNode}
        </div>
      </SettingsFlat>
    );
  }
  return (
    <SettingsPanel header={header} className="overflow-visible bg-transparent">
      <div
        ref={rootRef}
        className="grid min-w-0 grid-cols-[16.5rem_minmax(0,1fr)] items-start gap-3"
      >
        {listNode}
        {editorNode}
      </div>
    </SettingsPanel>
  );
}

function RenameTitle({ name, onRename }: { name: string; onRename: (next: string) => unknown }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string | null>(null);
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
    <Button
      variant="primary"
      size="sm"
      data-testid={testId}
      disabled={pending}
      className="max-sm:h-11 pointer-coarse:h-11"
      onClick={onClick}
    >
      {pending && <RingSpinner aria-hidden data-icon="inline-start" />}
      {t('重新登录')}
    </Button>
  );
}
