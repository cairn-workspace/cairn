import { type RefObject, useCallback, useLayoutEffect, useRef } from 'react';

export interface ArchiveFocusProject {
  id: string;
  archivedAt?: number | null | undefined;
}

export interface PendingArchiveFocus {
  kind: 'archive' | 'unarchive';
  projectId: string;
  fallbackIds: readonly string[];
}

export function buildNeighborOrder(ids: readonly string[], targetId: string): string[] {
  const index = ids.indexOf(targetId);
  if (index === -1) return ids.filter((id) => id !== targetId);
  const result: string[] = [];
  const next = ids[index + 1];
  const prev = ids[index - 1];
  if (next !== undefined) result.push(next);
  if (prev !== undefined) result.push(prev);
  for (let i = index + 2; i < ids.length; i += 1) {
    const id = ids[i];
    if (id !== undefined) result.push(id);
  }
  for (let i = index - 2; i >= 0; i -= 1) {
    const id = ids[i];
    if (id !== undefined) result.push(id);
  }
  return result;
}

export function captureArchiveFocusIntent(
  kind: 'archive' | 'unarchive',
  projectId: string,
  orderedIds: readonly string[],
): PendingArchiveFocus {
  return {
    kind,
    projectId,
    fallbackIds: buildNeighborOrder(orderedIds, projectId),
  };
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function queryFirst(root: HTMLElement | null, selector: string): HTMLElement | null {
  if (root === null) return null;
  if (typeof root.querySelector === 'function') {
    return root.querySelector<HTMLElement>(selector);
  }
  return (root.querySelectorAll<HTMLElement>(selector)[0] as HTMLElement | undefined) ?? null;
}

function findActiveProjectRow(nav: HTMLElement | null, projectId: string): HTMLElement | null {
  const wrapper = queryFirst(nav, `[data-sidebar-project-id="${escapeAttrValue(projectId)}"]`);
  return queryFirst(wrapper, '[data-slot="sidebar-project-row"]');
}

function findUnarchiveButton(nav: HTMLElement | null, projectId: string): HTMLElement | null {
  return queryFirst(nav, `[data-testid="sidebar-unarchive-${escapeAttrValue(projectId)}"]`);
}

export function isFocusDropped(doc: Document): boolean {
  const active = doc.activeElement;
  if (active === null || active === doc.body || active === doc.documentElement) return true;
  return active.isConnected === false;
}

export function resolveArchiveFocusTarget(
  sidebar: HTMLElement | null,
  nav: HTMLElement | null,
  intent: PendingArchiveFocus,
): HTMLElement | null {
  if (intent.kind === 'archive') {
    for (const id of intent.fallbackIds) {
      const target = findActiveProjectRow(nav, id);
      if (target !== null) return target;
    }
    return (
      queryFirst(nav, '[data-testid="sidebar-archived-toggle"]') ??
      queryFirst(sidebar, '[data-testid="sidebar-new-top"]') ??
      queryFirst(nav, '[data-slot="sidebar-project-row"]')
    );
  }
  for (const id of intent.fallbackIds) {
    const target = findUnarchiveButton(nav, id);
    if (target !== null) return target;
  }
  return (
    findActiveProjectRow(nav, intent.projectId) ??
    queryFirst(nav, '[data-testid="sidebar-archived-toggle"]') ??
    queryFirst(sidebar, '[data-testid="sidebar-new-top"]')
  );
}

export function useSidebarArchiveFocus(
  sidebarRef: RefObject<HTMLElement | null>,
  navRef: RefObject<HTMLElement | null>,
  allProjects: readonly ArchiveFocusProject[],
  collapsed: boolean,
): (kind: 'archive' | 'unarchive', projectId: string, orderedIds: readonly string[]) => void {
  const pendingRef = useRef<PendingArchiveFocus | null>(null);

  const recordIntent = useCallback(
    (kind: 'archive' | 'unarchive', projectId: string, orderedIds: readonly string[]) => {
      pendingRef.current = captureArchiveFocusIntent(kind, projectId, orderedIds);
    },
    [],
  );

  useLayoutEffect(() => {
    const pending = pendingRef.current;
    if (pending === null) return;
    const row = allProjects.find((item) => item.id === pending.projectId);
    const isArchived = row !== undefined && row.archivedAt != null;
    if (pending.kind === 'archive' && row !== undefined && !isArchived) return;
    if (pending.kind === 'unarchive' && isArchived) return;
    pendingRef.current = null;

    const restore = () => {
      if (typeof document === 'undefined' || !isFocusDropped(document)) return;
      resolveArchiveFocusTarget(sidebarRef.current, navRef.current, pending)?.focus();
    };
    restore();
    if (typeof requestAnimationFrame !== 'function') return;
    const frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  }, [allProjects, collapsed, navRef, sidebarRef]);

  return recordIntent;
}
