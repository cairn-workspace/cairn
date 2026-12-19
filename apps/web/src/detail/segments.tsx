import type { TodoExecution, TodoWaitingOn } from '@cairn/shared';
import { workspaceFileReferences } from '@cairn/shared';
import { cn } from 'cn';
import { createContext, Fragment, type ReactNode, useContext } from 'react';
import { Link } from 'react-router';
import { useModelCatalog } from '../api/conversation-model.js';
import { OpenFileContext } from '../board/file-pane.js';
import { useOpenTaskClick } from '../board/open-task-context.js';
import { STATUS_WORDS } from '../board/status-words.js';
import { useThreadHref } from '../board/thread-link.js';
import { CODE_PILL_CLS } from '../components/code-pill.js';
import { MachineName } from '../components/machine-label.js';
import { TaskGlyph, TaskGlyphSlot } from '../components/task-glyph.js';
import { taskExecutionDisplay } from '../coordinator/task-execution-display.js';
import { hoverTaskRef, leaveTaskRef, useTaskRefSignal } from '../coordinator/task-ref-signal.js';
import { useI18n } from '../i18n/provider.js';
import { citationLabel } from '../lib/truncate-middle.js';
import { mentionChipClass } from '../overlay/mention-chip.js';
import { taskStatus } from '../phase.js';
import type { DocSegment, Phase } from '../types/records.js';
import { AttachmentChip } from './attachment-chip.js';
import { TaskHoverCard } from './task-hover-card.js';
import {
  WorkspaceFileImage,
  WorkspaceFileLink,
  WorkspaceFileSourceContext,
} from './workspace-file-link.js';

const CODE_SKIN: Record<string, string> = {
  'chat-code': CODE_PILL_CLS,
  'doc-code': `mx-0.5 ${CODE_PILL_CLS}`,
};
const ANCHOR_SKIN =
  'text-inherit underline decoration-current/40 underline-offset-3 hover:decoration-current';
const CHAT_ANCHOR_SKIN =
  'text-(--chat-link) underline decoration-(--chat-link)/40 underline-offset-3 hover:decoration-(--chat-link)';
const CODE_LINK_SKIN = 'bg-secondary text-content-secondary';

interface SegmentsProps {
  segments: DocSegment[];
  codeClassName: string;
  /** A table cell's text breaks after each `/`, and a token of `LONG_TOKEN` or more characters breaks anywhere. */
  breakTokens?: boolean;
}

function mentionHref(seg: DocSegment, threadHref: (id: string) => string): string | null {
  if (seg.mentionId == null) return null;
  if (seg.mentionKind === 'todo') return threadHref(seg.mentionId);
  return null;
}

const GITHUB_PR_PATH_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/.*)?$/;

function parseGitHubPrLink(
  href: string | undefined,
  text: string,
): { owner: string; repo: string; number: string } | null {
  if (href === undefined || !URL.canParse(href)) return null;
  const url = new URL(href);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.hostname.toLowerCase() !== 'github.com') return null;
  const match = GITHUB_PR_PATH_RE.exec(url.pathname);
  if (match === null) return null;
  const [, owner, repo, number] = match;
  if (owner === undefined || repo === undefined || number === undefined) return null;
  const trimmed = text.trim();
  const label = citationLabel(href);
  const matchesText =
    trimmed === href ||
    trimmed === label ||
    trimmed === `#${number}` ||
    trimmed === `PR #${number}` ||
    trimmed === `${repo}#${number}` ||
    trimmed === `${owner}/${repo}#${number}`;
  return matchesText ? { owner, repo, number } : null;
}

export interface TodoGlance {
  phase: Phase;
  phaseAt?: number;
  seq?: number;
  title?: string;
  internal?: boolean;
  blockedBy?: readonly string[];
  report?: boolean;
  buildId?: string;
  projectId?: string;
  execution?: TodoExecution;
  failureCause?: string;
  waitingOn?: TodoWaitingOn;
  merge?: { state: 'merging' } | { state: 'queued'; ahead: number };
}

export const TodoGlanceContext = createContext<ReadonlyMap<string, TodoGlance> | null>(null);
const TodoGlancesLoadingContext = createContext(false);

export function TodoGlancesProvider({
  glances,
  loading,
  children,
}: {
  glances: ReadonlyMap<string, TodoGlance>;
  loading: boolean;
  children: ReactNode;
}) {
  return (
    <TodoGlanceContext.Provider value={glances}>
      <TodoGlancesLoadingContext.Provider value={loading}>
        {children}
      </TodoGlancesLoadingContext.Provider>
    </TodoGlanceContext.Provider>
  );
}
export const ThreadUnreadContext = createContext<ReadonlySet<string> | null>(null);

const TASK_NUMBER_LABEL = /^#\d+$/;
const TASK_NUMBER = /((?:任务|\btask)\s*)?#(\d+)/gi;
const NOT_A_TASK_NUMBER = /(?:[\w/]|\b(?:PR|issue|pull)\s*)$/i;
const BARE_TODO_TOKEN = /todo:([A-Za-z0-9_-]+)/g;
const BARE_TODO_BEFORE_BLOCKER = /[A-Za-z0-9_/:.-]/;
const OPAQUE_TODO_ID =
  /^(?:(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9][A-Za-z0-9_-]{20}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const TITLE_QUOTES: Record<string, string> = { '「': '」', '“': '”', '"': '"', '《': '》' };
const PAREN_CLOSE: Record<string, string> = { '（': '）', '(': ')' };
const QUOTED_TITLE =
  /「([^「」\n]{2,120})」|“([^“”\n]{2,120})”|"([^"\n]{2,120})"|《([^《》\n]{2,120})》/g;
const HAS_TITLE_QUOTE = /[「“"《]/;
const HAS_CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
const TASK_ID_RE = /^[A-Za-z0-9_-]+$/;
const NON_TASK_HREF_PARAMS = ['artifact', 'view', 'trace', 'run', 'step', 'jump', 'message'];
const ACTIVE_PHASES: ReadonlySet<Phase> = new Set([
  'todo',
  'queued',
  'planning',
  'building',
  'confirm',
  'needs_input',
]);
const titleIndexCache = new WeakMap<
  ReadonlyMap<string, TodoGlance>,
  Map<string, [string, TodoGlance]>
>();

function normalizeTaskTitle(title: string): string {
  return title.trim().toLowerCase();
}

function isAutoLinkableTitle(key: string): boolean {
  return HAS_CJK.test(key) ? [...key].length >= 3 : key.length >= 4;
}

function isPreferredGlance(candidate: TodoGlance, existing: TodoGlance): boolean {
  const candidateAt = candidate.phaseAt ?? 0;
  const existingAt = existing.phaseAt ?? 0;
  if (candidateAt !== existingAt) return candidateAt > existingAt;
  return ACTIVE_PHASES.has(candidate.phase) && !ACTIVE_PHASES.has(existing.phase);
}

function taskTitleIndex(
  glances: ReadonlyMap<string, TodoGlance>,
): Map<string, [string, TodoGlance]> {
  const cached = titleIndexCache.get(glances);
  if (cached !== undefined) return cached;
  const byTitle = new Map<string, [string, TodoGlance]>();
  for (const entry of glances) {
    const [, glance] = entry;
    if (glance.internal === true || glance.title === undefined) continue;
    const key = normalizeTaskTitle(glance.title);
    if (!isAutoLinkableTitle(key)) continue;
    const existing = byTitle.get(key);
    if (existing === undefined || isPreferredGlance(glance, existing[1])) {
      byTitle.set(key, entry);
    }
  }
  titleIndexCache.set(glances, byTitle);
  return byTitle;
}

function linkQuotedTitlesInText(
  text: string,
  byTitle: ReadonlyMap<string, [string, TodoGlance]>,
): DocSegment[] | null {
  if (byTitle.size === 0) return null;
  const out: DocSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(QUOTED_TITLE)) {
    const inner = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? '').trim();
    const known = byTitle.get(inner.toLowerCase());
    if (known === undefined || match.index < cursor) continue;
    const [todoId, glance] = known;
    if (match.index > cursor) out.push({ text: text.slice(cursor, match.index) });
    out.push({
      text: glance.title ?? inner,
      style: 'mention',
      mentionKind: 'todo',
      mentionId: todoId,
    });
    cursor = match.index + match[0].length;
  }
  if (out.length === 0) return null;
  if (cursor < text.length) out.push({ text: text.slice(cursor) });
  return out;
}

function todoIdFromInternalHref(href: string | undefined): string | null {
  if (href === undefined || !href.startsWith('/app')) return null;
  try {
    const parsed = new URL(href, 'http://cairn.local');
    if (parsed.pathname !== '/app') return null;
    for (const param of NON_TASK_HREF_PARAMS) {
      if (parsed.searchParams.has(param)) return null;
    }
    const pane = parsed.searchParams.get('pane');
    if (pane !== null && pane !== 'tasks') return null;
    const thread = parsed.searchParams.get('thread');
    const task = pane === 'tasks' ? parsed.searchParams.get('task') : null;
    const candidate = thread ?? task;
    return candidate !== null && TASK_ID_RE.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function titleAfter(text: string, title: string): number | null {
  const lead = /^\s*/.exec(text)?.[0].length ?? 0;
  const open = text[lead] ?? '';
  const close = TITLE_QUOTES[open];
  const start = close === undefined ? lead : lead + 1;
  if (!text.startsWith(title, start)) return null;
  const end = start + title.length;
  if (close === undefined) return end;
  return text[end] === close ? end + 1 : null;
}

export function linkTaskNumbers(
  text: string,
  glances: ReadonlyMap<string, TodoGlance>,
): DocSegment[] | null {
  const bySeq = new Map<number, [string, TodoGlance]>();
  for (const entry of glances) if (entry[1].seq !== undefined) bySeq.set(entry[1].seq, entry);
  if (bySeq.size === 0) return null;
  const out: DocSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(TASK_NUMBER)) {
    const known = bySeq.get(Number(match[2]));
    const prefix = match[1] ?? '';
    const at = match.index + prefix.length;
    if (
      known === undefined ||
      at < cursor ||
      NOT_A_TASK_NUMBER.test(text.slice(cursor, prefix === '' ? at : match.index))
    )
      continue;
    const [todoId, glance] = known;
    const end = at + 1 + (match[2] ?? '').length;
    const titled = glance.title === undefined ? null : titleAfter(text.slice(end), glance.title);
    if (titled === null && prefix === '') continue;
    const after = end + (titled ?? 0);
    const wrapped = PAREN_CLOSE[text[at - 1] ?? ''] === text[after] && prefix === '';
    out.push({ text: text.slice(cursor, wrapped ? at - 1 : at) });
    out.push({ text: `#${glance.seq}`, style: 'mention', mentionKind: 'todo', mentionId: todoId });
    cursor = wrapped ? after + 1 : after;
  }
  if (out.length === 0) return null;
  out.push({ text: text.slice(cursor) });
  return out.filter((seg) => seg.text !== '');
}

export function taskStatusInk(phase: Phase): string {
  return taskStatus(phase).ink;
}

export { TaskGlyph };

export function useStartsAfter(todoId: string, phase: Phase | undefined): string | undefined {
  const { t } = useI18n();
  const glances = useContext(TodoGlanceContext);
  if (phase === undefined || phase === 'done' || phase === 'failed') return undefined;
  const waitingFor = (glances?.get(todoId)?.blockedBy ?? []).filter(
    (id) => glances?.get(id)?.phase !== 'done',
  );
  if (waitingFor.length === 0) return undefined;
  return waitingFor.length === 1
    ? t('等「{title}」', { title: glances?.get(waitingFor[0] ?? '')?.title ?? t('任务') })
    : t('等 {n} 个任务', { n: waitingFor.length });
}

const TASK_WORD_BASE_CLS =
  'inline-flex cursor-pointer items-center gap-1 rounded-(--radius-tile) bg-group px-1.5 py-px align-baseline font-sans text-ui font-medium text-foreground no-underline transition-colors duration-(--dur-fast) hover:bg-(--menu-hover) focus-visible:bg-(--menu-hover)';
const TASK_WORD_CLS = `mx-0.5 max-w-[min(24em,calc(100%-8px))] ${TASK_WORD_BASE_CLS}`;
const TASK_WORD_GLUED_CLS = `min-w-0 max-w-[24em] ${TASK_WORD_BASE_CLS}`;
const TRAILING_PUNCT_RE = /^([，。、；：？！,.;:?!）)\]}》」』】]+)/;

function wrapTodoWithPunct(node: ReactNode, punct: string, key: number | string): ReactNode {
  return (
    <span
      key={key}
      data-slot="task-mention-cluster"
      className="ml-0.5 inline-flex max-w-full items-baseline align-baseline whitespace-nowrap"
    >
      {node}
      <span className="shrink-0">{punct}</span>
    </span>
  );
}

const INLINE_STATUS_PHASES: ReadonlySet<Phase> = new Set([
  'planning',
  'building',
  'confirm',
  'needs_input',
  'waiting_merge',
  'failed',
]);

export function TaskWord({
  todoId,
  label,
  href,
  live = false,
  gluedAfter = false,
}: {
  todoId: string;
  label: string;
  href: string;
  live?: boolean;
  gluedAfter?: boolean;
}) {
  const { t } = useI18n();
  const glance = useContext(TodoGlanceContext)?.get(todoId);
  const glancesLoading = useContext(TodoGlancesLoadingContext);
  const rawPhase = glance?.phase;
  const displayPhase = live && rawPhase === 'done' ? 'building' : rawPhase;
  const startsAfter = useStartsAfter(todoId, displayPhase);
  const { options: catalog } = useModelCatalog(false);
  const exec = taskExecutionDisplay(glance?.execution, catalog);
  const execSummary = exec?.summary ?? null;
  const unread = useContext(ThreadUnreadContext)?.has(todoId) === true;
  const signal = useTaskRefSignal(todoId);
  const openTaskClick = useOpenTaskClick(todoId);
  const merge = glance?.merge;
  const chipPhase: Phase | undefined =
    merge === undefined ? displayPhase : merge.state === 'merging' ? 'building' : 'queued';
  const chipWord =
    chipPhase === undefined
      ? null
      : t(
          merge === undefined
            ? taskStatus(chipPhase).word
            : merge.state === 'merging'
              ? STATUS_WORDS.merging
              : STATUS_WORDS.mergeQueued,
        );
  const waitNotice =
    startsAfter ??
    (glance?.waitingOn?.on === 'machine'
      ? t('等待执行机上线')
      : glance?.waitingOn?.on === 'quota'
        ? t('等待额度恢复')
        : merge?.state === 'queued' && merge.ahead > 0
          ? t('排队合并，前面还有 {count} 个', { count: merge.ahead })
          : null);
  const lines = [
    label,
    chipWord,
    execSummary,
    displayPhase === 'failed' && glance?.failureCause !== undefined
      ? t(glance.failureCause)
      : waitNotice,
  ].filter((line): line is string => line !== null);
  const showInlineStatus =
    chipPhase !== undefined && (merge !== undefined || INLINE_STATUS_PHASES.has(chipPhase));
  return (
    <TaskHoverCard
      side="top"
      align="start"
      nativeButton={false}
      role="link"
      testId="task-mention-tip"
      card={{
        label,
        phase: displayPhase,
        phaseAt: glance?.phaseAt,
        projectId: glance?.projectId,
        execution: glance?.execution,
        failureCause: glance?.failureCause,
        waitingOn: glance?.waitingOn,
        waitNotice,
      }}
      trigger={
        <Link
          to={href}
          data-phase={displayPhase}
          data-slot="task-mention"
          data-testid="task-mention"
          data-hl={signal.hovered ? '' : undefined}
          aria-label={lines.join(t('，'))}
          className={gluedAfter ? TASK_WORD_GLUED_CLS : TASK_WORD_CLS}
          onClick={openTaskClick}
          onPointerEnter={() => hoverTaskRef(todoId)}
          onPointerLeave={() => leaveTaskRef(todoId)}
          onFocus={() => hoverTaskRef(todoId)}
          onBlur={() => leaveTaskRef(todoId)}
        />
      }
    >
      {chipPhase !== undefined && chipWord !== null ? (
        <TaskGlyph phase={chipPhase} label={chipWord} className="shrink-0" />
      ) : (
        glancesLoading && <TaskGlyphSlot className="shrink-0" />
      )}
      <span className="min-w-0 truncate">{label}</span>
      {showInlineStatus && (
        <span
          data-slot="task-mention-status"
          className={cn('shrink-0 text-caption font-normal select-none', taskStatusInk(chipPhase))}
        >
          {chipWord}
        </span>
      )}
      {unread && (
        <span
          role="img"
          aria-label={t('有新动态')}
          data-slot="task-mention-unread"
          className="size-1.5 flex-none rounded-full bg-(--card-button) select-none"
        />
      )}
    </TaskHoverCard>
  );
}

function MentionChip({ seg, gluedAfter = false }: { seg: DocSegment; gluedAfter?: boolean }) {
  const { t } = useI18n();
  const glances = useContext(TodoGlanceContext);
  const href = mentionHref(seg, useThreadHref());
  const todoId = seg.mentionKind === 'todo' ? seg.mentionId : undefined;
  const label =
    todoId != null && (seg.text === '' || TASK_NUMBER_LABEL.test(seg.text))
      ? (glances?.get(todoId)?.title ?? t('任务'))
      : seg.text;
  if (seg.mentionKind === 'agent') return <span data-slot="agent-mention">{label}</span>;
  if (todoId != null && href != null)
    return <TaskWord todoId={todoId} label={label} href={href} gluedAfter={gluedAfter} />;
  return (
    <span className={mentionChipClass(seg.mentionKind)}>
      {seg.mentionKind === 'machine' ? (
        <MachineName machine={{ id: seg.mentionId, displayName: label }} compact />
      ) : (
        label
      )}
    </span>
  );
}

export function wholeFileReference(text: string, enabled: boolean): boolean {
  if (!enabled) return false;
  const [only, ...rest] = workspaceFileReferences(text);
  return only !== undefined && rest.length === 0 && only.start === 0 && only.end === text.length;
}

export function fileReferenceParts(text: string): { text: string; path?: string }[] {
  const parts: { text: string; path?: string }[] = [];
  let cursor = 0;
  for (const { path, start, end } of workspaceFileReferences(text)) {
    if (start > cursor) parts.push({ text: text.slice(cursor, start) });
    parts.push({ text: text.slice(start, end), path });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) });
  return parts;
}

/** A Markdown image's own words, else its file name. */
function imageAlt({ path, label }: { path: string; label: string }): string {
  return label === path ? path.slice(path.lastIndexOf('/') + 1) : label;
}

function decorate(seg: DocSegment, key: number, node: ReactNode): ReactNode {
  if (seg.em !== true && seg.del !== true) return node;
  const struck = seg.del === true ? <del className="text-(--text-secondary)">{node}</del> : node;
  return seg.em === true ? <em key={key}>{struck}</em> : <Fragment key={key}>{struck}</Fragment>;
}

function splitSlashWbr(text: string): ReactNode {
  if (!text.includes('/')) return text;
  const parts = text.split('/');
  return parts.map((part, i) => (
    <Fragment key={i}>
      {part}
      {i < parts.length - 1 &&
        (part === '' ? (
          '/'
        ) : (
          <>
            /<wbr />
          </>
        ))}
    </Fragment>
  ));
}

const LONG_TOKEN = 20;
const SPACE_RUN = /(\s+)/;

function breakTokens(text: string): ReactNode {
  return text.split(SPACE_RUN).map((token, i) =>
    token.length >= LONG_TOKEN && !SPACE_RUN.test(token) ? (
      <span key={i} className="[overflow-wrap:anywhere]">
        {splitSlashWbr(token)}
      </span>
    ) : (
      <Fragment key={i}>{splitSlashWbr(token)}</Fragment>
    ),
  );
}

function linkBareTodoIds(
  text: string,
  glances: ReadonlyMap<string, TodoGlance> | null,
): DocSegment[] | null {
  if (!text.includes('todo:')) return null;
  const out: DocSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(BARE_TODO_TOKEN)) {
    const id = match[1];
    if (id === undefined || match.index < cursor) continue;
    const before = match.index > 0 ? (text[match.index - 1] ?? '') : '';
    if (before !== '' && BARE_TODO_BEFORE_BLOCKER.test(before)) continue;
    const known = glances?.get(id);
    if (known !== undefined) {
      if (known.internal === true) continue;
    } else if (!OPAQUE_TODO_ID.test(id)) {
      continue;
    }
    if (match.index > cursor) out.push({ text: text.slice(cursor, match.index) });
    out.push({
      text: known?.title ?? '',
      style: 'mention',
      mentionKind: 'todo',
      mentionId: id,
    });
    cursor = match.index + match[0].length;
  }
  if (out.length === 0) return null;
  if (cursor < text.length) out.push({ text: text.slice(cursor) });
  return out;
}

function linkTaskReferences(
  text: string,
  glances: ReadonlyMap<string, TodoGlance> | null,
  matchBareTitle: boolean,
): DocSegment[] | null {
  if (matchBareTitle && glances !== null) {
    const trimmed = text.trim();
    const exact = taskTitleIndex(glances).get(trimmed.toLowerCase());
    if (exact !== undefined) {
      const lead = text.indexOf(trimmed);
      const trail = lead + trimmed.length;
      const out: DocSegment[] = [];
      if (lead > 0) out.push({ text: text.slice(0, lead) });
      out.push({
        text: exact[1].title ?? trimmed,
        style: 'mention',
        mentionKind: 'todo',
        mentionId: exact[0],
      });
      if (trail < text.length) out.push({ text: text.slice(trail) });
      return out;
    }
  }
  const byTodoId = linkBareTodoIds(text, glances);
  if (glances === null) return byTodoId;
  const byTitle = HAS_TITLE_QUOTE.test(text) ? taskTitleIndex(glances) : null;
  const base: DocSegment[] = byTodoId ?? [{ text }];
  let changed = byTodoId !== null;
  const withNumbers: DocSegment[] = [];
  for (const part of base) {
    if (part.style === 'mention') {
      withNumbers.push(part);
      continue;
    }
    const numbered = linkTaskNumbers(part.text, glances);
    if (numbered !== null) {
      changed = true;
      withNumbers.push(...numbered);
    } else {
      withNumbers.push(part);
    }
  }
  if (byTitle === null) return changed ? withNumbers : null;
  const out: DocSegment[] = [];
  for (const part of withNumbers) {
    if (part.style === 'mention') {
      out.push(part);
      continue;
    }
    const quoted = linkQuotedTitlesInText(part.text, byTitle);
    if (quoted !== null) {
      changed = true;
      out.push(...quoted);
    } else {
      out.push(part);
    }
  }
  return changed ? out : null;
}

function todoSegmentOf(seg: DocSegment): DocSegment | null {
  if (seg.em === true || seg.del === true) return null;
  if (seg.style === 'mention' && seg.mentionKind === 'todo' && seg.mentionId != null) {
    return seg;
  }
  if (seg.style === 'anchor' && seg.internal === true) {
    const linkedTodoId = todoIdFromInternalHref(seg.href);
    if (linkedTodoId !== null) {
      return {
        text: seg.text,
        style: 'mention',
        mentionKind: 'todo',
        mentionId: linkedTodoId,
      };
    }
  }
  return null;
}

function withTaskLinks(
  text: string,
  glances: ReadonlyMap<string, TodoGlance> | null,
  breakable: boolean,
  matchBareTitle = false,
): ReactNode {
  const leaf = (piece: string) => (breakable ? breakTokens(piece) : piece);
  const parts = linkTaskReferences(text, glances, matchBareTitle);
  if (parts === null) return leaf(text);
  const nodes: ReactNode[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined) continue;
    if (part.style === 'mention' && part.mentionKind === 'todo') {
      const next = parts[i + 1];
      const punctMatch =
        next !== undefined && next.style === undefined ? TRAILING_PUNCT_RE.exec(next.text) : null;
      if (punctMatch !== null && punctMatch[1] !== undefined && next !== undefined) {
        nodes.push(wrapTodoWithPunct(<MentionChip seg={part} gluedAfter />, punctMatch[1], i));
        const rest = next.text.slice(punctMatch[1].length);
        if (rest !== '') nodes.push(<Fragment key={`${i}-rest`}>{leaf(rest)}</Fragment>);
        i += 1;
        continue;
      }
    }
    nodes.push(
      part.style === 'mention' ? (
        <MentionChip key={i} seg={part} />
      ) : (
        <Fragment key={i}>{leaf(part.text)}</Fragment>
      ),
    );
  }
  return nodes;
}

export function Segments({
  segments,
  codeClassName,
  breakTokens: breakable = false,
}: SegmentsProps) {
  const openFile = useContext(OpenFileContext);
  const glances = useContext(TodoGlanceContext);
  const fileSource = useContext(WorkspaceFileSourceContext);
  const fileSkin = codeClassName === 'chat-code' ? CHAT_ANCHOR_SKIN : ANCHOR_SKIN;
  const leafText = (text: string): ReactNode => (breakable ? breakTokens(text) : text);
  const codeText = (text: string): ReactNode => (breakable ? splitSlashWbr(text) : text);
  const fileLink = (path: string, key: number | string, body: ReactNode) =>
    fileSource === null || !fileSource.mentions.has(path) ? (
      body
    ) : (
      <WorkspaceFileLink key={key} source={fileSource} path={path} skin={fileSkin}>
        {body}
      </WorkspaceFileLink>
    );
  const textWithFiles = (text: string, plain: (piece: string) => ReactNode) =>
    fileSource === null
      ? plain(text)
      : fileReferenceParts(text).map((part, n) =>
          part.path === undefined ? (
            <Fragment key={n}>{plain(part.text)}</Fragment>
          ) : (
            fileLink(part.path, n, part.text)
          ),
        );
  const nodes: ReactNode[] = [];
  let pendingTextTrim = 0;
  for (let j = 0; j < segments.length; j += 1) {
    const rawSeg = segments[j];
    if (rawSeg === undefined) continue;
    let seg = rawSeg;
    if (pendingTextTrim > 0) {
      const rest = seg.text.slice(pendingTextTrim);
      pendingTextTrim = 0;
      if (rest === '') continue;
      seg = { ...seg, text: rest };
    }
    const todoSeg = todoSegmentOf(seg);
    if (todoSeg !== null) {
      const next = segments[j + 1];
      const punctMatch =
        next !== undefined &&
        next.style == null &&
        next.workspaceFile == null &&
        next.em !== true &&
        next.del !== true
          ? TRAILING_PUNCT_RE.exec(next.text)
          : null;
      if (punctMatch !== null && punctMatch[1] !== undefined) {
        nodes.push(wrapTodoWithPunct(<MentionChip seg={todoSeg} gluedAfter />, punctMatch[1], j));
        pendingTextTrim = punctMatch[1].length;
        continue;
      }
    }
    nodes.push(
      decorate(
        seg,
        j,
        seg.workspaceFile && fileSource?.mentions.has(seg.workspaceFile.path) ? (
          seg.workspaceFile.image === true ? (
            <WorkspaceFileImage
              key={j}
              source={fileSource}
              path={seg.workspaceFile.path}
              alt={imageAlt(seg.workspaceFile)}
            />
          ) : (
            fileLink(seg.workspaceFile.path, j, leafText(seg.workspaceFile.label))
          )
        ) : seg.style === 'code' && wholeFileReference(seg.text, fileSource !== null) ? (
          fileLink(
            seg.text,
            j,
            <code translate="no" className={cn(codeClassName, CODE_SKIN[codeClassName])}>
              {codeText(seg.text)}
            </code>,
          )
        ) : seg.style === 'break' ? (
          <br key={j} />
        ) : seg.style === 'mention' ? (
          <MentionChip key={j} seg={seg} />
        ) : seg.style === 'attachment' && seg.attachmentKey != null ? (
          <AttachmentChip
            key={j}
            name={seg.text}
            attachmentKey={seg.attachmentKey}
            onOpen={
              openFile === undefined
                ? undefined
                : () => openFile({ name: seg.text, key: seg.attachmentKey ?? '' })
            }
          />
        ) : seg.style === 'anchor' ? (
          seg.internal === true ? (
            (() => {
              const linkedTodoId = todoIdFromInternalHref(seg.href);
              if (linkedTodoId !== null) {
                return (
                  <MentionChip
                    key={j}
                    seg={{
                      text: seg.text,
                      style: 'mention',
                      mentionKind: 'todo',
                      mentionId: linkedTodoId,
                    }}
                  />
                );
              }
              return (
                <Link
                  key={j}
                  to={seg.href ?? ''}
                  className={cn(
                    codeClassName === 'chat-code' ? CHAT_ANCHOR_SKIN : ANCHOR_SKIN,
                    seg.strong === true && 'font-semibold',
                  )}
                >
                  {leafText(seg.text)}
                </Link>
              );
            })()
          ) : (
            (() => {
              const pr = parseGitHubPrLink(seg.href, seg.text);
              if (pr !== null) {
                return (
                  <a
                    key={j}
                    data-slot="pr-chip"
                    data-pr-state="open"
                    href={seg.href}
                    title={seg.href}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-tonal px-2 py-0.5 align-baseline font-sans text-caption font-medium text-foreground no-underline transition-[border-color,background-color] duration-(--dur-fast) hover:border-(--border-strong) hover:bg-(--menu-hover)"
                  >
                    <span
                      aria-hidden
                      className="size-1.5 flex-none rounded-full bg-pr-open select-none"
                    />
                    <span className="truncate">
                      {pr.repo}#{pr.number}
                    </span>
                  </a>
                );
              }
              return (
                <a
                  key={j}
                  href={seg.href}
                  title={seg.text === seg.href ? undefined : seg.href}
                  target="_blank"
                  rel="noreferrer"
                  className={cn(
                    codeClassName === 'chat-code' ? CHAT_ANCHOR_SKIN : ANCHOR_SKIN,
                    seg.strong === true && 'font-semibold',
                  )}
                >
                  {leafText(seg.text)}
                </a>
              );
            })()
          )
        ) : seg.style === 'strong' ? (
          <strong key={j}>
            {textWithFiles(seg.text, (piece) => withTaskLinks(piece, glances, breakable, true))}
          </strong>
        ) : seg.style != null ? (
          <code
            key={j}
            translate="no"
            className={cn(
              codeClassName,
              CODE_SKIN[codeClassName],
              seg.style === 'link' && `${codeClassName}--link`,
              seg.style === 'link' && CODE_LINK_SKIN,
            )}
          >
            {codeText(seg.text)}
          </code>
        ) : (
          <span key={j}>
            {textWithFiles(seg.text, (piece) => withTaskLinks(piece, glances, breakable))}
          </span>
        ),
      ),
    );
  }
  return <>{nodes}</>;
}
