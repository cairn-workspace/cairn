import type { ChiefThread } from '@cairn/shared';
import { computed } from 'nsh';
import { activityLabel, activityStore } from '../../../web/src/api/activity.js';
import { liveTextStore } from '../../../web/src/api/live-thinking.js';
import { mapChief } from '../../../web/src/api/mappers.js';
import { isArchivedProject } from '../../../web/src/board/archived-project.js';
import {
  projectStatuses,
  sidebarProjects,
  waitingProjectIds,
} from '../../../web/src/board/sidebar-projects.js';
import { needsYouBadge } from '../../../web/src/board/tasks-sections.js';
import {
  appendOptimisticChiefStream,
  applyOptimisticChiefSend,
} from '../../../web/src/chief/chief-live-stream.js';
import { globalCoordinatorThread } from '../../../web/src/chief/coordinator-load.js';
import { keepSentKeys, unlandedItems } from '../../../web/src/chief/outbox.js';
import { awaitingStream } from '../../../web/src/chief/question-lifecycle.js';
import { layoutStream, workingRowLast } from '../../../web/src/chief/stream-layout.js';
import type { ChiefContent, ChiefStreamItem } from '../../../web/src/fixtures/records.js';
import { route } from '../shell/state.js';
import { type Place, placeOf } from './place.js';
import {
  chiefEnvFor,
  connection,
  liveTick,
  messagesOf,
  outbox,
  outboxTick,
  projects,
  sendInFlight,
  tasksView,
  threads,
} from './store.js';

export const place = computed<Place | null>(() => placeOf(route()));

export const globalThread = computed<ChiefThread | null>(() =>
  globalCoordinatorThread(threads() ?? []),
);

export const activeThread = computed<ChiefThread | null>(() => {
  const at = place();
  const list = threads();
  if (at === null || list === null) return null;
  if (at.kind === 'main') return globalThread();
  return (
    list.find((thread) => thread.projectId === at.projectId && thread.archived !== true) ?? null
  );
});

export const chiefThreadKey = computed<string | null>(() =>
  place()?.kind === 'channel' ? (activeThread()?.id ?? null) : null,
);

export const knownIds = computed<ReadonlySet<string>>(() => {
  const thread = activeThread();
  return new Set(thread === null ? [] : messagesOf(thread.id).rows.map((row) => row.id));
});

export const hasLiveText = computed<boolean>(() => {
  liveTick();
  const thread = activeThread();
  if (thread === null) return false;
  return (
    liveTextStore.preSteerUserIds(thread.id).size === 0 &&
    liveTextStore.getVisible(thread.id, knownIds() as Set<string>) !== ''
  );
});

export interface DisplayRow {
  key: string;
  item: ChiefStreamItem;
  joinsPrev: boolean;
  joinsNext: boolean;
  divider: number | null;
  started: readonly string[];
}

export interface Transcript {
  state: 'loading' | 'ready' | 'empty' | 'error';
  threadId: string | null;
  rows: DisplayRow[];
  chief: ChiefContent | null;
  hasEarlier: boolean;
  loadingEarlier: boolean;
}

const EMPTY_STARTED: readonly string[] = [];

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka)
    if (!same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  return true;
}

function shareRows(prev: readonly DisplayRow[] | undefined, next: DisplayRow[]): DisplayRow[] {
  if (prev === undefined || prev.length === 0) return next;
  const byKey = new Map(prev.map((row) => [row.key, row]));
  let changed = prev.length !== next.length;
  const out = next.map((row, n) => {
    const old = byKey.get(row.key);
    const kept =
      old !== undefined &&
      old.joinsPrev === row.joinsPrev &&
      old.joinsNext === row.joinsNext &&
      old.divider === row.divider &&
      same(old.started, row.started) &&
      same(old.item, row.item)
        ? old
        : row;
    if (kept !== prev[n]) changed = true;
    return kept;
  });
  return changed ? out : (prev as DisplayRow[]);
}

export const transcript = computed<Transcript>((prev?: Transcript) => {
  const thread = activeThread();
  const list = threads();
  const at = place();
  if (at === null) return emptyTranscript('loading');
  if (list === null) return emptyTranscript('loading');
  if (thread === null) return emptyTranscript(at.kind === 'main' ? 'empty' : 'loading');
  const env = chiefEnvFor(chiefThreadKey());
  const messages = messagesOf(thread.id);
  if (env === null || !messages.loaded) return emptyTranscript('loading', thread.id);
  outboxTick();
  const known = knownIds() as Set<string>;
  const knownClientIds = new Map<string, string>();
  for (const row of messages.rows)
    if (row.role === 'user' && row.clientMessageId != null)
      knownClientIds.set(row.clientMessageId, row.id);
  const mapped = mapChief(env, {
    threads: list,
    activeThreadId: thread.id,
    messages: messages.rows,
    liveThinking: '',
    activity: null,
    hasEarlier: messages.cursor !== null,
  });
  const live = connection() === 'live';
  const unlanded = unlandedItems(
    outbox.entries(),
    thread.id,
    known,
    globalThread()?.id ?? null,
    at.kind === 'channel' ? at.projectId : null,
    knownClientIds,
  );
  const bound = mapped.bound !== false;
  const hasOutage = mapped.outage != null;
  const existing = keepSentKeys(mapped.stream ?? [], outbox);
  const blocked =
    mapped.waitingRerun === true ||
    mapped.waitingTurn !== undefined ||
    existing.some(
      (item) =>
        item.kind === 'streaming' && (item.blocked === true || item.queueWait !== undefined),
    );
  const inFlight = sendInFlight() !== null;
  const stream = appendOptimisticChiefStream(existing, unlanded, {
    connected: live,
    bound,
    hasOutage,
    sendInFlight: inFlight,
    blocked,
  });
  const chief = applyOptimisticChiefSend(mapped, stream, {
    connected: live,
    bound,
    hasOutage,
    sendInFlight: inFlight,
    unlanded,
  });
  const base = chief.stream ?? [];
  const streamingAlready = base.some(
    (item) => item.kind === 'streaming' && item.blocked !== true && item.queueWait === undefined,
  );
  const withLive =
    hasLiveText() && !streamingAlready
      ? [...base, { kind: 'streaming' as const, label: '正在回复…' }]
      : base;
  const rows = awaitingStream(workingRowLast(withLive))
    .map((item, i) => ({ item, i }))
    .filter(
      ({ item }) => item.kind !== 'user' || (item.pending !== 'held' && item.pending !== 'queued'),
    );
  const layout = layoutStream(rows, null, null, null, 'replies', null);
  const display: DisplayRow[] = layout.grouped.map(({ item }, n) => ({
    key: String(layout.keys[n]),
    item: item as ChiefStreamItem,
    joinsPrev: layout.runs[n]?.joinsPrev === true,
    joinsNext: layout.runs[n]?.joinsNext === true,
    divider: layout.dividers[n] ?? null,
    started: layout.started.get(item) ?? EMPTY_STARTED,
  }));
  return {
    state: display.length === 0 ? ('empty' as const) : ('ready' as const),
    threadId: thread.id,
    rows: shareRows(prev?.threadId === thread.id ? prev.rows : undefined, display),
    chief,
    hasEarlier: messages.cursor !== null,
    loadingEarlier: messages.loadingOlder,
  };
});

function emptyTranscript(state: Transcript['state'], threadId: string | null = null): Transcript {
  return { state, threadId, rows: [], chief: null, hasEarlier: false, loadingEarlier: false };
}

export const running = computed<boolean>(() => transcript().chief?.running === true);

export const activityText = computed<string | null>(() => {
  liveTick();
  const thread = activeThread();
  if (thread === null) return null;
  const activity = activityStore.get(thread.id);
  return activity === null ? null : activityLabel(activity).label;
});

export interface SidebarProject {
  id: string;
  name: string;
  icon: string | null;
  group: string | null;
  archivedAt: number | null;
}

export const sidebarModel = computed(() => {
  const rows: SidebarProject[] = (projects() ?? []).map((project) => ({
    id: project.id,
    name: project.name,
    icon: project.icon ?? null,
    group: project.group ?? null,
    archivedAt: project.archivedAt ?? null,
  }));
  const view = tasksView();
  const active = sidebarProjects(rows, 'active');
  const archived = rows.filter(isArchivedProject);
  return {
    ungrouped: active.ungrouped,
    groups: active.groups,
    archived,
    waiting: waitingProjectIds(view),
    running: new Set(
      [...projectStatuses(view)]
        .filter(([, status]) => status.kind === 'working')
        .map(([id]) => id),
    ),
    needsYou: needsYouBadge(view.entries, view.questions),
  };
});
