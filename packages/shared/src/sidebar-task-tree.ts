export interface SidebarTaskCandidate {
  section?: string | null;
  phase?: string | null;
}

export interface CompletedToggleManualState {
  activeId: string | null;
  expanded: boolean;
}

export function isCompletedSidebarTodo(todo: SidebarTaskCandidate): boolean {
  const section = (todo.section ?? '').trim().toLowerCase();
  if (section) {
    return section === 'resolved' || section === 'done';
  }
  const phase = (todo.phase ?? '').trim().toLowerCase();
  return (
    phase.includes('done') ||
    phase.includes('complete') ||
    phase.includes('merged') ||
    phase.includes('landed')
  );
}

export function partitionSidebarTodos<T extends SidebarTaskCandidate>(
  todos: readonly T[],
): { active: T[]; completed: T[] } {
  const active: T[] = [];
  const completed: T[] = [];
  for (const todo of todos) {
    if (isCompletedSidebarTodo(todo)) {
      completed.push(todo);
    } else {
      active.push(todo);
    }
  }
  return { active, completed };
}

export function resolveCompletedExpanded(input: {
  completedIds: readonly string[];
  activeTodoId: string | null | undefined;
  manual: CompletedToggleManualState | null;
}): boolean {
  if (input.completedIds.length === 0) return false;
  const activeId = input.activeTodoId ?? null;
  const hasSelectedCompleted = Boolean(activeId && input.completedIds.includes(activeId));
  if (input.manual) {
    if (hasSelectedCompleted && input.manual.activeId !== activeId) {
      return true;
    }
    return input.manual.expanded;
  }
  return hasSelectedCompleted;
}
