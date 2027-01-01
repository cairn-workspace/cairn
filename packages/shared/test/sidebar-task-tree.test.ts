import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifySidebarTodo,
  isArchivedSidebarTodo,
  isCompletedSidebarTodo,
  planSidebarTaskTree,
  resolveUpNextExpanded,
  SIDEBAR_UP_NEXT_COLLAPSE_THRESHOLD,
} from '../src/ui-tokens/sidebar-task-tree.js';

describe('sidebar-task-tree', () => {
  it('classifies done, resolved, merged, closed, and archived tasks as excluded from sidebar', () => {
    expect(isCompletedSidebarTodo({ section: 'resolved', phase: 'done' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: 'done', phase: 'done' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: 'archived', phase: 'closed' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: 'closed', phase: 'closed' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: 'merged', phase: 'merged' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: '', phase: 'completed' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: '', phase: 'merged' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: '', phase: 'closed' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: '', phase: 'archived' })).toBe(true);
    expect(
      isCompletedSidebarTodo({ section: 'working', phase: 'building', archivedAt: 1700000000 }),
    ).toBe(true);
    expect(
      isCompletedSidebarTodo({
        section: 'working',
        phase: 'building',
        archivedAt: '2026-12-28T00:00:00Z',
      }),
    ).toBe(true);
    expect(
      isCompletedSidebarTodo({ section: 'working', phase: 'building', archivedAt: null }),
    ).toBe(false);
    expect(isCompletedSidebarTodo({ section: 'needs_input', phase: 'waiting' })).toBe(false);
    expect(isCompletedSidebarTodo({ section: 'failed', phase: 'error' })).toBe(false);
    expect(isCompletedSidebarTodo({ section: 'up_next', phase: 'queued' })).toBe(false);
  });

  it('counts done, stopped and archived as completed, and still knows which one is archived', () => {
    expect(isArchivedSidebarTodo({ section: 'resolved', phase: 'done' })).toBe(false);
    expect(classifySidebarTodo({ section: 'resolved', phase: 'done' })).toBe('completed');
    expect(classifySidebarTodo({ section: '', phase: 'merged' })).toBe('completed');

    expect(
      isArchivedSidebarTodo({ section: 'archived', phase: 'done', archivedAt: 1700000000 }),
    ).toBe(true);
    expect(isCompletedSidebarTodo({ section: 'stopped', phase: 'stopped' })).toBe(true);
    expect(isCompletedSidebarTodo({ section: null, phase: 'stopped' })).toBe(true);
    expect(isArchivedSidebarTodo({ section: 'stopped', phase: 'stopped' })).toBe(false);
    expect(
      classifySidebarTodo({ section: 'working', phase: 'building', archivedAt: 1700000000 }),
    ).toBe('completed');
    expect(classifySidebarTodo({ section: 'closed', phase: 'closed' })).toBe('completed');
    expect(classifySidebarTodo({ section: '', phase: 'closed' })).toBe('completed');
  });

  it('removes completed/archived tasks and orders active groups failed -> needs_input -> working -> up_next', () => {
    const todos = [
      { id: 'u1', section: 'up_next', phase: 'queued' },
      { id: 'w1', section: 'working', phase: 'building' },
      { id: 'd1', section: 'resolved', phase: 'done' },
      { id: 'n1', section: 'needs_input', phase: 'waiting' },
      { id: 'f1', section: 'failed', phase: 'error' },
      { id: 'a1', section: 'working', phase: 'building', archivedAt: 1700000001 },
      { id: 'm1', section: '', phase: 'merged' },
      { id: 'c1', section: '', phase: 'closed' },
      { id: 'w2', section: 'working', phase: 'building' },
      { id: 'u2', section: 'up_next', phase: 'queued' },
    ];
    const plan = planSidebarTaskTree(todos);
    expect(plan.primary.map((t) => t.id)).toEqual(['f1', 'n1', 'w1', 'w2']);
    expect(plan.upNext.map((t) => t.id)).toEqual(['u1', 'u2']);
    expect(plan.foldUpNextByDefault).toBe(false);
  });

  it('folds up_next only when count exceeds threshold (3)', () => {
    expect(SIDEBAR_UP_NEXT_COLLAPSE_THRESHOLD).toBe(3);
    const three = [1, 2, 3].map((n) => ({ id: `u${n}`, section: 'up_next', phase: 'queued' }));
    expect(planSidebarTaskTree(three).foldUpNextByDefault).toBe(false);

    const four = [1, 2, 3, 4].map((n) => ({ id: `u${n}`, section: 'up_next', phase: 'queued' }));
    expect(planSidebarTaskTree(four).foldUpNextByDefault).toBe(true);
  });

  it('auto-expands folded up_next when selected task is in up_next and respects manual toggle', () => {
    const upNextIds = ['u1', 'u2', 'u3', 'u4'];
    expect(resolveUpNextExpanded({ upNextIds, activeTodoId: 'w1', manual: null })).toBe(false);
    expect(resolveUpNextExpanded({ upNextIds, activeTodoId: 'u2', manual: null })).toBe(true);
    expect(
      resolveUpNextExpanded({
        upNextIds,
        activeTodoId: 'u2',
        manual: { activeId: 'u2', expanded: false },
      }),
    ).toBe(false);
    expect(
      resolveUpNextExpanded({
        upNextIds,
        activeTodoId: 'u3',
        manual: { activeId: 'u2', expanded: false },
      }),
    ).toBe(true);
    expect(
      resolveUpNextExpanded({
        upNextIds,
        activeTodoId: 'w1',
        manual: { activeId: 'w1', expanded: true },
      }),
    ).toBe(true);
    expect(
      resolveUpNextExpanded({ upNextIds: ['u1', 'u2', 'u3'], activeTodoId: 'w1', manual: null }),
    ).toBe(true);
  });

  it('shares one SidebarTaskTree component across Sidebar, SidebarProjectsSection, and PhoneDrawer', () => {
    const root = resolve(import.meta.dirname, '../../..');
    for (const rel of [
      'apps/nsh/src/features/shell/Sidebar.tsx',
      'apps/nsh/src/features/shell/SidebarProjectsSection.tsx',
      'apps/nsh/src/features/shell/PhoneDrawer.mobile.tsx',
    ]) {
      const src = readFileSync(resolve(root, rel), 'utf8');
      expect(src, `${rel} must use shared SidebarTaskTree`).toContain('SidebarTaskTree');
    }
  });
});
