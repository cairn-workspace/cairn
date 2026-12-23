import {
  IN_PROGRESS_PHASES,
  isChiefConversationId,
  isWaitingPhase,
  type ParsedSearchQuery,
  parseSearchQuery,
  type SearchResponse,
  SSE_EVENT_TYPES,
  type TodoRecord,
} from '@cairn/shared';
import type { QueryKey } from '@tanstack/react-query';

export type StreamQueryEvent =
  | { type: 'todo'; teamId: string; doc: TodoRecord; previous?: TodoRecord | undefined }
  | {
      type: 'notification' | 'computer.state' | 'chief.updated' | 'account_sync';
      teamId: string;
    }
  | { type: 'machine_presence'; teamId: string; facets?: readonly string[] }
  | { type: 'project.updated'; teamId: string; projectId: string }
  | { type: 'todo.deleted'; teamId: string; todoId: string }
  | {
      type: 'message';
      teamId: string;
      conversationId: string;
      targetId: string;
      deliveredFromId?: string | undefined;
      todoId?: string | undefined;
    }
  | {
      type: 'step';
      teamId: string;
      conversationId: string;
      todoId?: string | undefined;
      status: string;
    }
  | { type: 'reconnect' }
  | { type: 'reconcile'; teamId: string };

export type QueryEffect = 'cancel' | 'stale' | 'ignore';

const reconciled = new Set([
  'account-syncs',
  'artifacts',
  'projects',
  'todos',
  'todo',
  'tasks',
  'schedules',
  'notifications',
  'chiefThreads',
  'chief',
  'chiefThread',
  'machines',
  'messages',
  'usage',
  'design',
  'artifact-notes',
  'search',
  'model-routing',
  'frequent-models',
]);

function containsLike(title: string, word: string): boolean {
  const fold = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return fold(title).includes(fold(word));
}

function searchMembership(
  term: string,
  parsed: ParsedSearchQuery,
  todo: TodoRecord,
): boolean | undefined {
  if (parsed.filters.length === 0) return containsLike(todo.title, term);
  if (parsed.words.some(({ text, negated }) => containsLike(todo.title, text) === negated))
    return false;

  const positive = new Map<string, (boolean | undefined)[]>();
  let uncertain = false;
  for (const { key, condition, negated, value } of parsed.filters) {
    if (condition === null) {
      if (!negated) return false;
      continue;
    }
    let matches: boolean | undefined;
    switch (condition.key) {
      case 'is':
        switch (condition.state) {
          case 'waiting':
            matches = isWaitingPhase(todo.phase);
            break;
          case 'running':
            matches = IN_PROGRESS_PHASES.some((phase) => phase === todo.phase);
            break;
          case 'done':
            matches = todo.phase === 'done' || todo.phase === 'closed';
            break;
          default:
            matches = todo.phase === condition.state;
        }
        break;
      case 'after':
        if (/^\d{4}-\d{2}-\d{2}$/.test(value)) matches = todo.phaseAt >= condition.sinceMs;
        break;
    }
    if (negated) {
      if (matches === true) return false;
      if (matches === undefined) uncertain = true;
    } else {
      const group = positive.get(key) ?? [];
      group.push(matches);
      positive.set(key, group);
    }
  }
  for (const group of positive.values()) {
    if (group.includes(true)) continue;
    if (!group.includes(undefined)) return false;
    uncertain = true;
  }
  return uncertain ? undefined : true;
}

function searchEffect(
  event: Extract<StreamQueryEvent, { type: 'todo' }>,
  term: unknown,
  data: unknown,
): QueryEffect {
  if (typeof term !== 'string' || term.trim() === '') return 'ignore';
  const parsed = parseSearchQuery(term, 0);
  if (parsed.filters.some(({ condition, negated }) => condition === null && !negated))
    return 'ignore';
  const wasListed = (id: string) =>
    (data as SearchResponse | undefined)?.todos?.some((row) => row.id === id) === true;
  const current = searchMembership(term, parsed, event.doc);
  if (wasListed(event.doc.id) || current === true) return 'cancel';
  if (event.previous === undefined)
    return event.doc.v === 1 && current === false ? 'ignore' : 'stale';
  if (Math.abs(event.doc.v - event.previous.v) > 1) return 'stale';
  const previous = searchMembership(term, parsed, event.previous);
  if (previous === true) return 'cancel';
  return previous === false && current === false ? 'ignore' : 'stale';
}

const PRESENCE_ACCOUNT_OR_RUNTIME_FACETS = new Set(['online', 'accounts', 'runtimes']);
const PRESENCE_COMPUTER_FACETS = new Set(['online', 'desktop']);

function presenceMovesTasks(facets: readonly string[] | undefined): boolean {
  return facets === undefined || facets.length === 0 || facets.includes('online');
}

function machinePresenceEffect(
  kind: unknown,
  id: unknown,
  teamId: string,
  facets: readonly string[] | undefined,
): QueryEffect {
  if (kind === 'oar-session' || kind === 'todo') {
    return presenceMovesTasks(facets) ? 'cancel' : 'ignore';
  }
  if (kind === 'oar-handoff-targets') {
    return facets === undefined ||
      facets.length === 0 ||
      facets.some((facet) => PRESENCE_ACCOUNT_OR_RUNTIME_FACETS.has(facet))
      ? 'cancel'
      : 'ignore';
  }
  if (id !== teamId) return 'ignore';
  if ((kind === 'todos' || kind === 'tasks') && presenceMovesTasks(facets)) return 'cancel';
  if (facets === undefined || facets.length === 0) {
    return kind === 'machines' ||
      kind === 'server-accounts' ||
      kind === 'model-sources' ||
      kind === 'computers' ||
      kind === 'model-routing' ||
      kind === 'chief' ||
      kind === 'chiefThreads'
      ? 'cancel'
      : 'ignore';
  }
  if (kind === 'machines') return 'cancel';
  if (kind === 'computers') {
    return facets.some((facet) => PRESENCE_COMPUTER_FACETS.has(facet)) ? 'cancel' : 'ignore';
  }
  if (kind === 'server-accounts' || kind === 'model-sources' || kind === 'model-routing') {
    return facets.some((facet) => PRESENCE_ACCOUNT_OR_RUNTIME_FACETS.has(facet))
      ? 'cancel'
      : 'ignore';
  }
  if (kind === 'chief' || kind === 'chiefThreads') {
    return facets.includes('online') ? 'cancel' : 'ignore';
  }
  return 'ignore';
}

export function streamEventQueryEffect(
  event: StreamQueryEvent,
  [kind, id]: QueryKey,
  data?: unknown,
): QueryEffect {
  switch (event.type) {
    case 'reconnect':
      return kind === 'bootstrap' ? 'ignore' : 'cancel';
    case 'reconcile':
      return (typeof kind === 'string' && reconciled.has(kind)) ||
        (kind === 'computers' && id === event.teamId)
        ? 'cancel'
        : 'ignore';
    case 'todo': {
      const { doc, previous, teamId } = event;
      if (kind === 'search') return searchEffect(event, id, data);
      if (
        kind === 'messages' ||
        kind === 'oar-session' ||
        kind === 'session-model' ||
        kind === 'oar-handoff-targets'
      ) {
        return typeof id === 'string' &&
          (id === doc.latestBuildId || id === previous?.latestBuildId)
          ? 'cancel'
          : 'ignore';
      }
      return ((kind === 'todos' || kind === 'tasks' || kind === 'artifacts') && id === teamId) ||
        ((kind === 'todo' || kind === 'design' || kind === 'task-model') && id === doc.id) ||
        kind === 'schedules'
        ? 'cancel'
        : 'ignore';
    }
    case 'notification':
      return id === event.teamId &&
        (kind === 'notifications' || kind === 'chiefThreads' || kind === 'chief')
        ? 'cancel'
        : 'ignore';
    case SSE_EVENT_TYPES.machinePresence:
      return machinePresenceEffect(kind, id, event.teamId, event.facets);
    case 'computer.state':
      return kind === 'computers' && id === event.teamId ? 'cancel' : 'ignore';
    case 'account_sync':
      return kind === 'account-syncs' && id === event.teamId ? 'cancel' : 'ignore';
    case 'chief.updated':
      return id === event.teamId &&
        (kind === 'chief' ||
          kind === 'chiefThreads' ||
          kind === 'artifacts' ||
          kind === 'chiefThread' ||
          kind === 'routing-settings')
        ? 'cancel'
        : 'ignore';
    case SSE_EVENT_TYPES.projectUpdated:
      return (id === event.teamId &&
        (kind === 'projects' ||
          kind === 'artifacts' ||
          kind === 'chiefThreads' ||
          kind === 'chief' ||
          kind === 'chiefThread' ||
          kind === 'todos' ||
          kind === 'tasks')) ||
        kind === 'schedules'
        ? 'cancel'
        : 'ignore';
    case SSE_EVENT_TYPES.todoDeleted:
      return ((kind === 'todos' || kind === 'tasks' || kind === 'artifacts') &&
        id === event.teamId) ||
        ((kind === 'todo' || kind === 'design' || kind === 'task-model') && id === event.todoId) ||
        kind === 'schedules' ||
        kind === 'search'
        ? 'cancel'
        : 'ignore';
    case 'message':
      return (kind === 'messages' &&
        (id === event.conversationId ||
          id === event.targetId ||
          (event.deliveredFromId !== undefined && id === event.deliveredFromId))) ||
        ((kind === 'todo' || kind === 'design') &&
          event.todoId !== undefined &&
          id === event.todoId) ||
        ((kind === 'artifact-of' || kind === 'artifact-notes') && event.todoId !== undefined) ||
        (kind === 'tasks' && isChiefConversationId(event.conversationId)) ||
        (kind === 'artifacts' &&
          id === event.teamId &&
          (event.todoId !== undefined || isChiefConversationId(event.conversationId)))
        ? 'cancel'
        : 'ignore';
    case 'step': {
      const terminal = ['done', 'failed', 'stopped'].includes(event.status);
      const chief = isChiefConversationId(event.conversationId);
      return (id === event.conversationId &&
        kind === 'messages' &&
        (terminal || (chief && event.status === 'claimed'))) ||
        ((kind === 'todo' || kind === 'design') &&
          event.todoId !== undefined &&
          id === event.todoId) ||
        ((kind === 'artifact-of' || kind === 'artifact-notes') &&
          terminal &&
          event.todoId !== undefined) ||
        (chief &&
          (kind === 'chiefThreads' ||
            (kind === 'chief' && (terminal || event.status === 'claimed'))))
        ? 'cancel'
        : 'ignore';
    }
  }
}
