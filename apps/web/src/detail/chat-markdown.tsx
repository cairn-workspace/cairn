import { cn } from 'cn';
import { Check } from 'lucide-react';
import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { DiffFence } from '../components/chat/diff-glance.js';
import type { BubbleRun } from '../components/chat/message-bubble.js';
import { CopyIconButton } from '../components/copy-icon-button.js';
import { useArrivals } from '../components/growth.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { Separator } from '../components/ui/separator.js';
import type { DocSegment } from '../fixtures/records.js';
import { GenuiSurface } from '../genui/surface.js';
import { scrollFadeClassName, useScrollFade } from '../hooks/use-scroll-fade.js';
import { useI18n } from '../i18n/provider.js';
import { ChiefExpand } from '../icons/index.js';
import {
  type ChatBlock,
  type ChatBubbleGroup,
  chatBubbleGroups,
  type ListItem,
  parseChatMarkdown,
  type TableAlign,
  type TaskItem,
  type TaskState,
} from '../lib/markdown.js';
import { ArtifactAttachment, isHtmlAttachmentKey } from './artifact-attachment.js';
import { attachmentIdFromKey, COMPOSER_CHIP_LABEL } from './attachment-chip.js';
import { type CodeToken, useCodeTokens } from './code-highlight.js';
import { MermaidBlock } from './mermaid-block.js';
import { Segments } from './segments.js';
import {
  WorkspaceFileConversationContext,
  WorkspaceFileSourceContext,
} from './workspace-file-link.js';

export { attachmentIdFromKey, COMPOSER_CHIP_LABEL };

const HEAD_SIZE: Record<number, string> = {
  1: 'text-md-h1',
  2: 'text-body',
  3: 'text-body',
};

function HeadingTag({ level, segments }: { level: number; segments: DocSegment[] }) {
  const clamped = Math.min(6, Math.max(1, level));
  const Tag = `h${clamped}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
  return (
    <Tag
      className={`chat-md-head chat-md-head--${clamped} m-0 font-semibold text-(--foreground) ${HEAD_SIZE[clamped] ?? ''}`}
    >
      <Segments segments={segments} codeClassName="chat-code" />
    </Tag>
  );
}

const TASK_ICON_BOX = 'mt-0.5 flex size-4 flex-none items-center justify-center rounded-full';

const TASK_FADE =
  'transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none';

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
      className="flex list-none flex-col gap-2 rounded-2xl border border-(--border) bg-(--card) px-4 py-3.5 font-sans font-normal shadow-sm"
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
                'min-w-0 line-through transition-[color,text-decoration-color] duration-200 ease-out motion-reduce:transition-none',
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

const TABLE_CELL_INNER_CLS = 'max-w-64 whitespace-normal wrap-break-word';

function MarkdownTable({ block }: { block: Extract<ChatBlock, { kind: 'table' }> }) {
  const { t } = useI18n();
  const scrollLabel = t('可横向滚动的表格');
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  useScrollFade(scrollerRef, { orientation: 'horizontal' });

  useEffect(() => {
    const scroller = scrollerRef.current;
    const table = tableRef.current;
    if (scroller === null || table === null) return;
    const syncFocusable = () => {
      if (scroller.scrollWidth > scroller.clientWidth) {
        scroller.setAttribute('tabindex', '0');
        scroller.setAttribute('role', 'region');
        scroller.setAttribute('aria-label', scrollLabel);
      } else {
        scroller.removeAttribute('tabindex');
        scroller.removeAttribute('role');
        scroller.removeAttribute('aria-label');
      }
    };
    syncFocusable();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncFocusable);
    observer.observe(scroller);
    observer.observe(table);
    return () => observer.disconnect();
  }, [block, scrollLabel]);

  return (
    <div
      ref={scrollerRef}
      className={cn(
        'w-fit max-w-full overflow-x-auto overscroll-x-contain rounded-(--radius-control) border border-border bg-card dark:bg-background focus-visible:outline-2 focus-visible:outline-(--focus-ring) focus-visible:outline-offset-0',
        scrollFadeClassName('horizontal'),
      )}
      data-testid="md-table"
    >
      <table ref={tableRef} className="w-max border-collapse text-ui text-(--foreground)">
        <thead className="bg-secondary">
          <tr className="border-b border-border">
            {block.header.map((cell, ci) => (
              <th
                key={ci}
                className={cn(
                  'px-3 py-1.5 align-top font-semibold',
                  cellAlignClass(block.align[ci]),
                )}
              >
                <div className={TABLE_CELL_INNER_CLS}>
                  <Segments segments={cell} codeClassName="chat-code" breakSlash />
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, ri) => (
            <tr key={ri} className="border-b border-border last:border-b-0">
              {row.map((cell, ci) => (
                <td
                  key={ci}
                  className={cn('px-3 py-1.5 align-top', cellAlignClass(block.align[ci]))}
                >
                  <div className={TABLE_CELL_INNER_CLS}>
                    <Segments segments={cell} codeClassName="chat-code" />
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
const GenuiMessageIdContext = createContext<string | undefined>(undefined);

function MarkdownBlock({ block, depth }: { block: ChatBlock; depth: number }) {
  const reply = useContext(ReplyContext);
  const messageId = useContext(GenuiMessageIdContext);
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
      if (block.lang === 'genui') {
        const surfaceId = messageId !== undefined ? `${messageId}:${block.offset ?? 0}` : undefined;
        return (
          <GenuiSurface
            code={block.text}
            {...(surfaceId !== undefined ? { surfaceId } : {})}
            {...(block.incomplete ? { streaming: true } : {})}
            fallback={code}
          />
        );
      }
      return block.lang === 'mermaid' ? <MermaidBlock text={block.text} source={code} /> : code;
    }
    case 'attachment':
      return <AttachmentBlock name={block.name} attachmentKey={block.key} />;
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
}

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
  return blocks.map((block, i) => (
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

function CodeBlock({ lang, name, text }: { lang?: string; name?: string; text: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const codeScrollerRef = useRef<HTMLDivElement>(null);
  const dialogCodeScrollerRef = useRef<HTMLDivElement>(null);
  useScrollFade(codeScrollerRef, { orientation: 'horizontal' });
  useScrollFade(dialogCodeScrollerRef, { orientation: 'horizontal', enabled: expanded });
  const lines = useCodeTokens(text, lang);
  const label = name ?? lang ?? t('代码');
  const title =
    name ?? (lang === undefined ? t('代码') : t('{lang} 代码', { lang: capitalize(lang) }));
  return (
    <div
      className="w-fit min-w-48 max-w-full rounded-(--radius-code) border border-border bg-card dark:bg-background"
      data-testid="md-code-block"
    >
      <div className="flex h-10 items-center gap-0 border-b border-border pr-1.5 pl-5">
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
        className={cn('overflow-x-auto overscroll-x-contain', scrollFadeClassName('horizontal'))}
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
        width="min(100% - 2rem, var(--dialog-w-xl))"
        footer={
          <Button
            variant="secondary"
            className={DIALOG_BUTTON}
            data-testid="md-code-done"
            onClick={() => setExpanded(false)}
          >
            {t('完成')}
          </Button>
        }
      >
        <div
          className="relative rounded-(--cds-radius-xl) border border-border bg-secondary"
          data-testid="md-code-dialog-body"
        >
          <CopyIconButton
            text={text}
            testId="md-code-dialog-copy"
            className="absolute top-2 right-2 z-10"
          />
          <div
            ref={dialogCodeScrollerRef}
            className={cn(
              'overflow-x-auto overscroll-x-contain',
              scrollFadeClassName('horizontal'),
            )}
          >
            <pre
              translate="no"
              className="m-0 px-5 py-3 font-mono text-code whitespace-pre text-(--foreground)"
            >
              <CodeLines lines={lines} text={text} />
            </pre>
          </div>
        </div>
      </DialogShell>
    </div>
  );
}

const REPLY_TEXT_CLS =
  'w-fit max-w-full rounded-sm text-pretty [overflow-wrap:anywhere] data-reply-highlight:bg-(--reply-bubble-highlight) data-reply-highlight:outline-4 data-reply-highlight:outline-solid data-reply-highlight:outline-(--reply-bubble-highlight)';

const isFullWidthBlock = (group: ChatBubbleGroup) =>
  group.blocks.length === 1 &&
  ((group.blocks[0]?.kind === 'code' &&
    (group.blocks[0].lang === 'diff' ||
      group.blocks[0].lang === 'patch' ||
      group.blocks[0].lang === 'genui')) ||
    (group.blocks[0]?.kind === 'attachment' &&
      isHtmlAttachmentKey(group.blocks[0].key, group.blocks[0].name)));

type ReplySurface = (children: ReactNode, run: BubbleRun | undefined) => ReactNode;

function ReplyGroup({
  group,
  highlighted,
  footer,
  surface,
  run,
}: {
  group: ChatBubbleGroup;
  highlighted: boolean;
  footer: ReactNode;
  surface: ReplySurface | undefined;
  run: BubbleRun | undefined;
}) {
  const content = group.bubble ? (
    <div
      className={REPLY_TEXT_CLS}
      data-slot="reply-bubble"
      data-testid="chief-reply-bubble"
      {...(highlighted ? { 'data-reply-highlight': '' } : {})}
    >
      <MarkdownBlocks blocks={group.blocks} depth={0} flow="bubble" spaced={group.spaced} />
      {footer}
    </div>
  ) : (
    <>
      <MarkdownBlocks blocks={group.blocks} depth={0} flow="bubble" spaced={group.spaced} />
      {footer}
    </>
  );
  const fullWidth = !group.bubble && isFullWidthBlock(group);
  if (surface !== undefined && group.bubble)
    return (
      <div
        className={cn(
          'relative max-w-full',
          group.bubble ? 'w-fit' : fullWidth ? 'w-full' : 'w-fit',
        )}
        data-slot="reply-block"
        data-bubble={group.bubble ? 'true' : 'false'}
        data-full-width={fullWidth ? 'true' : undefined}
      >
        {surface(content, run)}
      </div>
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

export function ChatMarkdown({
  text,
  bubbles = false,
  bubbleFooter,
  highlight,
  fileMessageId,
  filePaths,
  surface,
  run,
}: {
  text: string;
  fileMessageId?: string | undefined;
  filePaths?: string[] | undefined;
  bubbles?: boolean;
  surface?: ReplySurface;
  run?: BubbleRun | undefined;
  bubbleFooter?: ReactNode;
  highlight?: (group: ChatBubbleGroup) => boolean;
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
  const groups = useMemo(() => (bubbles ? chatBubbleGroups(text) : null), [bubbles, text]);
  const blocks = useMemo(() => (bubbles ? null : parseChatMarkdown(text)), [bubbles, text]);
  const painted = useMemo(
    () => (groups === null ? [] : groups.map((group) => surface !== undefined && group.bubble)),
    [groups, surface],
  );
  const runOf = (index: number): BubbleRun | undefined => {
    if (!painted[index]) return undefined;
    const joinsAbove = index === 0 && (run === 'last' || run === 'middle');
    const joinsBelow = index === painted.length - 1 && (run === 'first' || run === 'middle');
    if (joinsAbove && joinsBelow) return 'middle';
    if (joinsAbove) return 'last';
    if (joinsBelow) return 'first';
    return undefined;
  };
  const body =
    groups !== null ? (
      <div className="flex flex-col items-start gap-3" data-slot="reply-blocks">
        {groups.map((group, i) => (
          <ReplyGroup
            key={i}
            group={group}
            highlighted={highlight?.(group) === true}
            footer={i === groups.length - 1 ? bubbleFooter : null}
            surface={surface}
            run={runOf(i)}
          />
        ))}
      </div>
    ) : (
      <MarkdownBlocks blocks={blocks ?? []} depth={0} flow="prose" />
    );
  return (
    <ReplyContext.Provider value={bubbles}>
      <GenuiMessageIdContext.Provider value={fileMessageId}>
        <WorkspaceFileSourceContext.Provider value={fileSource}>
          {body}
        </WorkspaceFileSourceContext.Provider>
      </GenuiMessageIdContext.Provider>
    </ReplyContext.Provider>
  );
}
