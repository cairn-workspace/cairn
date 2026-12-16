import { IN_PROGRESS_PHASES, isInfoOutput, type ProjectRecord, type TaskShip } from '@cairn/shared';
import type { ChiefStreamItem, TodoRecord } from '../fixtures/records.js';
import { oarSessionIdOfTodo } from '../oar/session-link.js';
import type { GroupedRow } from './thread-activity.js';

export type DeliveryFlowMode = 'unframed' | 'anchor';
export type MergeNavMode = 'panel' | 'inline';

export type ShipProjectMeta = Pick<
  ProjectRecord,
  'id' | 'name' | 'repoKind' | 'baseBranch' | 'shipInstruction'
>;

export type ChiefShipReceiptView =
  | { state: 'ready'; target: string | null; custom: boolean }
  | { state: 'shipping'; target: string | null; custom: boolean }
  | { state: 'shipped'; target: string | null; headSha: string | null }
  | { state: 'pull-request'; prUrl: string; reason: string | null }
  | { state: 'failed'; target: string | null; reason: string | null };

export interface DeliveryTodo {
  id: string;
  projectId: string;
  seqNum: number;
  title: string;
  phase: TodoRecord['phase'];
  phaseAt: number;
  archivedAt?: number | null | undefined;
  output?: TodoRecord['output'] | undefined;
  hasChanges: boolean;
  ship?: TaskShip | null | undefined;
  oarSessionId?: string | null | undefined;
  latestBuildId?: string | null | undefined;
}

export interface ChiefDeliveryShipItem {
  todo: DeliveryTodo;
  sessionId: string;
  projectName: string | null;
  view: ChiefShipReceiptView;
  running: boolean;
  shipAt: number | null;
}

export interface MessageDeliveryBinding {
  anchorTodo: DeliveryTodo | null;
  anchorProjectName: string | null;
  shipItems: readonly ChiefDeliveryShipItem[];
}

export interface PendingMergeItem extends ChiefDeliveryShipItem {
  deliveryMessageId: string | null;
}

export function readDeliveryFlowMode(search: string): DeliveryFlowMode {
  const raw = new URLSearchParams(search).get('deliveryFlow');
  if (raw === 'anchor') return 'anchor';
  return 'unframed';
}

export function readMergeNavMode(search: string): MergeNavMode {
  const raw = new URLSearchParams(search).get('mergeNav');
  if (raw === 'inline') return 'inline';
  return 'panel';
}

function shipViewFromRecord(ship: TaskShip): ChiefShipReceiptView {
  if (ship.state === 'shipping') {
    return { state: 'shipping', target: ship.target ?? null, custom: false };
  }
  if (ship.state === 'failed') {
    return { state: 'failed', target: ship.target ?? null, reason: ship.reason ?? null };
  }
  if (ship.prUrl !== undefined) {
    return { state: 'pull-request', prUrl: ship.prUrl, reason: ship.reason ?? null };
  }
  return { state: 'shipped', target: ship.target ?? null, headSha: ship.headSha ?? null };
}

export function chiefShipReceiptViewOf(
  todo: DeliveryTodo,
  project?: Partial<ShipProjectMeta>,
): ChiefShipReceiptView | null {
  if (todo.archivedAt != null) return null;
  if (todo.phase === 'failed' || todo.phase === 'stopped' || todo.phase === 'closed') return null;
  if (isInfoOutput(todo.output) && todo.ship == null) return null;
  if (
    project?.repoKind !== undefined &&
    project.repoKind !== 'github' &&
    project.repoKind !== 'local'
  ) {
    return null;
  }
  const custom = (project?.shipInstruction ?? '').trim() !== '';
  if (todo.ship != null) {
    if (todo.ship.state === 'shipping') {
      return { state: 'shipping', target: todo.ship.target ?? project?.baseBranch ?? null, custom };
    }
    return shipViewFromRecord(todo.ship);
  }
  if (todo.phase === 'done' && todo.hasChanges && oarSessionIdOfTodo(todo) !== null) {
    return { state: 'ready', target: project?.baseBranch ?? null, custom };
  }
  return null;
}

const TODO_LINK_RE = /\]\(todo:([A-Za-z0-9_-]+)\)/g;
const TASK_SEQ_RE = /(?:^|[^\w/])#(\d+)(?=\b|[^\w])/g;

export function referencedTodoIdsOfRobot(
  item: Extract<ChiefStreamItem, { kind: 'robot' }>,
  todos: readonly DeliveryTodo[],
): string[] {
  const knownById = new Set(todos.map((todo) => todo.id));
  const seqToId = new Map<number, string>();
  for (const todo of todos) seqToId.set(todo.seqNum, todo.id);
  const found: string[] = [];
  const push = (id: string | undefined) => {
    if (id !== undefined && knownById.has(id) && !found.includes(id)) found.push(id);
  };
  push(item.report?.todoId);
  if (item.markdown !== undefined) {
    for (const match of item.markdown.matchAll(TODO_LINK_RE)) {
      push(match[1]);
    }
    for (const match of item.markdown.matchAll(TASK_SEQ_RE)) {
      const seq = Number(match[1]);
      if (Number.isFinite(seq)) push(seqToId.get(seq));
    }
  }
  for (const line of item.paragraphs ?? []) {
    for (const seg of line) {
      if (seg.todo !== undefined) push(seqToId.get(seg.todo));
    }
  }
  for (const line of item.bullets ?? []) {
    for (const seg of line) {
      if (seg.todo !== undefined) push(seqToId.get(seg.todo));
    }
  }
  return found;
}

function isRunningTodo(todo: DeliveryTodo): boolean {
  return (IN_PROGRESS_PHASES as readonly string[]).includes(todo.phase);
}

export function buildDeliveryBindings(
  rows: readonly GroupedRow[],
  startedBy: ReadonlyMap<GroupedRow['item'], readonly string[]>,
  todos: readonly DeliveryTodo[],
  projectsById: ReadonlyMap<string, Partial<ShipProjectMeta>>,
): {
  byItem: ReadonlyMap<GroupedRow['item'], MessageDeliveryBinding>;
  deliveryMessageByTodoId: ReadonlyMap<string, string>;
} {
  const todoById = new Map(todos.map((todo) => [todo.id, todo]));
  const latestDeliveryRowByTodoId = new Map<string, Extract<ChiefStreamItem, { kind: 'robot' }>>();

  for (const { item } of rows) {
    if (item.kind !== 'robot') continue;
    const refs = referencedTodoIdsOfRobot(item, todos);
    if (refs.length === 0) continue;
    const started = new Set(startedBy.get(item) ?? []);
    for (const todoId of refs) {
      const todo = todoById.get(todoId);
      if (todo === undefined) continue;
      const isDispatchOnly = started.has(todoId) && item.report?.todoId !== todoId;
      if (isDispatchOnly) continue;
      latestDeliveryRowByTodoId.set(todoId, item);
    }
  }

  for (const { item } of rows) {
    if (item.kind !== 'robot') continue;
    for (const todoId of startedBy.get(item) ?? []) {
      if (latestDeliveryRowByTodoId.has(todoId)) continue;
      const todo = todoById.get(todoId);
      if (todo === undefined) continue;
      if (chiefShipReceiptViewOf(todo, projectsById.get(todo.projectId)) !== null) {
        latestDeliveryRowByTodoId.set(todoId, item);
      }
    }
  }

  const byItem = new Map<GroupedRow['item'], MessageDeliveryBinding>();
  const deliveryMessageByTodoId = new Map<string, string>();

  for (const [todoId, targetRow] of latestDeliveryRowByTodoId) {
    const todo = todoById.get(todoId);
    if (todo === undefined) continue;
    if (targetRow.id !== undefined) {
      deliveryMessageByTodoId.set(todoId, targetRow.id);
    }
    const project = projectsById.get(todo.projectId);
    const view = chiefShipReceiptViewOf(todo, project);
    const sessionId = oarSessionIdOfTodo(todo);
    const prev = byItem.get(targetRow) ?? {
      anchorTodo: null,
      anchorProjectName: null,
      shipItems: [],
    };
    const anchorTodo = prev.anchorTodo ?? todo;
    const anchorProjectName = prev.anchorProjectName ?? project?.name ?? null;
    if (view !== null && sessionId !== null) {
      const shipItem: ChiefDeliveryShipItem = {
        todo,
        sessionId,
        projectName: project?.name ?? null,
        view,
        running: isRunningTodo(todo),
        shipAt: todo.ship?.at ?? null,
      };
      byItem.set(targetRow, {
        anchorTodo,
        anchorProjectName,
        shipItems: [...prev.shipItems, shipItem],
      });
    } else if (prev.anchorTodo === null) {
      byItem.set(targetRow, {
        anchorTodo,
        anchorProjectName,
        shipItems: prev.shipItems,
      });
    }
  }

  for (const { item } of rows) {
    if (item.kind !== 'robot' || byItem.has(item)) continue;
    const refs = referencedTodoIdsOfRobot(item, todos);
    const first = refs.map((id) => todoById.get(id)).find((todo) => todo !== undefined) ?? null;
    if (first !== null && !(startedBy.get(item) ?? []).includes(first.id)) {
      byItem.set(item, {
        anchorTodo: first,
        anchorProjectName: projectsById.get(first.projectId)?.name ?? null,
        shipItems: [],
      });
    }
  }

  return { byItem, deliveryMessageByTodoId };
}

export function deliveryMessageMapFromStream(
  stream: readonly ChiefStreamItem[],
  todos: readonly DeliveryTodo[],
): Map<string, string> {
  const map = new Map<string, string>();
  const todoIds = new Set(todos.map((todo) => todo.id));
  for (const item of stream) {
    if (item.kind !== 'robot' || item.id === undefined) continue;
    for (const id of referencedTodoIdsOfRobot(item, todos)) {
      if (todoIds.has(id)) map.set(id, item.id);
    }
  }
  return map;
}

export function collectPendingMergeItems(
  todos: readonly DeliveryTodo[],
  projectsById: ReadonlyMap<string, Partial<ShipProjectMeta>>,
  deliveryMessageByTodoId: ReadonlyMap<string, string>,
): PendingMergeItem[] {
  const out: PendingMergeItem[] = [];
  for (const todo of todos) {
    const project = projectsById.get(todo.projectId);
    const view = chiefShipReceiptViewOf(todo, project);
    const sessionId = oarSessionIdOfTodo(todo);
    if (view === null || sessionId === null) continue;
    if (view.state !== 'ready' && view.state !== 'shipping' && view.state !== 'failed') continue;
    out.push({
      todo,
      sessionId,
      projectName: project?.name ?? null,
      view,
      running: isRunningTodo(todo),
      shipAt: todo.ship?.at ?? null,
      deliveryMessageId: deliveryMessageByTodoId.get(todo.id) ?? null,
    });
  }
  return out.sort((a, b) => b.todo.phaseAt - a.todo.phaseAt);
}

const listeners = new Set<() => void>();
const fixtureShips = new Map<string, TaskShip>();
let fixtureShipVersion = 0;

function emitFixtureShipChange(): void {
  fixtureShipVersion += 1;
  for (const listener of listeners) listener();
}

export const fixtureShipStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot(): number {
    return fixtureShipVersion;
  },
  apply<T extends DeliveryTodo>(todos: readonly T[]): T[] {
    if (fixtureShips.size === 0) return todos as T[];
    return todos.map((todo) => {
      const override = fixtureShips.get(todo.id);
      return override === undefined ? todo : { ...todo, ship: override };
    });
  },
  trigger(todoId: string, target: string | null): void {
    const branch = target ?? 'main';
    const startedAt = Date.now();
    fixtureShips.set(todoId, { state: 'shipping', target: branch, at: startedAt });
    emitFixtureShipChange();
    window.setTimeout(() => {
      const hashTail = Array.from(todoId)
        .map((ch) => ch.charCodeAt(0).toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 12);
      const headSha = `8d41c0e${hashTail}00000000000000000000000000000000`.slice(0, 40);
      fixtureShips.set(todoId, {
        state: 'shipped',
        target: branch,
        headSha,
        at: Date.now(),
      });
      emitFixtureShipChange();
    }, 450);
  },
  reset(): void {
    if (fixtureShips.size === 0) return;
    fixtureShips.clear();
    emitFixtureShipChange();
  },
};
