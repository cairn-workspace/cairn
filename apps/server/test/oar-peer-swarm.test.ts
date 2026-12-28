import { describe, expect, test } from 'vitest';
import { gitReceiptHasChanges } from '../src/services/oar/worker-todo-sync-state.js';

describe('oar-peer-swarm gitReceiptHasChanges', () => {
  test('returns true only when receipt carries a commit SHA, non-failure reason, and ahead or files', () => {
    expect(gitReceiptHasChanges(null)).toBe(false);
    expect(
      gitReceiptHasChanges({
        branch: 'cairn/task-1',
        headSha: null,
        ahead: 1,
        files: ['a.ts'],
        pushed: false,
        reason: null,
      }),
    ).toBe(false);
    expect(
      gitReceiptHasChanges({
        branch: 'cairn/task-1',
        headSha: 'a'.repeat(40),
        ahead: 1,
        files: ['a.ts'],
        pushed: false,
        reason: 'no_changes',
      }),
    ).toBe(false);
    expect(
      gitReceiptHasChanges({
        branch: 'cairn/task-1',
        headSha: 'a'.repeat(40),
        ahead: 1,
        files: ['a.ts'],
        pushed: false,
        reason: 'repo_missing',
      }),
    ).toBe(false);
    expect(
      gitReceiptHasChanges({
        branch: 'cairn/task-1',
        headSha: 'a'.repeat(40),
        ahead: 0,
        files: [],
        pushed: false,
        reason: null,
      }),
    ).toBe(false);
    expect(
      gitReceiptHasChanges({
        branch: 'cairn/task-1',
        headSha: 'a'.repeat(40),
        ahead: 1,
        files: [],
        pushed: true,
        reason: null,
      }),
    ).toBe(false);
    expect(
      gitReceiptHasChanges({
        branch: 'cairn/task-1',
        headSha: 'a'.repeat(40),
        ahead: 1,
        files: [],
        pushed: true,
        reason: null,
        detail: 'file list unavailable: git diff failed',
      }),
    ).toBe(true);
    expect(
      gitReceiptHasChanges({
        branch: 'cairn/task-1',
        headSha: 'a'.repeat(40),
        ahead: 0,
        files: ['src/index.ts'],
        pushed: true,
        reason: null,
      }),
    ).toBe(true);
  });
});
