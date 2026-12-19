import { cn } from 'cn';
import { Check } from 'lucide-react';
import {
  type CSSProperties,
  createContext,
  Fragment,
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { extractMarkdownMedia, MediaGalleryScope } from '../board/artifact/media-gallery.js';
import { DiffFence } from '../components/chat/diff-glance.js';
import type { BubbleRun } from '../components/chat/message-bubble.js';
import { CODE_PILL_CLS } from '../components/code-pill.js';
import { CopyIconButton } from '../components/copy-icon-button.js';
import { useArrivals } from '../components/growth.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { Separator } from '../components/ui/separator.js';
import type { DocSegment } from '../fixtures/records.js';
import { SCROLL_REGION_FOCUS_CLS, useScrollRegion } from '../hooks/use-scroll-region.js';
import { useI18n } from '../i18n/provider.js';
import { ChiefExpand } from '../icons/index.js';
import {
  type ChatBlock,
  type ChatBubbleGroup,
  chatBubbleGroups,
  type ListItem,
  parseChatMarkdown,
  streamingBubbleGroups,
  type TableAlign,
  type TaskItem,
  type TaskState,
} from '../lib/markdown.js';
import {
  ArtifactAttachment,
  ChatImageComparison,
  PrototypeEntryRow,
} from './artifact-attachment.js';
import { attachmentIdFromKey, COMPOSER_CHIP_LABEL } from './attachment-chip.js';
import { type CodeToken, highlightCode } from './code-highlight.js';
import { InlineHtmlKeyContext, isHtmlAttachmentKey } from './inline-html-policy.js';
import { Segments } from './segments.js';

const LazyMermaidBlock = lazy(() =>
  import('./mermaid-block.js').then((m) => ({ default: m.MermaidBlock })),
);

import {
  WorkspaceFileConversationContext,
  WorkspaceFileSourceContext,
} from './workspace-file-link.js';

export { attachmentIdFromKey, COMPOSER_CHIP_LABEL };

const HEAD_SIZE: Record<number, string> = {
  1: 'text-md-h1 text-(--foreground)',
  2: 'text-body text-(--foreground)',
  3: 'text-ui text-content-secondary',
  4: 'text-ui text-content-secondary',
  5: 'text-caption text-content-secondary',
  6: 'text-caption text-content-secondary',
};

function HeadingTag({ level, segments }: { level: number; segments: DocSegment[] }) {
  const clamped = Math.min(6, Math.max(1, level));
  const Tag = `h${clamped}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
  return (
    <Tag
      className={`chat-md-head chat-md-head--${clamped} m-0 font-semibold ${HEAD_SIZE[clamped] ?? ''}`}
    >
      <Segments segments={segments} codeClassName="chat-code" />
    </Tag>
  );
}

const TASK_ICON_BOX =
  'mt-0.5 flex size-4 flex-none items-center justify-center rounded-full select-none';

const TASK_FADE = 'transition-[opacity,transform] duration-200 ease-out';

function TaskIcon({ state, grow = false }: { state: TaskState; grow?: boolean }) {
  return (
    <span className={`${TASK_ICON_BOX} relative`} data-task-icon={state}>
      <span
        className={`absolute inset-0 rounded-full border-[1.5px] border-dashed border-(--text-secondary) ${TASK_FADE} ${state === 'todo' ? 'opacity-100' : 'opacity-0'}`}
      />
      <span
        className={`absolute inset-0 rounded-full border-[1.5px] border-(--border) border-t-(--text-secondary) ${TASK_FADE} ${state === 'doing' ? 'animate-spin opacity-100 motion-reduce:animate-none' : 'opacity-0'}`}
      />
      <span
        className={`absolute inset-0 flex items-center justify-center rounded-full bg-(--text-secondary) text-(--card) check-scale ${state === 'done' ? 'scale-100 opacity-100' : 'scale-50 opacity-0'} ${grow ? 'grow-check' : ''}`}
      >
        <Check width={10} height={10} />
      </span>
    </span>
  );
}

const taskKey = (item: TaskItem) => item.segments.map((segment) => segment.text).join('');

function useJustDone(items: TaskItem[], live: boolean): ReadonlySet<string> {
  const seen = useRef(new Map<string, TaskState>());
  const doneAt = useRef(new Map<string, number>());
  const now = Date.now();
  for (const item of items) {
    const key = taskKey(item);
    const before = seen.current.get(key);
    if (live && before !== undefined && before !== 'done' && item.state === 'done')
      doneAt.current.set(key, now);
    seen.current.set(key, item.state);
  }
  return new Set([...doneAt.current].filter(([, at]) => now - at < 1500).map(([key]) => key));
}

export function TaskCard({ items, live = false }: { items: TaskItem[]; live?: boolean }) {
  const keys = items.map(taskKey);
  const arrived = useArrivals(live ? keys : []);
  const justDone = useJustDone(items, live);
  return (
    <ul
      className="flex list-none flex-col gap-2 rounded-(--radius-card) bg-(--card) px-4 py-3.5 font-sans font-normal shadow-(--e1)"
      data-testid="md-tasks"
    >
      {items.map((item, i) => (
        <li
          key={i}
          className={cn('flex flex-col text-ui', arrived.has(keys[i] ?? '') && 'grow-enter')}
          data-testid="md-task"
          data-state={item.state}
          data-grow={arrived.has(keys[i] ?? '') ? '' : undefined}
        >
          <div className="flex items-start gap-3">
            <TaskIcon state={item.state} grow={justDone.has(keys[i] ?? '')} />
            <span
              className={cn(
                'min-w-0 line-through transition-[color,text-decoration-color] duration-200 ease-out',
                item.state === 'done'
                  ? 'text-(--text-secondary) decoration-(--text-secondary)'
                  : 'text-(--foreground) decoration-transparent',
                justDone.has(keys[i] ?? '') && item.state === 'done' && 'decoration-transparent',
              )}
            >
              <span
                className={cn(
                  justDone.has(keys[i] ?? '') && item.state === 'done' && 'grow-strike',
                )}
              >
                <Segments segments={item.segments} codeClassName="chat-code" />
              </span>
            </span>
          </div>
          {item.note !== undefined && (
            <div
              className="pl-7 text-ui leading-5 text-(--text-secondary)"
              data-testid="md-task-note"
            >
              {item.note}
            </div>
          )}
          {item.blocks.length > 0 && (
            <div className="mt-1 min-w-0 pl-7 text-(--foreground)" data-testid="md-task-children">
              <MarkdownBlocks blocks={item.blocks} depth={1} flow="list" />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

const TABLE_ALIGN_CLS: Record<Exclude<TableAlign, null>, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
};

function cellAlignClass(align: TableAlign | undefined): string {
  return align != null ? TABLE_ALIGN_CLS[align] : 'text-left';
}

const TABLE_CELL_INNER_CLS = 'whitespace-normal wrap-break-word';

const WIDE_CHAR =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|[\u{1f000}-\u{3ffff}]/u;

/** A cell's one-line width in em, rounded up: a wide (CJK, fullwidth, emoji) character is 1em, any other 0.6em. */
function cellTextEm(cell: DocSegment[]): number {
  let em = 0;
  for (const seg of cell) {
    for (const char of seg.text) em += WIDE_CHAR.test(char) ? 1 : 0.6;
    if (seg.style === 'code') em += 0.6;
  }
  return Math.ceil(em * 10) / 10;
}

/**
 * A cell keeps its text on one line up to the column floor, so a short label stays whole; a longer cell wraps but never
 * narrows below the floor (`--md-table-floor`, set by `fitTable`).
 */
function cellFloor(cell: DocSegment[]): CSSProperties {
  return { minWidth: `min(${cellTextEm(cell)}em, var(--md-table-floor, 7rem))` };
}

const COMPACT_ROOM = 448;
const TABLE_ANCESTOR_ROOT_SELECTOR =
  '[data-slot="message"], [data-testid="chief-body"], [data-testid="side-panel-scroll"], [data-testid="dialog-body"]';

interface TableFitSnapshot {
  room: number;
  columns: number;
  block: Extract<ChatBlock, { kind: 'table' }>;
  compact: boolean;
  scrollable: boolean;
  floor: string;
}

function horizontalInset(el: HTMLElement, includeBorder: boolean): number {
  const cs = getComputedStyle(el);
  const padding =
    (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0);
  if (!includeBorder) return padding;
  const border =
    (Number.parseFloat(cs.borderLeftWidth) || 0) + (Number.parseFloat(cs.borderRightWidth) || 0);
  return padding + border;
}

const FIXED_WIDTH_CLASS =
  /^(?:w|max-w|basis)-(?:\d+(?:\/\d+)?|\[[^\]]+\]|px|xs|sm|md|lg|xl|[2-7]xl)$/;

function hasExplicitSizeValue(value: string | undefined): boolean {
  return (
    value !== undefined &&
    value !== '' &&
    value !== 'auto' &&
    value !== 'fit-content' &&
    value !== 'max-content' &&
    value !== 'min-content'
  );
}

function hasConstrainedMaxWidth(value: string | undefined): boolean {
  return (
    value !== undefined && hasExplicitSizeValue(value) && value !== 'none' && !value.endsWith('%')
  );
}

function hasFixedFlexBasis(value: string | undefined): boolean {
  return hasExplicitSizeValue(value) && value !== 'content' && value !== '0px' && value !== '0%';
}

function hasConstrainedSizing(el: HTMLElement, cs: CSSStyleDeclaration): boolean {
  if (hasExplicitSizeValue(el.style.width)) return true;
  if (hasConstrainedMaxWidth(cs.maxWidth) || hasConstrainedMaxWidth(el.style.maxWidth)) return true;
  if (hasFixedFlexBasis(cs.flexBasis) || hasFixedFlexBasis(el.style.flexBasis)) return true;
  const classAttr = el.getAttribute('class') ?? '';
  for (const token of classAttr.split(/\s+/)) {
    if (
      token !== '' &&
      FIXED_WIDTH_CLASS.test(token) &&
      !(token.startsWith('max-w-[') && token.endsWith('%]'))
    ) {
      return true;
    }
  }
  return false;
}

function isShrinkWrapped(
  el: HTMLElement,
  cs: CSSStyleDeclaration,
  parentCs: CSSStyleDeclaration | null,
): boolean {
  if (el.classList.contains('w-fit') || cs.width === 'fit-content') return true;
  if (cs.display.startsWith('inline')) return true;
  if (parentCs !== null && (parentCs.display === 'flex' || parentCs.display === 'inline-flex')) {
    if (parentCs.flexDirection.startsWith('column')) {
      const align =
        cs.alignSelf === 'auto' || cs.alignSelf === '' ? parentCs.alignItems : cs.alignSelf;
      const alignsContent =
        align === 'flex-start' ||
        align === 'start' ||
        align === 'flex-end' ||
        align === 'end' ||
        align === 'center' ||
        align === 'self-start' ||
        align === 'self-end';
      if (alignsContent && !el.classList.contains('w-full')) {
        return true;
      }
    } else if (
      parentCs.flexDirection.startsWith('row') &&
      cs.flexGrow === '0' &&
      !el.classList.contains('w-full') &&
      !hasConstrainedSizing(el, cs)
    ) {
      return true;
    }
  }
  return false;
}

function resolveTableRoom(scroller: HTMLElement): {
  container: HTMLElement | null;
  room: number;
} {
  const ancestors: HTMLElement[] = [];
  let cur = scroller.parentElement;
  for (let depth = 0; cur !== null && depth < 12; depth += 1) {
    ancestors.push(cur);
    if (
      cur === document.body ||
      cur === document.documentElement ||
      cur.matches(TABLE_ANCESTOR_ROOT_SELECTOR)
    ) {
      break;
    }
    cur = cur.parentElement;
  }
  if (ancestors.length === 0) {
    return { container: null, room: scroller.clientWidth };
  }
  const styles = ancestors.map((el) => getComputedStyle(el));
  let lastShrinkIndex = -1;
  for (let i = 0; i < ancestors.length - 1; i += 1) {
    const el = ancestors[i];
    const cs = styles[i];
    const parentCs = styles[i + 1] ?? null;
    if (el !== undefined && cs !== undefined && isShrinkWrapped(el, cs, parentCs)) {
      lastShrinkIndex = i;
    }
  }
  const containerIndex = lastShrinkIndex + 1;
  const container = ancestors[containerIndex] ?? ancestors[0] ?? null;
  if (container === null) return { container: null, room: scroller.clientWidth };
  let inset = horizontalInset(container, false) + horizontalInset(scroller, true);
  for (let i = 0; i < containerIndex; i += 1) {
    const intermediate = ancestors[i];
    if (intermediate !== undefined) inset += horizontalInset(intermediate, true);
  }
  return { container, room: Math.max(0, Math.floor(container.clientWidth - inset)) };
}

function fitTable(
  scroller: HTMLElement,
  table: HTMLTableElement,
  block: Extract<ChatBlock, { kind: 'table' }>,
  lastFitRef: { current: TableFitSnapshot | null },
): HTMLElement | null {
  const columns = block.header.length;
  const { container, room } = resolveTableRoom(scroller);
  const cached = lastFitRef.current;
  if (
    cached !== null &&
    cached.room === room &&
    cached.columns === columns &&
    cached.block === block
  ) {
    return container;
  }
  const compact = room < COMPACT_ROOM;
  if (cached === null || cached.compact !== compact) {
    table.toggleAttribute('data-compact', compact);
  }
  let domScrollable = cached?.scrollable ?? false;
  if (domScrollable) {
    table.toggleAttribute('data-scrollable', false);
    domScrollable = false;
  }
  const share = Math.floor((room - 1) / Math.max(1, columns)) - (compact ? 16 : 24);
  const baseFloor = `clamp(4rem, ${share}px, 7rem)`;
  let domFloor = cached?.floor ?? null;
  if (domFloor !== baseFloor) {
    table.style.setProperty('--md-table-floor', baseFloor);
    domFloor = baseFloor;
  }
  const headHeight = table.tHead?.getBoundingClientRect().height ?? 0;
  const scrollable = scroller.scrollWidth > scroller.clientWidth || headHeight > 56;
  if (domScrollable !== scrollable) {
    table.toggleAttribute('data-scrollable', scrollable);
    domScrollable = scrollable;
  }
  const nextFloor = scrollable ? '10rem' : baseFloor;
  if (domFloor !== nextFloor) {
    table.style.setProperty('--md-table-floor', nextFloor);
  }
  lastFitRef.current = {
    room,
    columns,
    block,
    compact,
    scrollable: domScrollable,
    floor: nextFloor,
  };
  return container;
}

const tableSyncCallbacks = new Map<Element, Set<() => void>>();
const tablePendingCallbacks = new Set<() => void>();
let tableSyncFrame = 0;
let sharedTableResizeObserver: ResizeObserver | null = null;

function flushTableSyncs(): void {
  tableSyncFrame = 0;
  const callbacks = [...tablePendingCallbacks];
  tablePendingCallbacks.clear();
  for (const run of callbacks) run();
}

function observeTableContainer(target: Element, callback: () => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {};
  if (sharedTableResizeObserver === null) {
    sharedTableResizeObserver = new ResizeObserver((entries) => {
      let scheduled = false;
      for (const entry of entries) {
        const listeners = tableSyncCallbacks.get(entry.target);
        if (listeners === undefined) continue;
        for (const listener of listeners) {
          tablePendingCallbacks.add(listener);
          scheduled = true;
        }
      }
      if (scheduled && tableSyncFrame === 0) {
        tableSyncFrame = requestAnimationFrame(flushTableSyncs);
      }
    });
  }
  let listeners = tableSyncCallbacks.get(target);
  if (listeners === undefined) {
    listeners = new Set();
    tableSyncCallbacks.set(target, listeners);
    sharedTableResizeObserver.observe(target);
  }
  listeners.add(callback);
  return () => {
    tablePendingCallbacks.delete(callback);
    const current = tableSyncCallbacks.get(target);
    if (current === undefined) return;
    current.delete(callback);
    if (current.size === 0) {
      tableSyncCallbacks.delete(target);
      sharedTableResizeObserver?.unobserve(target);
    }
    if (tablePendingCallbacks.size === 0 && tableSyncFrame !== 0) {
      cancelAnimationFrame(tableSyncFrame);
      tableSyncFrame = 0;
    }
  };
}

const TABLE_CELL_CLS = 'px-3 py-1.5 align-top group-data-compact/md-table:px-2';

function MarkdownTable({ block }: { block: Extract<ChatBlock, { kind: 'table' }> }) {
  const { t } = useI18n();
  const scrollLabel = t('可横向滚动的表格');
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const lastFitRef = useRef<TableFitSnapshot | null>(null);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const table = tableRef.current;
    if (scroller === null || table === null) return;
    const sync = () => fitTable(scroller, table, block, lastFitRef);
    const container = sync();
    if (container === null) return;
    return observeTableContainer(container, () => {
      sync();
    });
  }, [block]);
  useScrollRegion(scrollerRef, scrollLabel);

  return (
    <div
      ref={scrollerRef}
      className={cn(
        'w-fit max-w-full overflow-x-auto overscroll-x-contain rounded-(--radius-card) border border-border bg-card dark:bg-background',
        SCROLL_REGION_FOCUS_CLS,
        'scroll-fade-h',
      )}
      data-testid="md-table"
    >
      <table ref={tableRef} className="group/md-table border-collapse text-ui text-(--foreground)">
        <thead className="bg-secondary group-data-scrollable/md-table:[&_wbr]:hidden">
          <tr className="border-b border-border">
            {block.header.map((cell, ci) => (
              <th
                key={ci}
                className={cn(
                  TABLE_CELL_CLS,
                  'font-semibold group-data-scrollable/md-table:whitespace-nowrap',
                  cellAlignClass(block.align[ci]),
                )}
              >
                <div
                  className={cn(
                    TABLE_CELL_INNER_CLS,
                    'group-data-scrollable/md-table:whitespace-nowrap',
                  )}
                  style={cellFloor(cell)}
                >
                  <Segments segments={cell} codeClassName="chat-code" breakTokens />
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, ri) => (
            <tr key={ri} className="border-b border-border-subtle last:border-b-0">
              {row.map((cell, ci) => (
                <td key={ci} className={cn(TABLE_CELL_CLS, cellAlignClass(block.align[ci]))}>
                  <div className={TABLE_CELL_INNER_CLS} style={cellFloor(cell)}>
                    <Segments segments={cell} codeClassName="chat-code" breakTokens />
                  </div>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const BULLET_STYLES = ['list-disc', 'list-[circle]', 'list-[square]'] as const;
const ORDINAL_STYLES = ['list-decimal', 'list-[lower-alpha]', 'list-[lower-roman]'] as const;

const ListRun = createContext<{ ordered: boolean; run: number } | null>(null);

function listStyle(ordered: boolean, depth: number): string {
  const styles = ordered ? ORDINAL_STYLES : BULLET_STYLES;
  return styles[Math.min(depth, styles.length - 1)] ?? styles[0];
}

function TaskBox({ checked }: { checked: boolean }) {
  return (
    <Checkbox
      checked={checked}
      readOnly
      disabled
      className="mt-0.5 size-4 cursor-default rounded-full border-[1.5px] border-dashed border-(--text-secondary) bg-transparent data-checked:border-solid data-checked:border-(--text-secondary) data-checked:bg-(--text-secondary) data-checked:text-(--card) dark:bg-transparent dark:data-checked:border-(--text-secondary) dark:data-checked:bg-(--text-secondary) data-disabled:opacity-100 [&_svg]:size-2.5!"
      data-testid="md-checkbox"
    />
  );
}

function MarkdownList({
  block,
  depth,
}: {
  block: Extract<ChatBlock, { kind: 'list' }>;
  depth: number;
}) {
  const Tag = block.ordered ? 'ol' : 'ul';
  const parent = useContext(ListRun);
  const run = parent !== null && parent.ordered === block.ordered ? parent.run + 1 : 0;
  const taskList = block.items.every((item) => item.checked !== null);
  const twoDigit = block.ordered && block.start + block.items.length - 1 >= 10;
  return (
    <Tag
      className={cn(
        'm-0',
        taskList
          ? 'list-none ps-2'
          : `${twoDigit ? 'ps-6' : 'ps-5'} ${listStyle(block.ordered, run)}`,
      )}
      data-testid={block.ordered ? 'md-list-ordered' : taskList ? 'md-list-task' : 'md-list-bullet'}
      {...(block.ordered && block.start !== 1 ? { start: block.start } : {})}
    >
      <ListRun.Provider value={{ ordered: block.ordered, run }}>
        {block.items.map((item, i) => (
          <MarkdownListItem
            key={i}
            item={item}
            ordered={block.ordered}
            depth={depth}
            value={block.start + i}
          />
        ))}
      </ListRun.Provider>
    </Tag>
  );
}

function MarkdownListItem({
  item,
  ordered,
  depth,
  value,
}: {
  item: ListItem;
  ordered: boolean;
  depth: number;
  value: number;
}) {
  const body = <MarkdownBlocks blocks={item.blocks} depth={depth + 1} flow="list" />;
  return (
    <li
      className={cn(
        'chat-md-item marker:text-(--foreground)',
        ordered ? 'chat-md-item--ordered' : 'chat-md-item--bullet',
        item.checked !== null && 'flex items-start gap-3',
        item.checked === true && 'text-(--text-secondary) line-through',
      )}
      data-testid={
        item.checked !== null ? 'md-item-task' : ordered ? 'md-item-ordered' : 'md-item-bullet'
      }
      data-depth={depth}
      {...(ordered ? { value } : {})}
    >
      {item.checked !== null ? (
        <>
          <TaskBox checked={item.checked} />
          <div className="min-w-0">{body}</div>
        </>
      ) : (
        body
      )}
    </li>
  );
}

function AttachmentBlock({ name, attachmentKey }: { name: string; attachmentKey: string }) {
  return (
    <div className="chat-md-attachment w-full">
      <ArtifactAttachment name={name} attachmentKey={attachmentKey} />
    </div>
  );
}

type Flow = 'prose' | 'bubble' | 'list';

const FLOW_GAP: Record<Flow, string> = {
  prose: 'mt-prose-flow',
  bubble: 'mt-1',
  list: 'mt-0.5',
};

const BUBBLE_SPACED_GAP = 'mt-3';

const ReplyContext = createContext(false);
const InlineOnlyContext = createContext(false);

const EMBEDDED_MEDIA_BLOCK_KINDS = new Set<ChatBlock['kind']>([
  'attachment',
  'image-compare',
  'prototype-entry',
  'images',
]);

function embeddedBlockLabel(block: ChatBlock): string | null {
  switch (block.kind) {
    case 'attachment':
    case 'prototype-entry':
      return block.name;
    case 'image-compare':
      return block.items.map((item) => item.name).join(' · ');
    case 'images':
      return block.segments.map((seg) => seg.text).join(' ');
    default:
      return null;
  }
}

function visibleBlocksForMode(blocks: ChatBlock[], inlineOnly: boolean): ChatBlock[] {
  if (!inlineOnly) return blocks;
  const nonMedia = blocks.filter(
    (block) =>
      !EMBEDDED_MEDIA_BLOCK_KINDS.has(block.kind) &&
      !(block.kind === 'code' && block.lang === 'mermaid'),
  );
  if (nonMedia.length > 0) return nonMedia;
  const labels = blocks
    .map(embeddedBlockLabel)
    .filter((label): label is string => label !== null && label.trim() !== '');
  if (labels.length === 0) return [];
  return [{ kind: 'para', segments: [{ text: labels.join(' · ') }] }];
}

const MarkdownBlock = memo(function MarkdownBlock({
  block,
  depth,
}: {
  block: ChatBlock;
  depth: number;
}) {
  const reply = useContext(ReplyContext);
  const inlineOnly = useContext(InlineOnlyContext);
  if (inlineOnly) {
    switch (block.kind) {
      case 'attachment':
      case 'image-compare':
      case 'prototype-entry':
      case 'images':
        return null;
      case 'code':
        if (block.lang === 'mermaid') return null;
        return (
          <p className="chat-para m-0">
            <code translate="no" className={CODE_PILL_CLS}>
              {block.text}
            </code>
          </p>
        );
      case 'tasks':
        return (
          <div className="flex flex-col gap-0.5">
            {block.items.map((item, i) => (
              <p key={i} className="chat-para m-0">
                <Segments segments={item.segments} codeClassName="chat-code" />
              </p>
            ))}
          </div>
        );
      case 'table':
        return (
          <div className="flex flex-col gap-0.5">
            {[block.header, ...block.rows].map((row, rowIndex) => (
              <p key={rowIndex} className="chat-para m-0">
                {row.map((cell, cellIndex) => (
                  <Fragment key={cellIndex}>
                    {cellIndex > 0 && ' · '}
                    <Segments segments={cell} codeClassName="chat-code" />
                  </Fragment>
                ))}
              </p>
            ))}
          </div>
        );
      default:
        break;
    }
  }
  switch (block.kind) {
    case 'head':
      return <HeadingTag level={block.level} segments={block.segments} />;
    case 'tasks':
      return <TaskCard items={block.items} />;
    case 'code': {
      const code = (
        <CodeBlock
          {...(block.lang !== undefined ? { lang: block.lang } : {})}
          {...(block.name !== undefined ? { name: block.name } : {})}
          text={block.text}
        />
      );
      if (reply && (block.lang === 'diff' || block.lang === 'patch'))
        return <DiffFence text={block.text} fallback={code} />;
      return block.lang === 'mermaid' ? (
        <Suspense fallback={code}>
          <LazyMermaidBlock text={block.text} source={code} />
        </Suspense>
      ) : (
        code
      );
    }
    case 'attachment':
      return <AttachmentBlock name={block.name} attachmentKey={block.key} />;
    case 'image-compare':
      return (
        <div className="chat-md-attachment w-full">
          <ChatImageComparison items={block.items} />
        </div>
      );
    case 'prototype-entry':
      return (
        <div className="chat-md-attachment w-full">
          <PrototypeEntryRow name={block.name} attachmentKey={block.key} />
        </div>
      );
    case 'images':
      return (
        <div className="flex flex-col items-start gap-2">
          <Segments segments={block.segments} codeClassName="chat-code" />
        </div>
      );
    case 'table':
      return <MarkdownTable block={block} />;
    case 'list':
      return <MarkdownList block={block} depth={depth} />;
    case 'quote':
      return (
        <blockquote
          className="m-0 ms-2 border-s-3 border-border ps-3.5 text-(--text-secondary)"
          data-testid="md-quote"
        >
          <MarkdownBlocks blocks={block.blocks} depth={depth} flow="bubble" />
        </blockquote>
      );
    case 'rule':
      return <Separator />;
    case 'para':
      return (
        <p className="chat-para m-0">
          <Segments segments={block.segments} codeClassName="chat-code" />
        </p>
      );
  }
});

function MarkdownBlocks({
  blocks,
  depth,
  flow,
  spaced,
}: {
  blocks: ChatBlock[];
  depth: number;
  flow: Flow;
  spaced?: boolean[];
}) {
  const inlineOnly = useContext(InlineOnlyContext);
  const visible = visibleBlocksForMode(blocks, inlineOnly);
  return visible.map((block, i) => (
    <div
      key={i}
      className={cn(
        'chat-md-block',
        i > 0 && (spaced?.[i] === true ? BUBBLE_SPACED_GAP : FLOW_GAP[flow]),
      )}
      data-kind={block.kind}
    >
      <MarkdownBlock block={block} depth={depth} />
    </div>
  ));
}

function capitalize(lang: string): string {
  return lang.charAt(0).toUpperCase() + lang.slice(1);
}

function CodeLines({ lines, text }: { lines: CodeToken[][] | null; text: string }) {
  if (lines === null) return text;
  return lines.map((line, row) => (
    <Fragment key={row}>
      {row > 0 && '\n'}
      {line.map((token, col) =>
        token.color === undefined ? (
          token.content
        ) : (
          <span key={col} style={{ color: token.color }}>
            {token.content}
          </span>
        ),
      )}
    </Fragment>
  ));
}

const CODE_BTN_CLS =
  'size-8 flex-none cursor-pointer rounded-(--radius-control) text-foreground transition-none hover:bg-(--menu-hover) dark:hover:bg-(--menu-hover)';

const CODE_TOKEN_CACHE = new Map<string, CodeToken[][]>();
const MAX_CODE_TOKEN_CACHE = 256;

function readCachedTokens(key: string): CodeToken[][] | null {
  const hit = CODE_TOKEN_CACHE.get(key);
  if (hit === undefined) return null;
  CODE_TOKEN_CACHE.delete(key);
  CODE_TOKEN_CACHE.set(key, hit);
  return hit;
}

function writeCachedTokens(key: string, lines: CodeToken[][]): void {
  if (CODE_TOKEN_CACHE.has(key)) CODE_TOKEN_CACHE.delete(key);
  else if (CODE_TOKEN_CACHE.size >= MAX_CODE_TOKEN_CACHE) {
    const oldest = CODE_TOKEN_CACHE.keys().next().value;
    if (oldest !== undefined) CODE_TOKEN_CACHE.delete(oldest);
  }
  CODE_TOKEN_CACHE.set(key, lines);
}

function useCachedCodeTokens(text: string, lang: string | undefined): CodeToken[][] | null {
  const cacheKey = lang === undefined ? null : `${lang}\0${text}`;
  const cached = cacheKey === null ? null : readCachedTokens(cacheKey);
  const [resolved, setResolved] = useState<{ key: string; lines: CodeToken[][] } | null>(null);
  useEffect(() => {
    if (lang === undefined || cacheKey === null || readCachedTokens(cacheKey) !== null) return;
    let live = true;
    const timer = setTimeout(() => {
      void highlightCode(text, lang).then((lines) => {
        if (lines === null) return;
        writeCachedTokens(cacheKey, lines);
        if (live) setResolved({ key: cacheKey, lines });
      });
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [cacheKey, lang, text]);
  if (cached !== null) return cached;
  return resolved !== null && resolved.key === cacheKey ? resolved.lines : null;
}

function CodeBlock({ lang, name, text }: { lang?: string; name?: string; text: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const codeScrollerRef = useRef<HTMLDivElement>(null);
  const dialogCodeScrollerRef = useRef<HTMLDivElement>(null);
  const scrollLabel = t('可横向滚动的代码');
  useScrollRegion(codeScrollerRef, scrollLabel);
  useScrollRegion(dialogCodeScrollerRef, scrollLabel, expanded);
  const lines = useCachedCodeTokens(text, lang);
  const label = name ?? lang ?? t('代码');
  const title =
    name ?? (lang === undefined ? t('代码') : t('{lang} 代码', { lang: capitalize(lang) }));
  return (
    <div
      className="w-fit min-w-48 max-w-full rounded-(--radius-card) border border-border bg-card dark:bg-background"
      data-testid="md-code-block"
    >
      <div className="flex h-10 items-center gap-0 border-b border-border pr-1.5 pl-5 select-none">
        <span
          className="min-w-0 flex-1 truncate font-sans text-code-lang text-content-secondary"
          data-testid="md-code-lang"
          title={label}
        >
          {label}
        </span>
        <IconTooltip
          label={t('展开')}
          trigger={
            <Button
              variant="ghost"
              size="icon"
              className={CODE_BTN_CLS}
              data-testid="md-code-expand"
              onClick={() => setExpanded(true)}
            />
          }
        >
          <ChiefExpand className="size-4" />
        </IconTooltip>
        <CopyIconButton text={text} testId="md-code-copy" />
      </div>
      <div
        ref={codeScrollerRef}
        className={cn(
          'overflow-x-auto overscroll-x-contain rounded-b-(--radius-card)',
          SCROLL_REGION_FOCUS_CLS,
          'scroll-fade-h',
        )}
      >
        <pre
          translate="no"
          className="chat-md-code m-0 px-5 py-3 font-mono text-code whitespace-pre text-(--foreground)"
          data-lang={lang ?? ''}
          data-testid="md-code"
        >
          <CodeLines lines={lines} text={text} />
        </pre>
      </div>
      <DialogShell
        open={expanded}
        onClose={() => setExpanded(false)}
        title={title}
        size="l"
        headerAction={<CopyIconButton text={text} testId="md-code-dialog-copy" />}
      >
        <div className="-mx-6 -mb-6" data-testid="md-code-dialog-body">
          <div
            ref={dialogCodeScrollerRef}
            className={cn(
              'overflow-x-auto overscroll-x-contain',
              SCROLL_REGION_FOCUS_CLS,
              'scroll-fade-h',
            )}
          >
            <pre
              translate="no"
              className="m-0 px-6 pt-2 pb-6 font-mono text-code whitespace-pre text-(--foreground)"
            >
              <CodeLines lines={lines} text={text} />
            </pre>
          </div>
        </div>
      </DialogShell>
    </div>
  );
}

const REPLY_TEXT_CLS = 'w-fit max-w-full text-pretty [overflow-wrap:anywhere]';
const BARE_REPLY_HIGHLIGHT_CLS =
  'rounded-(--radius-tile) data-reply-highlight:bg-(--reply-bubble-highlight) data-reply-highlight:outline-4 data-reply-highlight:outline-solid data-reply-highlight:outline-(--reply-bubble-highlight)';

const isFullWidthBlock = (group: ChatBubbleGroup, inlineHtmlKey: string | null | undefined) =>
  group.blocks.length === 1 &&
  ((group.blocks[0]?.kind === 'code' &&
    (group.blocks[0].lang === 'diff' || group.blocks[0].lang === 'patch')) ||
    group.blocks[0]?.kind === 'image-compare' ||
    (group.blocks[0]?.kind === 'attachment' &&
      inlineHtmlKey != null &&
      group.blocks[0].key === inlineHtmlKey &&
      isHtmlAttachmentKey(group.blocks[0].key, group.blocks[0].name)));

type ReplySurface = (
  children: ReactNode,
  run: BubbleRun | undefined,
  highlighted?: boolean,
) => ReactNode;

function ReplyGroup({
  group,
  highlighted,
  inlineHtmlKey,
  surface,
  run,
  trailing,
}: {
  group: ChatBubbleGroup;
  highlighted: boolean;
  inlineHtmlKey?: string | null | undefined;
  surface: ReplySurface | undefined;
  run: BubbleRun | undefined;
  trailing?: ReactNode;
}) {
  const fullWidth = !group.bubble && isFullWidthBlock(group, inlineHtmlKey);
  if (surface !== undefined && group.bubble) {
    const content = (
      <div className={REPLY_TEXT_CLS} data-slot="reply-bubble" data-testid="chief-reply-bubble">
        <MarkdownBlocks blocks={group.blocks} depth={0} flow="bubble" spaced={group.spaced} />
        {trailing}
      </div>
    );
    return (
      <div
        className="relative w-fit max-w-full"
        data-slot="reply-block"
        data-bubble="true"
        data-full-width={fullWidth ? 'true' : undefined}
      >
        {surface(content, run, highlighted)}
      </div>
    );
  }
  const content = group.bubble ? (
    <div
      className={cn(REPLY_TEXT_CLS, BARE_REPLY_HIGHLIGHT_CLS)}
      data-slot="reply-bubble"
      data-testid="chief-reply-bubble"
      {...(highlighted ? { 'data-reply-highlight': '' } : {})}
    >
      <MarkdownBlocks blocks={group.blocks} depth={0} flow="bubble" spaced={group.spaced} />
      {trailing}
    </div>
  ) : (
    <MarkdownBlocks blocks={group.blocks} depth={0} flow="bubble" spaced={group.spaced} />
  );
  return (
    <div
      className={cn('relative max-w-full', group.bubble ? 'w-fit' : fullWidth ? 'w-full' : 'w-fit')}
      data-slot="reply-block"
      data-bubble={group.bubble ? 'true' : 'false'}
      data-full-width={fullWidth ? 'true' : undefined}
    >
      {content}
    </div>
  );
}

export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  bubbles = false,
  streaming = false,
  inlineOnly = false,
  inlineHtmlKey,
  highlight,
  fileMessageId,
  filePaths,
  surface,
  run,
  trailing,
}: {
  text: string;
  fileMessageId?: string | undefined;
  filePaths?: string[] | undefined;
  bubbles?: boolean;
  streaming?: boolean;
  inlineOnly?: boolean;
  inlineHtmlKey?: string | null | undefined;
  surface?: ReplySurface;
  run?: BubbleRun | undefined;
  highlight?: (group: ChatBubbleGroup) => boolean;
  trailing?: ReactNode;
}) {
  const conversationId = useContext(WorkspaceFileConversationContext);
  const fileSource = useMemo(
    () =>
      fileMessageId === undefined || conversationId === null || filePaths === undefined
        ? null
        : {
            conversationId,
            messageId: fileMessageId,
            mentions: new Set(filePaths),
          },
    [conversationId, fileMessageId, filePaths],
  );
  const groups = useMemo(
    () => (bubbles ? (streaming ? streamingBubbleGroups(text) : chatBubbleGroups(text)) : null),
    [bubbles, streaming, text],
  );
  const blocks = useMemo(() => (bubbles ? null : parseChatMarkdown(text)), [bubbles, text]);
  const painted = useMemo(
    () => (groups === null ? [] : groups.map((group) => surface !== undefined && group.bubble)),
    [groups, surface],
  );
  const lastBubbleIndex = useMemo(() => {
    if (groups === null) return -1;
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      if (groups[i]?.bubble) return i;
    }
    return -1;
  }, [groups]);
  const runOf = (index: number): BubbleRun | undefined => {
    if (!painted[index]) return undefined;
    const joinsAbove =
      (index > 0 && Boolean(painted[index - 1])) ||
      (index === 0 && (run === 'last' || run === 'middle'));
    const joinsBelow =
      (index < painted.length - 1 && Boolean(painted[index + 1])) ||
      (index === painted.length - 1 && (run === 'first' || run === 'middle'));
    if (joinsAbove && joinsBelow) return 'middle';
    if (joinsAbove) return 'last';
    if (joinsBelow) return 'first';
    return undefined;
  };
  const body =
    groups !== null ? (
      <div
        className="flex flex-col items-start gap-3 [&>[data-bubble=true]+[data-bubble=true]]:-mt-2"
        data-slot="reply-blocks"
      >
        {groups.map((group, i) => (
          <ReplyGroup
            key={i}
            group={group}
            highlighted={highlight?.(group) === true}
            inlineHtmlKey={inlineHtmlKey}
            surface={surface}
            run={runOf(i)}
            trailing={i === lastBubbleIndex ? trailing : undefined}
          />
        ))}
        {trailing != null && lastBubbleIndex === -1 && (
          <div className="relative w-fit max-w-full" data-slot="reply-block" data-bubble="true">
            {surface !== undefined ? surface(trailing, undefined) : trailing}
          </div>
        )}
      </div>
    ) : (
      <MarkdownBlocks blocks={blocks ?? []} depth={0} flow="prose" />
    );
  const textRef = useRef(text);
  textRef.current = text;
  const fileSourceRef = useRef(fileSource);
  fileSourceRef.current = fileSource;
  const getMarkdownMedia = useCallback(
    () => extractMarkdownMedia(textRef.current, fileSourceRef.current),
    [],
  );
  return (
    <InlineHtmlKeyContext.Provider value={inlineHtmlKey ?? null}>
      <InlineOnlyContext.Provider value={inlineOnly}>
        <ReplyContext.Provider value={bubbles}>
          <WorkspaceFileSourceContext.Provider value={fileSource}>
            <MediaGalleryScope mode="fallback" getItems={getMarkdownMedia}>
              {body}
            </MediaGalleryScope>
          </WorkspaceFileSourceContext.Provider>
        </ReplyContext.Provider>
      </InlineOnlyContext.Provider>
    </InlineHtmlKeyContext.Provider>
  );
});
