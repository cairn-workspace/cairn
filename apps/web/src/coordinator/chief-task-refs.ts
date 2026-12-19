import {
  isInfoOutput,
  isInterimChiefSegmentId,
  RESEARCH_STUCK_SOURCE_KIND,
  type RetryReasonCode,
  type RouteOverride,
  type TaskShip,
  type TodoExecution,
  type TodoRetryState,
  type TodoWaitingOn,
} from '@cairn/shared';
import { failureCauseCopy } from '../board/thread-copy.js';
import type { TodoGlance } from '../detail/segments.js';
import type { GroupedRow } from './thread-activity.js';

interface GlanceSource {
  phase: string;
  phaseAt?: number;
  seqNum?: number;
  title: string;
  sourceKind?: string | null;
  sourceRef?: string | null;
  blockedBy?: readonly string[] | null;
  output?: string;
  latestBuildId?: string | null;
  projectId?: string;
  execution?: TodoExecution | null;
  routeOverride?: RouteOverride | null;
  failureCode?: RetryReasonCode | null;
  missingCommand?: string | null;
  retry?: TodoRetryState | null;
  waitingOn?: TodoWaitingOn | null;
  ship?: TaskShip | null;
}

function mergeOf(todo: GlanceSource): TodoGlance['merge'] {
  if (todo.phase !== 'waiting_merge') return undefined;
  if (todo.ship?.state === 'shipping') return { state: 'merging' };
  if (todo.ship?.state === 'queued') return { state: 'queued', ahead: todo.ship.ahead ?? 0 };
  return undefined;
}

function executionOf(todo: GlanceSource): TodoExecution | undefined {
  if (todo.execution != null) return todo.execution;
  const override = todo.routeOverride;
  if (override == null) return undefined;
  const model = override.model;
  const machineId = override.machineId;
  if (model == null && machineId == null) return undefined;
  return {
    ...(model != null ? { modelId: model.modelId, provider: model.provider } : {}),
    ...(machineId != null ? { machineId } : {}),
  };
}

export function todoGlanceOf(todo: GlanceSource): TodoGlance {
  const execution = executionOf(todo);
  const merge = mergeOf(todo);
  return {
    phase: todo.phase as TodoGlance['phase'],
    ...(todo.phaseAt !== undefined ? { phaseAt: todo.phaseAt } : {}),
    ...(todo.seqNum !== undefined ? { seq: todo.seqNum } : {}),
    title: todo.title,
    ...(todo.sourceKind === RESEARCH_STUCK_SOURCE_KIND ? { internal: true } : {}),
    ...(todo.blockedBy != null && todo.blockedBy.length > 0 ? { blockedBy: todo.blockedBy } : {}),
    ...(isInfoOutput(todo.output) ? { report: true } : {}),
    ...(todo.latestBuildId != null ? { buildId: todo.latestBuildId } : {}),
    ...(todo.projectId !== undefined ? { projectId: todo.projectId } : {}),
    ...(execution !== undefined ? { execution } : {}),
    ...(todo.phase === 'failed' ? { failureCause: failureCauseCopy(todo) } : {}),
    ...(todo.waitingOn != null ? { waitingOn: todo.waitingOn } : {}),
    ...(merge !== undefined ? { merge } : {}),
  };
}

export interface FoldedTaskCards {
  rows: GroupedRow[];
  startedBy: ReadonlyMap<GroupedRow['item'], readonly string[]>;
}

const startedLists = new WeakMap<object, readonly string[]>();

function stableList(owner: object, next: readonly string[]): readonly string[] {
  const previous = startedLists.get(owner);
  if (
    previous !== undefined &&
    previous.length === next.length &&
    previous.every((id, n) => id === next[n])
  )
    return previous;
  startedLists.set(owner, next);
  return next;
}

export function isLiveRow(item: GroupedRow['item']): boolean {
  return item.kind === 'streaming';
}

type RowItem = GroupedRow['item'];

function isMessageRow(item: RowItem): boolean {
  return item.kind === 'robot' || isLiveRow(item);
}

/** The next/previous message row in the same turn, stopping at a user boundary. */
function messageInTurn(
  rows: readonly GroupedRow[],
  from: number,
  step: 1 | -1,
): RowItem | undefined {
  for (let j = from + step; j >= 0 && j < rows.length; j += step) {
    const item = rows[j]?.item;
    if (item === undefined || item.kind === 'user') return undefined;
    if (isMessageRow(item)) return item;
  }
  return undefined;
}

function questionInTurn(rows: readonly GroupedRow[], from: number): RowItem | undefined {
  for (let j = from + 1; j < rows.length; j++) {
    const item = rows[j]?.item;
    if (item === undefined || item.kind === 'user') break;
    if (item.kind === 'question') return item;
  }
  for (let j = from - 1; j >= 0; j--) {
    const item = rows[j]?.item;
    if (item === undefined || item.kind === 'user') break;
    if (item.kind === 'question') return item;
  }
  return undefined;
}

/**
 * The row that owns a task-card is fixed the moment the card appears. A card
 * belongs to the message that emitted it, so the nearest message before it in
 * the same turn wins; a later completion/wake report must never steal it.
 * The two forward cases are the ones where no earlier message exists yet:
 * the turn's own reply (cards flushed before the reply lands) or its live row
 * (cards dispatched while the turn is still running).
 */
function mentionsTodoInMarkdown(item: RowItem, todoId: string): boolean {
  if (item.kind !== 'robot' || item.markdown == null) return false;
  return new RegExp(`todo:${todoId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(
    item.markdown,
  );
}

function liveRowAfterSteer(rows: readonly GroupedRow[], from: number): RowItem | undefined {
  for (let j = from + 1; j < rows.length; j += 1) {
    const item = rows[j]?.item;
    if (item === undefined) return undefined;
    if (isLiveRow(item)) return item;
    if (
      item.kind === 'robot' ||
      item.kind === 'question' ||
      item.kind === 'error' ||
      item.kind === 'stopped'
    )
      return undefined;
  }
  return undefined;
}

function ownerOf(rows: readonly GroupedRow[], from: number, todoId: string): RowItem | undefined {
  const backward = messageInTurn(rows, from, -1);
  if (backward !== undefined && mentionsTodoInMarkdown(backward, todoId)) return backward;
  const forward = messageInTurn(rows, from, 1);
  if (forward !== undefined && isLiveRow(forward)) return forward;
  const nextMessage = rows.slice(from + 1).find(({ item }) => isMessageRow(item))?.item;
  if (nextMessage !== undefined && mentionsTodoInMarkdown(nextMessage, todoId)) return nextMessage;
  const steeredLive = liveRowAfterSteer(rows, from);
  if (
    steeredLive !== undefined &&
    (backward === undefined || (backward.kind === 'robot' && isInterimChiefSegmentId(backward.id)))
  )
    return steeredLive;
  if (backward !== undefined) return backward;
  if (forward !== undefined && !(forward.kind === 'robot' && forward.report !== undefined))
    return forward;
  return questionInTurn(rows, from);
}

export function foldTaskCards(rows: readonly GroupedRow[]): FoldedTaskCards {
  const kept: GroupedRow[] = [];
  const started = new Map<GroupedRow['item'], string[]>();
  rows.forEach((row, n) => {
    if (row.item.kind === 'task-card') {
      const owner = ownerOf(rows, n, row.item.todoId);
      if (owner !== undefined) {
        started.set(owner, [...(started.get(owner) ?? []), row.item.todoId]);
      } else {
        kept.push(row);
      }
      return;
    }
    kept.push(row);
  });
  return {
    rows: kept,
    startedBy: new Map([...started].map(([reply, ids]) => [reply, stableList(reply, ids)])),
  };
}

const placedReports = new WeakMap<object, readonly string[]>();

export function placeReportCards(
  rows: readonly GroupedRow[],
  startedBy: ReadonlyMap<GroupedRow['item'], readonly string[]>,
  glances: ReadonlyMap<string, TodoGlance>,
  seen: Set<string>,
): ReadonlyMap<GroupedRow['item'], readonly string[]> {
  const deliveredIn = (item: GroupedRow['item']) =>
    item.kind === 'robot' &&
    item.report !== undefined &&
    glances.get(item.report.todoId)?.buildId === item.report.buildId
      ? [item.report.todoId]
      : [];
  // A dispatching message owns its todoId for good: live status/phase updates
  // that card in place. A later completion report must not claim an already
  // anchored todoId, which made the card jump from one sent message to another.
  const anchored = new Set<string>();
  const placed = new Map<GroupedRow['item'], readonly string[]>();
  for (const { item } of rows) {
    const started = startedBy.get(item) ?? [];
    for (const id of started) anchored.add(id);
    if (item.kind !== 'robot') continue;
    const delivered = deliveredIn(item).filter((id) => !anchored.has(id));
    const ids = [...new Set([...delivered, ...started])].filter(
      (id) =>
        glances.get(id)?.report === true && glances.get(id)?.internal !== true && !seen.has(id),
    );
    for (const id of ids) seen.add(id);
    if (ids.length === 0) continue;
    const previous = placedReports.get(item);
    const stable =
      previous !== undefined && previous.join('\n') === ids.join('\n') ? previous : ids;
    placedReports.set(item, stable);
    placed.set(item, stable);
  }
  return placed;
}
