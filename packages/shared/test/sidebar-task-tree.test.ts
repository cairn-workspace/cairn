import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isCompletedSidebarTodo,
  partitionSidebarTodos,
  resolveCompletedExpanded,
} from '../src/sidebar-task-tree.js';

describe('sidebar-task-tree', () => {
  it('classifies done and resolved tasks as completed and keeps active tasks visible', () => {
    expect(isCompletedSidebarTodo({ section: 'resolved', phase: 'done' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: 'done', phase: 'done' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: '', phase: 'completed' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: '', phase: 'merged' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: 'working', phase: 'building' })).toBe(false);
    expect(isCompletedSidebarTodo({ section: 'needs_input', phase: 'waiting' })).toBe(false);
    expect(isCompletedSidebarTodo({ section: 'failed', phase: 'error' })).toBe(false);
    expect(isCompletedSidebarTodo({ section: 'up_next', phase: 'queued' })).toBe(false);
  });

  it('partitions active and completed tasks preserving recency order', () => {
    const todos = [
      { id: 'w1', section: 'working', phase: 'building' },
      { id: 'd1', section: 'resolved', phase: 'done' },
      { id: 'n1', section: 'needs_input', phase: 'waiting' },
      { id: 'd2', section: 'done', phase: 'done' },
    ];
    const parts = partitionSidebarTodos(todos);
    expect(parts.active.map((t) => t.id)).toEqual(['w1', 'n1']);
    expect(parts.completed.map((t) => t.id)).toEqual(['d1', 'd2']);
  });

  it('collapses completed group by default and hides when zero completed tasks exist', () => {
    expect(
      resolveCompletedExpanded({
        completedIds: ['d1', 'd2'],
        activeTodoId: 'w1',
        manual: null,
      }),
    ).toBe(false);
    expect(
      resolveCompletedExpanded({
        completedIds: [],
        activeTodoId: 'd1',
        manual: { activeId: 'd1', expanded: true },
      }),
    ).toBe(false);
  });

  it('auto-expands when the selected task is completed and respects manual toggles', () => {
    expect(
      resolveCompletedExpanded({
        completedIds: ['d1', 'd2'],
        activeTodoId: 'd1',
        manual: null,
      }),
    ).toBe(true);
    expect(
      resolveCompletedExpanded({
        completedIds: ['d1', 'd2'],
        activeTodoId: 'd1',
        manual: { activeId: 'd1', expanded: false },
      }),
    ).toBe(false);
    expect(
      resolveCompletedExpanded({
        completedIds: ['d1', 'd2'],
        activeTodoId: 'd2',
        manual: { activeId: 'd1', expanded: false },
      }),
    ).toBe(true);
    expect(
      resolveCompletedExpanded({
        completedIds: ['d1', 'd2'],
        activeTodoId: 'w1',
        manual: { activeId: 'w1', expanded: true },
      }),
    ).toBe(true);
  });

  it('updates completed count immediately when a completed task is archived', () => {
    const before = [
      { id: 'w1', section: 'working', phase: 'building', archivedAt: null as string | null },
      { id: 'd1', section: 'resolved', phase: 'done', archivedAt: null as string | null },
      { id: 'd2', section: 'resolved', phase: 'done', archivedAt: null as string | null },
    ];
    const activeBefore = before.filter((t) => !t.archivedAt);
    expect(partitionSidebarTodos(activeBefore).completed).toHaveLength(2);

    const after = before.map((t) =>
      t.id === 'd1' ? { ...t, archivedAt: '2026-12-28T08:00:00Z' } : t,
    );
    const activeAfter = after.filter((t) => !t.archivedAt);
    expect(partitionSidebarTodos(activeAfter).completed.map((t) => t.id)).toEqual(['d2']);
  });

  it('shares one SidebarTaskTree component across Sidebar, SidebarProjectsSection, and PhoneDrawer', () => {
    const root = resolve(import.meta.dirname, '../../..');
    for (const rel of [
      'apps/nsh/src/components/Sidebar.tsx',
      'apps/nsh/src/components/SidebarProjectsSection.tsx',
      'apps/nsh/src/mobile/PhoneDrawer.tsx',
    ]) {
      const src = readFileSync(resolve(root, rel), 'utf8');
      expect(src, `${rel} must use shared SidebarTaskTree`).toContain('SidebarTaskTree');
    }
  });
});
