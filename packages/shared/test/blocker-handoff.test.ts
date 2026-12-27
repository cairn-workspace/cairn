import { describe, expect, test } from 'vitest';
import {
  type BlockerHandoffEntry,
  type BlockerHandoffRecord,
  blockerHandoffSchema,
  claimedStepSchema,
} from '../src/index.js';

const prEntry: BlockerHandoffEntry = {
  todoId: 'todo-a',
  title: '加登录接口',
  phase: 'done',
  delivery: {
    kind: 'pr',
    number: 41,
    url: 'https://github.com/octo/alpha/pull/41',
    title: 'feat: login api',
  },
  changedFiles: ['src/login.ts', 'test/login.test.ts'],
  omittedFiles: 0,
  summary: '已实现 POST /login，返回 token。',
};

const branchEntry: BlockerHandoffEntry = {
  todoId: 'todo-b',
  title: '加会话存储',
  phase: 'done',
  delivery: { kind: 'branch', branch: 'cairn/conv-b', head: 'b'.repeat(40) },
  changedFiles: ['src/session.ts'],
  omittedFiles: 3,
  summary: null,
};

function handoff(...blockers: BlockerHandoffEntry[]): BlockerHandoffRecord {
  return { blockers };
}

describe('H7 wire purely-additive optional fields', () => {
  const base = {
    step: { id: 's', buildId: 'b', kind: 'build', machineId: null, createdAt: 1 },
    conversationId: 'b',
    session: { action: 'new', sessionId: null },
    agent: null,
  };

  test('todo payloads without blockerHandoff (old shape) still parse', () => {
    const parsed = claimedStepSchema.parse({
      ...base,
      todo: { id: 't', seqNum: 1, title: 'x', spec: 'y' },
    });
    expect(parsed.todo?.blockerHandoff).toBeUndefined();
  });

  test('payload with blockerHandoff passes verbatim', () => {
    const parsed = claimedStepSchema.parse({
      ...base,
      todo: { id: 't', seqNum: 1, title: 'x', spec: 'y', blockerHandoff: handoff(prEntry) },
    });
    expect(parsed.todo?.blockerHandoff).toEqual(handoff(prEntry));
  });
});
