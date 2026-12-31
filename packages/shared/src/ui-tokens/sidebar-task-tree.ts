export interface SidebarTaskCandidate {
  section?: string | null;
  phase?: string | null;
  archivedAt?: string | number | null;
}

export interface UpNextToggleManualState {
  activeId: string | null;
  expanded: boolean;
}

export type SidebarActiveGroup = 'failed' | 'needs_input' | 'working' | 'up_next';

export const SIDEBAR_UP_NEXT_COLLAPSE_THRESHOLD = 3;

export function isCompletedSidebarTodo(todo: SidebarTaskCandidate): boolean {
  if (todo.archivedAt != null && todo.archivedAt !== '') return true;
  const section = (todo.section ?? '').trim().toLowerCase();
  if (section) {
    return (
      section === 'resolved' ||
      section === 'done' ||
      section === 'merged' ||
      section === 'closed' ||
      section === 'archived'
    );
  }
  const phase = (todo.phase ?? '').trim().toLowerCase();
  return (
    phase.includes('done') ||
    phase.includes('complete') ||
    phase.includes('merged') ||
    phase.includes('landed') ||
    phase.includes('closed') ||
    phase.includes('archived')
  );
}

export function isArchivedSidebarTodo(todo: SidebarTaskCandidate): boolean {
  if (todo.archivedAt != null && todo.archivedAt !== '') return true;
  const section = (todo.section ?? '').trim().toLowerCase();
  if (section === 'archived' || section === 'closed') return true;
  if (section) return false;
  const phase = (todo.phase ?? '').trim().toLowerCase();
  return phase.includes('archived') || phase.includes('closed');
}

export function isStoppedSidebarTodo(todo: SidebarTaskCandidate): boolean {
  if (isArchivedSidebarTodo(todo)) return false;
  const section = (todo.section ?? '').trim().toLowerCase();
  if (section === 'stopped') return true;
  if (section) return false;
  return (todo.phase ?? '').trim().toLowerCase() === 'stopped';
}

export function isResolvedSidebarTodo(todo: SidebarTaskCandidate): boolean {
  return (
    !isArchivedSidebarTodo(todo) && !isStoppedSidebarTodo(todo) && isCompletedSidebarTodo(todo)
  );
}

export function classifySidebarTodo(
  todo: SidebarTaskCandidate,
): SidebarActiveGroup | 'resolved' | 'stopped' | 'archived' {
  if (isArchivedSidebarTodo(todo)) return 'archived';
  if (isStoppedSidebarTodo(todo)) return 'stopped';
  if (isCompletedSidebarTodo(todo)) return 'resolved';
  const section = (todo.section ?? '').trim().toLowerCase();
  if (section === 'failed') return 'failed';
  if (section === 'needs_input') return 'needs_input';
  if (section === 'working') return 'working';
  if (section === 'up_next') return 'up_next';
  const phase = (todo.phase ?? '').trim().toLowerCase();
  if (phase.includes('wait') || phase.includes('ask') || phase.includes('need'))
    return 'needs_input';
  if (phase.includes('fail') || phase.includes('error')) return 'failed';
  if (
    phase.includes('run') ||
    phase.includes('work') ||
    phase.includes('plan') ||
    phase.includes('build')
  ) {
    return 'working';
  }
  return 'up_next';
}

export function planSidebarTaskTree<T extends SidebarTaskCandidate>(
  todos: readonly T[],
): { primary: T[]; upNext: T[]; foldUpNextByDefault: boolean } {
  const failed: T[] = [];
  const needsInput: T[] = [];
  const working: T[] = [];
  const upNext: T[] = [];
  for (const todo of todos) {
    const group = classifySidebarTodo(todo);
    if (group === 'resolved' || group === 'stopped' || group === 'archived') continue;
    if (group === 'failed') failed.push(todo);
    else if (group === 'needs_input') needsInput.push(todo);
    else if (group === 'working') working.push(todo);
    else upNext.push(todo);
  }
  return {
    primary: [...failed, ...needsInput, ...working],
    upNext,
    foldUpNextByDefault: upNext.length > SIDEBAR_UP_NEXT_COLLAPSE_THRESHOLD,
  };
}

export function resolveUpNextExpanded(input: {
  upNextIds: readonly string[];
  activeTodoId: string | null | undefined;
  manual: UpNextToggleManualState | null;
}): boolean {
  if (input.upNextIds.length === 0) return false;
  if (input.upNextIds.length <= SIDEBAR_UP_NEXT_COLLAPSE_THRESHOLD) return true;
  const activeId = input.activeTodoId ?? null;
  const hasSelectedUpNext = Boolean(activeId && input.upNextIds.includes(activeId));
  if (input.manual) {
    if (hasSelectedUpNext && input.manual.activeId !== activeId) {
      return true;
    }
    return input.manual.expanded;
  }
  return hasSelectedUpNext;
}
