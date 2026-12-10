import { useSyncExternalStore } from 'react';
import { safeLocalStorage, safeSetItem } from '../safe-storage.js';
import type { FixtureSet } from './records.js';

export type FixtureArchiveEdits = ReadonlyMap<string, number | null>;
export type FixtureGroupEdits = ReadonlyMap<string, string | null>;

let edits: FixtureArchiveEdits = new Map();
let groupEdits: FixtureGroupEdits = new Map();
const listeners = new Set<() => void>();
const groupListeners = new Set<() => void>();
const orderListeners = new Set<() => void>();

export const SIDEBAR_PROJECT_ORDER_KEY = 'cairn.sidebar-project-order';

function readStoredOrder(): readonly string[] {
  try {
    const raw = safeLocalStorage()?.getItem(SIDEBAR_PROJECT_ORDER_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
  } catch (error) {
    console.debug('cairn: failed reading sidebar project order', error);
    return [];
  }
}

let cachedOrder: readonly string[] = readStoredOrder();

export function writeSidebarProjectOrder(nextOrder: readonly string[]): void {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of nextOrder) {
    if (id !== '' && !seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  cachedOrder = unique;
  safeSetItem(SIDEBAR_PROJECT_ORDER_KEY, JSON.stringify(unique));
  for (const listener of orderListeners) listener();
}

function subscribeOrder(listener: () => void): () => void {
  orderListeners.add(listener);
  return () => orderListeners.delete(listener);
}

export function useSidebarProjectOrder(): readonly string[] {
  return useSyncExternalStore(
    subscribeOrder,
    () => cachedOrder,
    () => cachedOrder,
  );
}

export function applySidebarProjectOrder<T extends { id: string }>(
  items: readonly T[],
  order: readonly string[],
): T[] {
  if (order.length === 0 || items.length <= 1) return [...items];
  const rank = new Map<string, number>();
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i];
    if (id !== undefined) rank.set(id, i);
  }
  return [...items]
    .map((item, index) => ({ item, index, pos: rank.get(item.id) }))
    .sort((a, b) => {
      if (a.pos !== undefined && b.pos !== undefined) return a.pos - b.pos;
      if (a.pos !== undefined) return -1;
      if (b.pos !== undefined) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}

export function setFixtureProjectArchived(id: string, archivedAt: number | null): void {
  edits = new Map(edits).set(id, archivedAt);
  for (const listener of listeners) listener();
}

export function setFixtureProjectGroup(id: string, group: string | null): void {
  groupEdits = new Map(groupEdits).set(id, group);
  for (const listener of groupListeners) listener();
}

function subscribeGroup(listener: () => void): () => void {
  groupListeners.add(listener);
  return () => groupListeners.delete(listener);
}

export function useFixtureGroupEdits(): FixtureGroupEdits {
  return useSyncExternalStore(
    subscribeGroup,
    () => groupEdits,
    () => groupEdits,
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useFixtureArchiveEdits(): FixtureArchiveEdits {
  return useSyncExternalStore(
    subscribe,
    () => edits,
    () => edits,
  );
}

export interface FixtureProject {
  id: string;
  name: string;
  archivedAt: number | null;
}

export function fixtureProjects(
  fixture: FixtureSet,
  archive: FixtureArchiveEdits,
): FixtureProject[] {
  const archived = fixture.archivedProjects ?? [];
  const listed = [
    ...Object.entries(fixture.projectNames ?? {})
      .filter(([id]) => !archived.some((project) => project.id === id))
      .map(([id, name]) => ({ id, name, archivedAt: null })),
    ...archived.map(({ id, name, archivedAt }) => ({ id, name, archivedAt })),
  ];
  return listed.map((project) =>
    archive.has(project.id) ? { ...project, archivedAt: archive.get(project.id) ?? null } : project,
  );
}
