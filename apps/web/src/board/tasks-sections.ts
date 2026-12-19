import {
  type PrPanelRow,
  type TasksQuery,
  TODO_PHASE_CONTRACT,
  type TodoExecution,
  type TodoLeftControl,
  type TodoSection,
  todoAllowsAction,
  todoLeftControl,
} from '@cairn/shared';
import { toDisplayTodo, todoWaitLabel } from '../api/mappers.js';
import type { GlyphKind } from '../components/status-glyph.js';
import {
  inflightOrchestrationFor,
  type OrchestratedThread,
} from '../coordinator/orchestration-inflight.js';
import { isEndPhase, taskStatus } from '../phase.js';
import type { ChiefContent, TodoRecord } from '../types/records.js';
import { isWaitingToRetry, quotaResumePhrase, todoRetryPhrase } from './retry-copy.js';
import { STATUS_WORDS, type StatusWord } from './status-words.js';
import { mergeConflictPhrase, mergeQueuePhrase, oneLine, threadCopy } from './thread-copy.js';

export type TaskSection = TodoSection;

const TASK_SECTIONS: readonly TaskSection[] = [
  'needs_input',
  'failed',
  'working',
  'resolved',
  'up_next',
];

export const ACTIVE_SECTIONS = ['needs_input', 'failed', 'working'] as const;

export type ActiveSection = (typeof ACTIVE_SECTIONS)[number];

export const SECTION_LABEL: Record<TaskSection, string> = {
  needs_input: '待你回答',
  failed: '失败',
  working: '进行中',
  resolved: '已解决',
  up_next: '待开始',
};

export interface TaskEntry {
  todo: TodoRecord;
  section: TaskSection;
  question?: TaskQuestion;
}

export interface TaskQuestion {
  requestId: string;
  threadId: string;
  projectId: string | null;
  text: string;
}

export interface StandaloneQuestion {
  requestId: string;
  threadId: string | null;
  header: string;
  text: string;
  createdAt: number;
  projectId: string | null;
  execution?: TodoExecution | undefined;
}

export interface Phrase {
  key: string;
  params?: Record<string, string | number>;
}

export interface TaskRowCopy {
  word: StatusWord;
  what: Phrase;
  where: string | null;
  waiting: boolean;
  running: boolean;
}

const WAITING: ReadonlySet<TaskSection> = new Set(['needs_input']);

export function isWaiting(section: TaskSection): boolean {
  return WAITING.has(section);
}

const DEAD_END_PHASES: ReadonlySet<string> = new Set(['failed', 'closed']);

export function deadEndBlockers(
  todo: TodoRecord,
  lookup: (id: string) => TodoRecord | undefined,
): string[] {
  return (todo.blockedBy ?? []).filter((id) => {
    const blocker = lookup(id);
    return blocker !== undefined && DEAD_END_PHASES.has(blocker.phase);
  });
}

function waitsForPhrase(
  todo: TodoRecord,
  lookup: (id: string) => TodoRecord | undefined,
): Phrase | null {
  if (todo.phase === 'todo') return null;
  const dead = deadEndBlockers(todo, lookup);
  if (dead.length > 0) {
    const only = lookup(dead[0] ?? '');
    return only === undefined
      ? { key: '前置任务失败：{n} 个任务', params: { n: dead.length } }
      : { key: '前置任务失败：{title}', params: { title: only.title } };
  }
  const open = (todo.blockedBy ?? []).filter((id) => lookup(id)?.phase !== 'done');
  if (open.length === 0) return null;
  const only = open.length === 1 ? lookup(open[0] ?? '') : undefined;
  return only === undefined
    ? { key: '等 {n} 个任务', params: { n: open.length } }
    : { key: '等「{title}」', params: { title: only.title } };
}

function waitPhrase(todo: TodoRecord): Phrase | null {
  if (todo.waitingOn == null || todo.waitingOn.on === 'quota') return null;
  const { label, vars } = todoWaitLabel(todo.waitingOn);
  return { key: label, params: vars };
}

export function taskRowCopy(
  entry: TaskEntry,
  pr?: PrPanelRow,
  lookup: (id: string) => TodoRecord | undefined = () => undefined,
): TaskRowCopy {
  const { todo, section } = entry;
  const base = { waiting: isWaiting(section), running: false };
  const retryPhrase = todoRetryPhrase(todo);
  const waiting = waitPhrase(todo);
  switch (section) {
    case 'needs_input': {
      if (todo.phase === 'waiting_merge') {
        const conflict = mergeConflictPhrase(todo);
        if (conflict !== null)
          return {
            ...base,
            word: STATUS_WORDS.waitingMerge,
            what: conflict,
            where:
              todo.mergeConflict?.state === 'stuck' ? '到任务里回答' : '到任务里查看改动并合并',
          };
        const what: Phrase =
          todo.ship?.state === 'failed'
            ? (() => {
                const summary = oneLine(todo.ship.reason ?? '');
                return summary !== ''
                  ? { key: '合并未能完成：{reason}', params: { reason: summary } }
                  : { key: '合并未能完成，可重试或继续调整' };
              })()
            : todo.ship?.target != null && todo.ship.target.trim() !== ''
              ? {
                  key: '代码改动已就绪，待合并到 {target}',
                  params: { target: todo.ship.target.trim() },
                }
              : { key: '代码改动已就绪，待合并' };
        return {
          ...base,
          word: STATUS_WORDS.waitingMerge,
          what,
          where: '到任务里查看改动并合并',
        };
      }
      if (todo.phase === 'confirm' || todo.phase === 'needs_input' || todo.owner === 'owner')
        return {
          ...base,
          word: STATUS_WORDS.needsAnswer,
          what: { key: threadCopy(todo).reason },
          where: entry.question !== undefined ? '在对话里回答' : '到任务里回答',
        };
      const dead = deadEndBlockers(todo, lookup);
      const what: Phrase =
        (todo.blockedBy?.length ?? 0) > 0
          ? dead.length > 0
            ? (waitsForPhrase(todo, lookup) ?? { key: '已阻塞，等待你处理' })
            : { key: '已阻塞，等待你处理' }
          : (retryPhrase ??
            waiting ??
            (todo.phase === 'failed' && todo.missingCommand != null && todo.missingCommand !== ''
              ? { key: '缺少命令 {command}', params: { command: todo.missingCommand } }
              : { key: threadCopy(todo).reason }));
      return { ...base, word: STATUS_WORDS.needsAttention, what, where: '到任务里处理' };
    }
    case 'failed': {
      const what: Phrase =
        todo.missingCommand != null && todo.missingCommand !== ''
          ? { key: '缺少命令 {command}', params: { command: todo.missingCommand } }
          : (retryPhrase ?? waiting ?? { key: threadCopy(todo).reason });
      return { ...base, word: taskStatus(todo.phase).word, what, where: '点击重试' };
    }
    case 'working': {
      const dead = deadEndBlockers(todo, lookup);
      const running =
        dead.length === 0 &&
        (todo.phase === 'planning' || todo.phase === 'building') &&
        todo.quotaWait == null &&
        todo.waitingOn?.on !== 'quota';
      const handingBack = todo.mergeConflict?.state === 'handing_back';
      const queued = mergeQueuePhrase(todo);
      const what: Phrase =
        dead.length > 0
          ? (waitsForPhrase(todo, lookup) ?? { key: threadCopy(todo).reason })
          : retryPhrase !== null
            ? retryPhrase
            : waiting !== null
              ? waiting
              : todo.quotaWait != null
                ? quotaResumePhrase(
                    todo.quotaWait.kind,
                    todo.quotaWait.userResumeAt ?? todo.quotaWait.probeAt,
                    todo.quotaWait.modelId,
                    todo.quotaWait.userResumeAt != null,
                  )
                : todo.waitingOn?.on === 'quota'
                  ? { key: threadCopy(todo).reason }
                  : queued !== null
                    ? queued
                    : handingBack
                      ? { key: '正在接上最新主干' }
                      : todo.owner === 'coordinator'
                        ? { key: 'Coordinator 在跟进' }
                        : todo.phase === 'failed'
                          ? todo.missingCommand != null && todo.missingCommand !== ''
                            ? {
                                key: '缺少命令 {command}',
                                params: { command: todo.missingCommand },
                              }
                            : { key: '即将自动重试（第 {attempt} 次）', params: { attempt: 1 } }
                          : todo.phase === 'todo'
                            ? { key: '正在启动' }
                            : { key: threadCopy(todo).reason };
      return {
        ...base,
        waiting: base.waiting || dead.length > 0,
        running,
        word: todo.phase === 'todo' ? STATUS_WORDS.running : taskStatus(todo.phase).word,
        what,
        where: null,
      };
    }
    case 'resolved': {
      const word = taskStatus(todo.phase).word;
      if (pr?.state === 'merged')
        return {
          ...base,
          word,
          what: { key: 'PR #{n} 已合并', params: { n: pr.number } },
          where: null,
        };
      return { ...base, word, what: { key: threadCopy(todo).reason }, where: null };
    }
    case 'up_next':
      return {
        ...base,
        word: STATUS_WORDS.waiting,
        what: (todo.waitingOn == null ? null : (retryPhrase ?? waiting)) ??
          waitsForPhrase(todo, lookup) ?? { key: '尚未开始' },
        where: null,
      };
  }
}

export function titlesNeedingProject(entries: readonly TaskEntry[]): ReadonlySet<string> {
  const projectsOf = new Map<string, Set<string | null>>();
  for (const { todo } of entries) {
    const projects = projectsOf.get(todo.title) ?? new Set<string | null>();
    projects.add(todo.projectId ?? null);
    projectsOf.set(todo.title, projects);
  }
  return new Set(
    [...projectsOf].filter(([, projects]) => projects.size > 1).map(([title]) => title),
  );
}

export function leftControlOf(todo: TaskEntry['todo']): TodoLeftControl {
  if (todo.archivedAt != null) return 'status-icon';
  return todoLeftControl(todo.phase);
}

export function canRetryTodo(todo: TaskEntry['todo']): boolean {
  return todo.archivedAt == null && todoAllowsAction(todo.phase, 'retry');
}

export function canArchiveTodo(todo: TaskEntry['todo']): boolean {
  return todo.archivedAt == null && todoAllowsAction(todo.phase, 'archive');
}

export function unfinishableLead(todo: TaskEntry['todo']): {
  glyph: GlyphKind;
  why: string | null;
} {
  if (isWaitingToRetry(todo)) {
    return { glyph: 'queued', why: '自动重试中' };
  }
  if (isEndPhase(todo.phase)) {
    const { glyph, word } = taskStatus(todo.phase);
    return { glyph, why: todo.phase === 'failed' || todo.phase === 'stopped' ? null : word };
  }
  return { glyph: 'todo', why: taskStatus('closed').word };
}

export function glyphOf(entry: TaskEntry): GlyphKind {
  switch (entry.section) {
    case 'needs_input':
      return 'half';
    case 'failed':
    case 'resolved':
      return isWaitingToRetry(entry.todo) ? 'queued' : taskStatus(entry.todo.phase).glyph;
    case 'up_next':
      return 'todo';
    case 'working':
      if (entry.todo.phase === 'queued') return 'todo';
      return entry.todo.quotaWait != null ||
        entry.todo.waitingOn?.on === 'quota' ||
        entry.todo.ship?.state === 'queued' ||
        isWaitingToRetry(entry.todo)
        ? 'queued'
        : 'ring';
  }
}

export interface QuestionRowCopy {
  word: StatusWord;
  what: Phrase;
  where: string;
  waiting: boolean;
}

export function questionRowCopy(): QuestionRowCopy {
  return {
    word: STATUS_WORDS.needsAnswer,
    what: { key: '问你一个问题' },
    where: '在对话里回答',
    waiting: true,
  };
}

function clusterSection(sectionEntries: readonly TaskEntry[]): TaskEntry[] {
  if (sectionEntries.length <= 1) return [...sectionEntries];
  const sorted = [...sectionEntries].sort((a, b) => b.todo.phaseAt - a.todo.phaseAt);
  const inSection = new Map(sorted.map((entry) => [entry.todo.id, entry] as const));
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, TaskEntry[]>();

  for (const entry of sorted) {
    const candidates = [
      ...(entry.todo.blockedBy ?? []),
      ...(entry.todo.sourceTodo ? [entry.todo.sourceTodo] : []),
    ];
    const parentId = candidates.find((id) => id !== entry.todo.id && inSection.has(id));
    if (parentId === undefined) continue;
    parentOf.set(entry.todo.id, parentId);
    const list = childrenOf.get(parentId);
    if (list === undefined) childrenOf.set(parentId, [entry]);
    else list.push(entry);
  }

  const ordered: TaskEntry[] = [];
  const visited = new Set<string>();
  const visit = (entry: TaskEntry) => {
    if (visited.has(entry.todo.id)) return;
    visited.add(entry.todo.id);
    ordered.push(entry);
    for (const child of childrenOf.get(entry.todo.id) ?? []) visit(child);
  };

  for (const entry of sorted) {
    if (!parentOf.has(entry.todo.id)) visit(entry);
  }
  for (const entry of sorted) visit(entry);
  return ordered;
}

export interface TaskRelationLink {
  kind: 'blocked_by' | 'source' | 'blocks';
  todoId: string | null;
  label: Phrase;
}

export function taskRelationLinks(
  todo: TodoRecord,
  entries: readonly TaskEntry[],
): TaskRelationLink[] {
  const byId = new Map(entries.map((entry) => [entry.todo.id, entry.todo] as const));
  const lookup = (id: string) => byId.get(id);
  const links: TaskRelationLink[] = [];
  let singleBlockedById: string | null = null;
  const resolvedSelf = todo.phase === 'done' || todo.phase === 'closed';

  if (!resolvedSelf) {
    const dead = deadEndBlockers(todo, lookup);
    if (dead.length > 0) {
      const only = dead.length === 1 ? lookup(dead[0] ?? '') : lookup(dead[0] ?? '');
      singleBlockedById = dead.length === 1 ? (only?.id ?? null) : null;
      links.push({
        kind: 'blocked_by',
        todoId: singleBlockedById,
        label:
          only === undefined
            ? { key: '前置任务失败：{n} 个任务', params: { n: dead.length } }
            : { key: '前置任务失败：{title}', params: { title: only.title } },
      });
    } else {
      const open = (todo.blockedBy ?? []).filter((id) => lookup(id)?.phase !== 'done');
      if (open.length > 0) {
        const only = open.length === 1 ? lookup(open[0] ?? '') : undefined;
        singleBlockedById = only?.id ?? null;
        links.push({
          kind: 'blocked_by',
          todoId: singleBlockedById,
          label:
            only === undefined
              ? { key: '等 {n} 个任务', params: { n: open.length } }
              : { key: '等「{title}」', params: { title: only.title } },
        });
      }
    }
  }

  if (todo.sourceTodo) {
    const source = lookup(todo.sourceTodo);
    if (source !== undefined && source.id !== todo.id && source.id !== singleBlockedById) {
      links.push({
        kind: 'source',
        todoId: source.id,
        label: { key: '来自「{title}」', params: { title: source.title } },
      });
    }
  }

  if (!resolvedSelf) {
    const dependents = entries.filter(
      (entry) =>
        entry.todo.id !== todo.id &&
        entry.section !== 'resolved' &&
        entry.todo.phase !== 'done' &&
        entry.todo.phase !== 'closed' &&
        (entry.todo.blockedBy ?? []).includes(todo.id),
    );
    if (dependents.length === 1 && dependents[0] !== undefined) {
      links.push({
        kind: 'blocks',
        todoId: dependents[0].todo.id,
        label: { key: '阻塞「{title}」', params: { title: dependents[0].todo.title } },
      });
    } else if (dependents.length > 1) {
      links.push({
        kind: 'blocks',
        todoId: null,
        label: { key: '阻塞 {n} 个后续任务', params: { n: dependents.length } },
      });
    }
  }

  return links.slice(0, 2);
}

export function bySection(entries: readonly TaskEntry[]): Record<TaskSection, TaskEntry[]> {
  const out: Record<TaskSection, TaskEntry[]> = {
    needs_input: [],
    failed: [],
    working: [],
    resolved: [],
    up_next: [],
  };
  for (const entry of entries) out[entry.section].push(entry);
  for (const section of TASK_SECTIONS) out[section] = clusterSection(out[section]);
  return out;
}

export function needsYouBadge(
  entries: readonly TaskEntry[],
  questions: readonly StandaloneQuestion[],
): number {
  return entries.filter((entry) => isWaiting(entry.section)).length + questions.length;
}

export interface TasksView {
  entries: TaskEntry[];
  questions: StandaloneQuestion[];
}

function dropSupersededFailed(entries: readonly TaskEntry[]): TaskEntry[] {
  const supersededIds = new Set(
    entries
      .filter((entry) => entry.todo.sourceTodo !== null && entry.todo.phase !== 'closed')
      .map((entry) => entry.todo.sourceTodo as string),
  );
  if (supersededIds.size === 0) return [...entries];
  return entries.filter(
    (entry) => !(entry.todo.phase === 'failed' && supersededIds.has(entry.todo.id)),
  );
}

export function tasksFromQuery(query: TasksQuery | undefined): TasksView {
  const view: TasksView = { entries: [], questions: [] };
  for (const entry of query?.entries ?? []) {
    if (entry.kind === 'question') {
      view.questions.push({
        requestId: entry.requestId,
        threadId: entry.threadId,
        header: entry.title,
        text: entry.content.questions[0]?.question ?? '',
        createdAt: entry.createdAt,
        projectId: entry.projectId,
        ...(entry.execution !== undefined ? { execution: entry.execution } : {}),
      });
    } else if (entry.section != null && entry.archivedAt == null) {
      view.entries.push({
        todo: toDisplayTodo(entry),
        section: entry.section,
        ...(entry.question !== undefined ? { question: entry.question } : {}),
      });
    }
  }
  view.entries = dropSupersededFailed(view.entries);
  return view;
}

// A fixture conversation times its items in `streamAt`, parallel to `stream`, unless an item carries its own time; a
// question's row shows that time as its age, as a live question's does (C10).
export function tasksFromFixture(
  todos: readonly TodoRecord[],
  chief: Pick<ChiefContent, 'stream' | 'streamAt'> | undefined,
): TasksView {
  const streamAt = chief?.streamAt ?? [];
  return {
    entries: dropSupersededFailed(
      todos.flatMap((todo) =>
        todo.section == null || todo.archivedAt != null ? [] : [{ todo, section: todo.section }],
      ),
    ),
    questions: (chief?.stream ?? []).flatMap((item, index) =>
      item.kind === 'question' && item.status === 'pending'
        ? [
            {
              requestId: item.requestId,
              threadId: null,
              header: item.questions[0]?.header ?? '',
              text: item.questions[0]?.question ?? '',
              createdAt: item.createdAt ?? streamAt[index] ?? 0,
              projectId: null,
            },
          ]
        : [],
    ),
  };
}

export function promoteStartingTasks(
  view: TasksView,
  threads: readonly OrchestratedThread[] | undefined,
): TasksView {
  if (threads === undefined || threads.length === 0) return view;
  const byId = new Map(view.entries.map((entry) => [entry.todo.id, entry.todo]));
  let changed = false;
  const entries = view.entries.map((entry) => {
    if (entry.todo.phase !== 'todo' || entry.todo.archivedAt != null) return entry;
    if (entry.section === 'up_next') {
      const waitsOnBlocker = (entry.todo.blockedBy ?? []).some(
        (id) => byId.get(id)?.phase !== 'done',
      );
      if (waitsOnBlocker || inflightOrchestrationFor(threads, entry.todo) === null) return entry;
      changed = true;
      return {
        ...entry,
        section: 'working' as const,
        todo: { ...entry.todo, section: 'working' as const },
      };
    }
    if (
      entry.section === 'working' &&
      inflightOrchestrationFor(threads, entry.todo) === null &&
      threads.some(
        (thread) =>
          thread.orchestration?.todoId === entry.todo.id && thread.orchestration.state === 'failed',
      )
    ) {
      changed = true;
      return {
        ...entry,
        section: 'up_next' as const,
        todo: { ...entry.todo, section: 'up_next' as const },
      };
    }
    return entry;
  });
  return changed ? { ...view, entries } : view;
}

export function scopeTasks(view: TasksView, projectId: string | null): TasksView {
  if (projectId === null) return view;
  return {
    entries: view.entries.filter((entry) => entry.todo.projectId === projectId),
    questions: view.questions.filter((question) => question.projectId === projectId),
  };
}

export function tasksForArchivedProject(
  todos: readonly TodoRecord[],
  projectId: string,
): TasksView {
  const entries = dropSupersededFailed(
    todos.flatMap((todo) => {
      if (todo.projectId !== projectId || todo.archivedAt != null) return [];
      const section = todo.section ?? TODO_PHASE_CONTRACT[todo.phase].section;
      return [{ todo: { ...todo, section }, section }];
    }),
  );
  return { entries, questions: [] };
}

export type QuestionTarget = Pick<StandaloneQuestion, 'requestId' | 'threadId' | 'projectId'>;
