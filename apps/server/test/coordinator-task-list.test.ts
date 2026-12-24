import { describe, expect, onTestFinished, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import {
  linkedTaskRefForSession,
  taskMatchesQuery,
} from '../src/services/coordinator/coordinator-task-list.js';
import { ensureResearchProject } from '../src/services/projects/projects.js';
import { bootServer } from './helpers.js';

describe('taskMatchesQuery', () => {
  test('matches a plain substring, case-insensitively, and needs every word', () => {
    expect(taskMatchesQuery('Fix the Login 500', 'login')).toBe(true);
    expect(taskMatchesQuery('Fix the Login 500', 'login 500')).toBe(true);
    expect(taskMatchesQuery('Fix the Login 500', 'login 404')).toBe(false);
  });

  test('does not fuzzy-match Latin words by their letter pairs', () => {
    expect(taskMatchesQuery('ab-cd', 'abcd')).toBe(false);
  });

  test('fuzzy-matches a Chinese phrase of three or more characters by half its character pairs', () => {
    expect(taskMatchesQuery('修复登录页面报错', '登录页报错')).toBe(true);
    expect(taskMatchesQuery('修复登录页面报错', '支付失败了')).toBe(false);
  });

  test('a two-character Chinese word must appear as is', () => {
    expect(taskMatchesQuery('修复登录', '登录')).toBe(true);
    expect(taskMatchesQuery('修复登 录', '登录')).toBe(false);
  });
});

describe('linkedTaskRefForSession', () => {
  test('resolves by explicit todoId first, falls back to sessionId, uses safeTaskLink, and returns null when missing', () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const proj = ensureResearchProject(s.db, s.team.id);
    const now = Date.now();

    s.db
      .insert(todo)
      .values([
        {
          id: 'todo-by-session',
          teamId: s.team.id,
          projectId: proj.id,
          seqNum: 1,
          title: '修复列表分页',
          spec: 'fix pagination',
          phase: 'building',
          phaseAt: now,
          latestBuildId: 'sess-1',
          v: 1,
        },
        {
          id: 'todo-explicit-gh',
          teamId: s.team.id,
          projectId: proj.id,
          seqNum: 42,
          title: 'Untrusted](todo:bad)',
          spec: 'issue body',
          sourceKind: 'github-issue',
          sourceRef: 'github:octo/web#42',
          phase: 'building',
          phaseAt: now,
          latestBuildId: 'sess-2',
          v: 1,
        },
      ])
      .run();

    expect(linkedTaskRefForSession(s.db, s.team.id, 'sess-missing')).toBeNull();
    expect(linkedTaskRefForSession(s.db, s.team.id, 'sess-missing', 'todo-missing')).toBeNull();

    expect(linkedTaskRefForSession(s.db, s.team.id, 'sess-1')).toEqual({
      todoId: 'todo-by-session',
      title: '修复列表分页',
      link: '[修复列表分页](todo:todo-by-session)',
    });

    expect(linkedTaskRefForSession(s.db, s.team.id, 'sess-1', 'todo-explicit-gh')).toEqual({
      todoId: 'todo-explicit-gh',
      title: 'Untrusted](todo:bad)',
      link: '[#42](todo:todo-explicit-gh)',
    });

    expect(linkedTaskRefForSession(s.db, s.team.id, 'sess-1', 'todo-missing')).toEqual({
      todoId: 'todo-by-session',
      title: '修复列表分页',
      link: '[修复列表分页](todo:todo-by-session)',
    });
  });
});
