import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIDEBAR_GROUP,
  isDoubleClickPress,
  listMoveTargetGroups,
  nextNewGroupName,
  normalizeInlineRename,
  planGroupDissolve,
  planGroupRename,
} from '../src/ui-tokens/sidebar-groups.js';

describe('sidebar-groups', () => {
  it('normalizes inline rename input and rejects empty or unchanged names', () => {
    expect(normalizeInlineRename('  Alpha  ', 'Beta')).toBe('Alpha');
    expect(normalizeInlineRename('   ', 'Beta')).toBeNull();
    expect(normalizeInlineRename('Beta', 'Beta')).toBeNull();
    expect(normalizeInlineRename('  Beta  ', 'Beta')).toBeNull();
  });

  it('picks a non-colliding default name when creating a new group', () => {
    expect(nextNewGroupName([DEFAULT_SIDEBAR_GROUP])).toBe('新分组');
    expect(nextNewGroupName([DEFAULT_SIDEBAR_GROUP, '新分组'])).toBe('新分组 2');
    expect(nextNewGroupName([DEFAULT_SIDEBAR_GROUP, '新分组', '新分组 2', '工作'])).toBe(
      '新分组 3',
    );
  });

  it('plans group rename across all projects in the group and protects the default group', () => {
    const projects = [
      { id: 'p1', group: '工作' },
      { id: 'p2', group: '工作' },
      { id: 'p3', group: null },
      { id: 'p4', group: '生活' },
    ];
    expect(planGroupRename(projects, DEFAULT_SIDEBAR_GROUP, '新名')).toBeNull();
    expect(planGroupRename(projects, '工作', DEFAULT_SIDEBAR_GROUP)).toBeNull();
    expect(planGroupRename(projects, '工作', '  ')).toBeNull();
    expect(planGroupRename(projects, '工作', '工作')).toBeNull();
    expect(planGroupRename(projects, '不存在', '研发')).toBeNull();
    expect(planGroupRename(projects, '工作', '  研发  ')).toEqual({
      oldGroup: '工作',
      nextGroup: '研发',
      projectIds: ['p1', 'p2'],
    });
  });

  it('plans group dissolve by moving its projects back to the default group without deleting them', () => {
    const projects = [
      { id: 'p1', group: '工作' },
      { id: 'p2', group: '工作' },
      { id: 'p3', group: null },
    ];
    expect(planGroupDissolve(projects, DEFAULT_SIDEBAR_GROUP)).toBeNull();
    expect(planGroupDissolve(projects, '不存在')).toBeNull();
    expect(planGroupDissolve(projects, '工作')).toEqual({
      groupName: '工作',
      projectIds: ['p1', 'p2'],
    });
  });

  it('lists move target groups with default first and marks the current group', () => {
    expect(listMoveTargetGroups(['生活', DEFAULT_SIDEBAR_GROUP, '工作'], '工作')).toEqual([
      { name: DEFAULT_SIDEBAR_GROUP, current: false },
      { name: '工作', current: true },
      { name: '生活', current: false },
    ]);
    expect(listMoveTargetGroups(['工作'], DEFAULT_SIDEBAR_GROUP)).toEqual([
      { name: DEFAULT_SIDEBAR_GROUP, current: true },
      { name: '工作', current: false },
    ]);
  });

  it('detects double click from clickCount or timed consecutive clicks', () => {
    expect(isDoubleClickPress(2, 1000, 0)).toBe(true);
    expect(isDoubleClickPress(1, 1200, 1000)).toBe(true);
    expect(isDoubleClickPress(1, 1600, 1000)).toBe(false);
    expect(isDoubleClickPress(0, 1100, 1000)).toBe(false);
  });
});
