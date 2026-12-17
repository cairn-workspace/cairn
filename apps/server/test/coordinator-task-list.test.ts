import { describe, expect, test } from 'vitest';
import { taskMatchesQuery } from '../src/services/coordinator-task-list.js';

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
