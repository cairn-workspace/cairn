import {
  isRegisteredMachine,
  type MachineOfflineReason,
  type Phase,
  TODO_PHASE_CONTRACT,
  type TodoContractSection,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, machine, project, session, todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import {
  coordinatorMachineNames,
  selectActiveTeamMachines,
} from '../../machines/machine-display.js';
import { type OarStreamStore, oarStreamPath } from '../../runtime/oar/oar-stream-store.js';
import { restsOnResult } from '../tasks/phase.js';
import { safeTaskLink } from './helpers.js';

export const TASK_LIST_SECTIONS = [
  'working',
  'needs_input',
  'failed',
  'up_next',
  'resolved',
  'stopped',
] as const satisfies readonly TodoContractSection[];

export const TASK_LIST_DEFAULT_LIMIT = 10;
export const TASK_LIST_MAX_LIMIT = 30;
const RECENTLY_RESOLVED_MS = 24 * 60 * 60 * 1000;
const ERROR_LINE_MAX_CHARS = 200;

export interface TaskListQuery {
  readonly teamId: string;
  readonly status?: readonly TodoContractSection[];
  readonly query?: string;
  readonly includeArchived?: boolean;
  readonly sinceHours?: number;
  readonly projectId?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly now?: number;
}

export type CoordinatorTaskStatus =
  | 'up_next'
  | 'starting'
  | 'running'
  | 'waiting_for_machine'
  | 'rate_limited'
  | 'waiting_input'
  | 'result_ready'
  | 'waiting_merge'
  | 'done'
  | 'failed'
  | 'stopped'
  | 'closed';

const PHASE_TO_OWNER_STATUS: Readonly<Record<Phase, CoordinatorTaskStatus>> = {
  todo: 'up_next',
  queued: 'starting',
  building: 'running',
  needs_input: 'waiting_input',
  waiting_merge: 'waiting_merge',
  done: 'done',
  failed: 'failed',
  stopped: 'stopped',
  closed: 'closed',
};

export function ownerFacingTaskStatus(
  phase: Phase,
  sessionStatus: string | null,
): CoordinatorTaskStatus {
  if (phase === 'building' || phase === 'queued') {
    if (sessionStatus === 'parked_offline') return 'waiting_for_machine';
    if (sessionStatus === 'rate_limited') return 'rate_limited';
  }
  return PHASE_TO_OWNER_STATUS[phase];
}

export interface TaskListItem {
  readonly taskId: string;
  readonly todoId: string;
  readonly sessionId: string | null;
  readonly runtimeSessionId: string | null;
  readonly streamPath: string | null;
  readonly workspacePath: string | null;
  readonly branch: string | null;
  readonly title: string;
  readonly link: string;
  readonly project: string | null;
  readonly section: TodoContractSection;
  readonly status: CoordinatorTaskStatus;
  readonly archived: boolean;
  readonly sessionStatus: string | null;
  readonly machine: { readonly name: string; readonly online: boolean } | null;
  readonly runtime: string | null;
  readonly model: string | null;
  readonly accountId: string | null;
  readonly lastActivityAt: string;
  readonly note: string | null;
  readonly error?: string;
}

export interface TaskListWindow {
  readonly kind: 'default_recent_resolved' | 'since_hours' | 'all';
  readonly resolvedSinceHours: number | null;
  readonly sinceHours: number | null;
  readonly omittedOlderResolved: number;
  readonly includeArchived: boolean;
  readonly archivedCount: number;
}

export interface TaskListMachine {
  readonly name: string;
  readonly online: boolean;
  readonly offlineReason: MachineOfflineReason | null;
}

export interface TaskListResult {
  readonly summary: string;
  readonly tasks: readonly TaskListItem[];
  readonly machines: readonly TaskListMachine[];
  readonly total: number;
  readonly totalCount: number;
  readonly window: TaskListWindow;
  readonly nextCursor: string | null;
}

const CJK = /[぀-ヿ㐀-鿿豈-﫿]/u;

function bigrams(text: string): string[] {
  const chars = [...text];
  const out: string[] = [];
  for (let i = 0; i + 1 < chars.length; i += 1) out.push(`${chars[i]}${chars[i + 1]}`);
  return out;
}

function tokenMatchesHaystack(text: string, token: string): boolean {
  if (text.includes(token)) return true;
  if (!CJK.test(token) || [...token].length < 3) return false;
  const grams = bigrams(token);
  const hits = grams.filter((gram) => text.includes(gram)).length;
  return hits * 2 >= grams.length;
}

function queryTokens(query: string): string[] {
  return query.toLowerCase().split(/\s+/u).filter(Boolean);
}

export function taskMatchesQuery(haystack: string, query: string): boolean {
  const text = haystack.toLowerCase();
  return queryTokens(query).every((token) => tokenMatchesHaystack(text, token));
}

function countQueryTokenHits(haystack: string, tokens: readonly string[]): number {
  const text = haystack.toLowerCase();
  let hits = 0;
  for (const token of tokens) {
    if (tokenMatchesHaystack(text, token)) hits += 1;
  }
  return hits;
}

function sectionOf(phase: Phase, supersededBy: string | null): TodoContractSection {
  if (supersededBy !== null) return 'resolved';
  return TODO_PHASE_CONTRACT[phase].section;
}

function offlineReasonLabel(reason: MachineOfflineReason | null | undefined): string {
  if (reason === 'closed') return 'closed';
  if (reason === 'asleep') return 'asleep';
  if (reason === 'connection_lost') return 'connection lost';
  return 'offline';
}

function noteOf(
  sessionStatus: string | null,
  host: { name: string; online: boolean; offlineReason?: MachineOfflineReason | null } | null,
): string | null {
  if (host !== null && !host.online && sessionStatus !== 'completed') {
    return `computer ${host.name} is ${offlineReasonLabel(host.offlineReason)}`;
  }
  switch (sessionStatus) {
    case 'parked_offline':
      return 'waiting for a computer to come online';
    case 'rate_limited':
      return 'waiting for the model usage limit to reset';
    case 'waiting_approval':
      return 'waiting for the owner to approve a step';
    case 'waiting_question':
      return 'waiting for the owner to answer a question';
    case 'needs_attention':
      return 'needs the owner to look at it';
    default:
      return null;
  }
}

function decodeCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = Number.parseInt(cursor, 10);
  if (!Number.isFinite(offset) || offset < 0 || String(offset) !== cursor) {
    throw new HttpError(400, 'list_tasks cursor is invalid; pass the nextCursor value unchanged');
  }
  return offset;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return TASK_LIST_DEFAULT_LIMIT;
  return Math.min(Math.max(1, Math.trunc(limit)), TASK_LIST_MAX_LIMIT);
}

function clipSummaryLine(raw: string): string {
  const line = raw.trim().replace(/\s+/gu, ' ');
  return line.length <= ERROR_LINE_MAX_CHARS ? line : `${line.slice(0, ERROR_LINE_MAX_CHARS)}…`;
}

function extractTextField(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return clipSummaryLine(value);
  if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    for (const key of ['reason', 'error', 'message', 'event', 'text']) {
      const candidate = rec[key];
      if (typeof candidate === 'string' && candidate.trim() !== '') {
        return clipSummaryLine(candidate);
      }
    }
  }
  return null;
}

async function lastAssistantSnippet(
  store: OarStreamStore,
  sessionId: string,
): Promise<string | null> {
  const page = await store.read({ sessionId, viewKind: 'worker', limit: 200 });
  const assistant = [...page.records].reverse().find((record) => {
    if (record.kind !== 'assistant') return false;
    return extractTextField(record.payload) !== null;
  });
  return assistant ? extractTextField(assistant.payload) : null;
}

async function lastErrorLine(
  db: Db,
  store: OarStreamStore,
  sessionId: string,
): Promise<string | null> {
  const page = await store.read({ sessionId, viewKind: 'worker', limit: 1000 });
  const error = [...page.records].reverse().find((record) => record.kind === 'error');
  if (error !== undefined) {
    const fromError = extractTextField(error.payload);
    if (fromError !== null) return fromError;
  }
  const buildError = db
    .select({ errorMessage: build.errorMessage })
    .from(build)
    .where(eq(build.id, sessionId))
    .get()?.errorMessage;
  if (typeof buildError === 'string' && buildError.trim() !== '') {
    return clipSummaryLine(buildError);
  }
  const toolError = [...page.records].reverse().find((record) => {
    if (record.kind !== 'tool' || record.payload === null || typeof record.payload !== 'object') {
      return false;
    }
    return (record.payload as Record<string, unknown>).isError === true;
  });
  if (
    toolError !== undefined &&
    toolError.payload !== null &&
    typeof toolError.payload === 'object'
  ) {
    const payload = toolError.payload as Record<string, unknown>;
    for (const candidate of [payload.result, payload.output, payload.error]) {
      const fromTool = extractTextField(candidate);
      if (fromTool !== null) return fromTool;
    }
  }
  return await lastAssistantSnippet(store, sessionId);
}

function machinesLine(machines: readonly TaskListMachine[]): string {
  if (machines.length === 0) return '';
  const shown = machines
    .slice(0, 8)
    .map((row) => `${row.name} ${row.online ? 'online' : offlineReasonLabel(row.offlineReason)}`)
    .join(', ');
  const more = machines.length > 8 ? `, +${machines.length - 8} more` : '';
  return ` Computers: ${shown}${more}.`;
}

export function listCoordinatorTaskMachines(db: Db, teamId: string): TaskListMachine[] {
  const names = coordinatorMachineNames(db, teamId);
  return selectActiveTeamMachines(db, teamId)
    .filter((row) => isRegisteredMachine(row) && names.has(row.id))
    .map((row) => ({
      name: names.get(row.id) ?? row.name,
      online: row.online === true,
      offlineReason: row.online ? null : (row.offlineReason ?? null),
    }))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

function needsAttentionPriority(task: {
  readonly section: TodoContractSection;
  readonly row: {
    readonly session: { readonly status: string | null } | null;
    readonly machine: { readonly online: boolean | null } | null;
  };
}): boolean {
  if (task.section === 'failed' || task.section === 'needs_input') return true;
  if (task.row.machine !== null && task.row.machine.online === false) {
    return task.row.session?.status !== 'completed';
  }
  return false;
}

function windowSummaryNote(totalCount: number, window: TaskListWindow): string {
  const archivedPart =
    !window.includeArchived && window.archivedCount > 0
      ? `; ${window.archivedCount} archived excluded (pass includeArchived: true)`
      : '';
  if (window.kind === 'default_recent_resolved') {
    if (window.omittedOlderResolved > 0) {
      return `Window: open tasks + resolved in last 24h (${window.omittedOlderResolved} older resolved >24h omitted; totalCount=${totalCount}; pass status: ["resolved"], sinceHours, or includeArchived: true to view them${archivedPart}).`;
    }
    return `Window: open tasks + resolved in last 24h (totalCount=${totalCount}${archivedPart}).`;
  }
  if (window.kind === 'since_hours') {
    return `Window: last ${window.sinceHours}h (totalCount=${totalCount}${archivedPart}).`;
  }
  return `Window: all time (totalCount=${totalCount}${archivedPart}).`;
}

function summarize(
  tasks: readonly TaskListItem[],
  total: number,
  totalCount: number,
  window: TaskListWindow,
): string {
  if (
    total === 0 &&
    totalCount === 0 &&
    window.omittedOlderResolved === 0 &&
    window.archivedCount === 0 &&
    window.kind !== 'since_hours'
  ) {
    return 'No matching tasks.';
  }
  const windowNote = windowSummaryNote(totalCount, window);
  if (total === 0) return `No matching tasks in current window. ${windowNote}`;
  const counts = new Map<TodoContractSection, number>();
  for (const task of tasks) counts.set(task.section, (counts.get(task.section) ?? 0) + 1);
  const parts = TASK_LIST_SECTIONS.flatMap((section) => {
    const count = counts.get(section);
    return count === undefined ? [] : [`${count} ${section}`];
  });
  const attention = tasks.filter(
    (task) => task.section === 'failed' || task.section === 'needs_input' || task.note !== null,
  );
  const flagged = attention.slice(0, 3).map((task) => {
    const detail = [task.note, task.error]
      .filter((part): part is string => Boolean(part))
      .join(': ');
    return `${task.link}${detail !== '' ? ` (${detail})` : ''}`;
  });
  const shown = tasks.length < total ? ` Showing ${tasks.length} of ${total}.` : '';
  const inspectHint =
    attention.length > 0
      ? ' Call inspect_task on failed or blocked tasks to verify details and notify the owner of actionable issues.'
      : '';
  return `${parts.join(', ')}.${flagged.length > 0 ? ` Needs a look: ${flagged.join('; ')}.` : ''}${inspectHint}${shown} ${windowNote}`;
}

function taskModelOf(
  meta: ReturnType<OarStreamStore['readSessionMetadata']>,
  routeOverrideModel: { readonly provider: string; readonly modelId: string } | null | undefined,
): string | null {
  const rawModel = meta?.model?.trim();
  if (rawModel) {
    if (rawModel.includes('/')) return rawModel;
    if (meta?.modelChoice?.provider) return `${meta.modelChoice.provider}/${rawModel}`;
    if (routeOverrideModel?.provider && routeOverrideModel.modelId === rawModel) {
      return `${routeOverrideModel.provider}/${rawModel}`;
    }
    return rawModel;
  }
  if (meta?.modelChoice) {
    return `${meta.modelChoice.provider}/${meta.modelChoice.modelId}`;
  }
  if (routeOverrideModel) {
    return `${routeOverrideModel.provider}/${routeOverrideModel.modelId}`;
  }
  return null;
}

function taskAccountIdOf(meta: ReturnType<OarStreamStore['readSessionMetadata']>): string | null {
  const primary = meta?.accountId?.trim();
  if (primary) return primary;
  const native = meta?.nativeSessionAccountId?.trim();
  return native || null;
}

export async function listCoordinatorTasks(
  deps: { readonly db: Db; readonly store: OarStreamStore },
  input: TaskListQuery,
): Promise<TaskListResult> {
  const now = input.now ?? Date.now();
  const offset = decodeCursor(input.cursor);
  const limit = clampLimit(input.limit);
  const sinceMs =
    input.sinceHours !== undefined && input.sinceHours > 0
      ? now - input.sinceHours * 60 * 60 * 1000
      : null;
  const wanted = input.status !== undefined && input.status.length > 0 ? input.status : null;
  const includeArchived = input.includeArchived === true;

  const allRows = deps.db
    .select({
      todo,
      projectName: project.name,
      session: {
        id: session.id,
        runtimeSessionId: session.runtimeSessionId,
        status: session.status,
        runtime: session.runtime,
        machineId: session.machineId,
        updatedAt: session.updatedAt,
      },
      machine: {
        id: machine.id,
        name: machine.name,
        online: machine.online,
        offlineReason: machine.offlineReason,
      },
    })
    .from(todo)
    .leftJoin(project, eq(project.id, todo.projectId))
    .leftJoin(session, and(eq(session.id, todo.latestBuildId), eq(session.teamId, todo.teamId)))
    .leftJoin(machine, eq(machine.id, session.machineId))
    .where(
      and(
        eq(todo.teamId, input.teamId),
        ...(input.projectId !== undefined ? [eq(todo.projectId, input.projectId)] : []),
      ),
    )
    .all();

  const archivedCount = allRows.filter((row) => row.todo.archivedAt !== null).length;
  const rows = includeArchived ? allRows : allRows.filter((row) => row.todo.archivedAt === null);

  const tokens =
    input.query !== undefined && input.query.trim() !== '' ? queryTokens(input.query) : [];
  const applyDefaultResolvedCutoff =
    wanted === null && sinceMs === null && !includeArchived && tokens.length === 0;

  let omittedOlderResolved = 0;
  const scoped = rows
    .map((row) => {
      const section = sectionOf(row.todo.phase, row.todo.supersededBy);
      const lastActivity = Math.max(
        row.todo.phaseAt,
        row.todo.lastRunAt ?? 0,
        row.session?.updatedAt ?? 0,
      );
      return { row, section, lastActivity };
    })
    .filter(({ section, lastActivity }) => {
      if (wanted !== null && !wanted.includes(section)) return false;
      if (sinceMs !== null && lastActivity < sinceMs) return false;
      if (
        applyDefaultResolvedCutoff &&
        section === 'resolved' &&
        now - lastActivity > RECENTLY_RESOLVED_MS
      ) {
        omittedOlderResolved += 1;
        return false;
      }
      return true;
    });
  const exactMatched =
    tokens.length === 0
      ? scoped
      : scoped.filter(({ row }) => {
          const haystack = `${row.todo.title}\n${row.todo.spec}\n${row.projectName ?? ''}`;
          return taskMatchesQuery(haystack, input.query ?? '');
        });

  const defaultAttentionSort = wanted === null && tokens.length === 0;
  const matched =
    exactMatched.length > 0 || tokens.length < 2
      ? exactMatched.sort((a, b) => {
          if (defaultAttentionSort) {
            const pa = Number(needsAttentionPriority(a));
            const pb = Number(needsAttentionPriority(b));
            if (pa !== pb) return pb - pa;
          }
          return b.lastActivity - a.lastActivity || a.row.todo.id.localeCompare(b.row.todo.id);
        })
      : scoped
          .map((item) => {
            const haystack = `${item.row.todo.title}\n${item.row.todo.spec}\n${item.row.projectName ?? ''}`;
            return { ...item, hits: countQueryTokenHits(haystack, tokens) };
          })
          .filter((item) => item.hits >= Math.ceil(tokens.length / 2))
          .sort(
            (a, b) =>
              b.hits - a.hits ||
              b.lastActivity - a.lastActivity ||
              a.row.todo.id.localeCompare(b.row.todo.id),
          );

  const page = matched.slice(offset, offset + limit);
  const machineNames = coordinatorMachineNames(deps.db, input.teamId);
  const tasks: TaskListItem[] = [];
  for (const { row, section, lastActivity } of page) {
    const hostName = row.machine?.id == null ? undefined : machineNames.get(row.machine.id);
    const host =
      row.machine !== null && hostName !== undefined
        ? { name: hostName, online: row.machine.online === true }
        : null;
    const sessionId = row.session?.id ?? null;
    const meta = sessionId !== null ? deps.store.readSessionMetadata(sessionId) : null;
    const shouldLoadError =
      section === 'failed' ||
      row.session?.status === 'failed' ||
      row.session?.status === 'needs_attention';
    const error =
      shouldLoadError && sessionId !== null
        ? await lastErrorLine(deps.db, deps.store, sessionId)
        : null;
    const baseNote = noteOf(row.session?.status ?? null, host);
    const waitingDetail =
      section === 'needs_input' &&
      sessionId !== null &&
      (baseNote === null || baseNote === 'waiting for the owner to answer a question')
        ? await lastAssistantSnippet(deps.store, sessionId)
        : null;
    const note =
      waitingDetail !== null
        ? baseNote === null
          ? waitingDetail
          : `${baseNote}: ${waitingDetail}`
        : baseNote;
    tasks.push({
      taskId: row.todo.id,
      todoId: row.todo.id,
      sessionId,
      runtimeSessionId: row.session?.runtimeSessionId ?? null,
      streamPath: sessionId !== null ? oarStreamPath(deps.store.streamsDir(), sessionId) : null,
      workspacePath: meta?.workspace?.repoKind === 'local' ? meta.workspace.localPath : null,
      branch: meta?.workspace?.branch ?? null,
      title: row.todo.title,
      link: safeTaskLink(row.todo),
      project: row.projectName ?? null,
      section,
      status: restsOnResult(row.todo)
        ? 'result_ready'
        : ownerFacingTaskStatus(row.todo.phase, row.session?.status ?? null),
      archived: row.todo.archivedAt !== null,
      sessionStatus: row.session?.status ?? null,
      machine: host,
      runtime: row.session?.runtime ?? null,
      model: taskModelOf(meta, row.todo.routeOverride?.model),
      accountId: taskAccountIdOf(meta),
      lastActivityAt: new Date(lastActivity).toISOString(),
      note,
      ...(error !== null ? { error } : {}),
    });
  }
  const nextOffset = offset + page.length;
  const machines = listCoordinatorTaskMachines(deps.db, input.teamId);
  const totalCount = matched.length + omittedOlderResolved;
  const window: TaskListWindow = {
    kind:
      sinceMs !== null
        ? 'since_hours'
        : applyDefaultResolvedCutoff
          ? 'default_recent_resolved'
          : 'all',
    resolvedSinceHours: applyDefaultResolvedCutoff ? 24 : null,
    sinceHours: sinceMs !== null ? (input.sinceHours ?? null) : null,
    omittedOlderResolved,
    includeArchived,
    archivedCount,
  };
  return {
    summary: `${summarize(tasks, matched.length, totalCount, window)}${machinesLine(machines)}`,
    tasks,
    machines,
    total: matched.length,
    totalCount,
    window,
    nextCursor: nextOffset < matched.length ? String(nextOffset) : null,
  };
}

export function resolveTaskSessionId(
  db: Db,
  teamId: string,
  args: { readonly sessionId?: string; readonly todoId?: string },
  toolName: string,
): string {
  if (args.sessionId !== undefined) return args.sessionId;
  if (args.todoId === undefined) {
    throw new HttpError(400, `${toolName} requires sessionId or taskId`);
  }
  const row = db
    .select({ latestBuildId: todo.latestBuildId })
    .from(todo)
    .where(and(eq(todo.id, args.todoId), eq(todo.teamId, teamId)))
    .get();
  if (row === undefined) throw notFound(`task ${args.todoId}`);
  if (row.latestBuildId === null) {
    throw new HttpError(
      409,
      `task ${args.todoId} has no Worker session yet; it has not been dispatched`,
    );
  }
  return row.latestBuildId;
}

export interface LinkedTaskRef {
  readonly taskId: string;
  readonly todoId: string;
  readonly title: string;
  readonly link: string;
}

export function linkedTaskRefForSession(
  db: Db,
  teamId: string,
  sessionId: string,
  explicitTodoId?: string,
): LinkedTaskRef | null {
  const selectFields = {
    id: todo.id,
    title: todo.title,
    seqNum: todo.seqNum,
    sourceKind: todo.sourceKind,
    sourceRef: todo.sourceRef,
    request: todo.request,
  };
  const row =
    (explicitTodoId !== undefined
      ? db
          .select(selectFields)
          .from(todo)
          .where(and(eq(todo.teamId, teamId), eq(todo.id, explicitTodoId)))
          .get()
      : undefined) ??
    db
      .select(selectFields)
      .from(todo)
      .where(and(eq(todo.teamId, teamId), eq(todo.latestBuildId, sessionId)))
      .get();
  if (row === undefined) return null;
  return {
    taskId: row.id,
    todoId: row.id,
    title: row.title,
    link: safeTaskLink(row),
  };
}

const TASK_REQUEST_MAX_CHARS = 2000;

export function undispatchedTaskView(
  db: Db,
  teamId: string,
  todoId: string,
): {
  readonly summary: string;
  readonly task: {
    readonly taskId: string;
    readonly todoId: string;
    readonly title: string;
    readonly link: string;
    readonly status: CoordinatorTaskStatus;
    readonly section: TodoContractSection;
    readonly request: string;
  };
} | null {
  const row = db
    .select({
      id: todo.id,
      title: todo.title,
      seqNum: todo.seqNum,
      sourceKind: todo.sourceKind,
      sourceRef: todo.sourceRef,
      request: todo.request,
      spec: todo.spec,
      mode: todo.mode,
      phase: todo.phase,
      supersededBy: todo.supersededBy,
      latestBuildId: todo.latestBuildId,
    })
    .from(todo)
    .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
    .get();
  if (row === undefined) throw notFound(`task ${todoId}`);
  if (row.latestBuildId !== null) return null;
  const request =
    row.spec.length <= TASK_REQUEST_MAX_CHARS
      ? row.spec
      : `${row.spec.slice(0, TASK_REQUEST_MAX_CHARS)}…`;
  const link = safeTaskLink(row);
  return {
    summary: `Task ${link} has no Worker session; this is the recorded request.`,
    task: {
      taskId: row.id,
      todoId: row.id,
      title: row.title,
      link,
      status: restsOnResult(row) ? 'result_ready' : ownerFacingTaskStatus(row.phase, null),
      section: sectionOf(row.phase, row.supersededBy),
      request,
    },
  };
}
