import { describe, expect, it, test } from 'vitest';
import {
  gitReceiptStreamPayload,
  TASK_SHIP_STATES,
  taskShipSchema,
} from '../src/protocol/stream.js';
import { EMPTY_STREAM_SUMMARY, foldStreamSummary } from '../src/protocol/stream-summary.js';

const receipt = (headSha: string, files: string[]) =>
  gitReceiptStreamPayload({
    branch: 'cairn/task-1',
    headSha,
    ahead: 1,
    files,
    pushed: true,
    reason: null,
  });

const SESSION = [
  { globalSeq: 1, at: 10, kind: 'user', payload: { text: '修好登录' } },
  { globalSeq: 2, at: 20, kind: 'assistant', payload: { text: '先查', agentPath: ['Explore'] } },
  { globalSeq: 3, at: 30, kind: 'tool', payload: { name: 'grep', agentPath: [' Explore ', ''] } },
  { globalSeq: 4, at: 40, kind: 'tool', payload: { name: 'Task', agentPath: ['Explore', 'Plan'] } },
  {
    globalSeq: 5,
    at: 50,
    kind: 'tool',
    payload: { name: 'Edit', input: { file_path: 'src/login.ts' } },
  },
  {
    globalSeq: 6,
    at: 60,
    kind: 'tool',
    payload: { name: 'write', input: { path: ' src/login.ts ' } },
  },
  {
    globalSeq: 7,
    at: 70,
    kind: 'tool',
    payload: { name: 'bash', input: { file_path: 'src/ignored.ts' } },
  },
  { globalSeq: 8, at: 80, kind: 'tool', payload: receipt('a'.repeat(40), ['src/login.ts']) },
  {
    globalSeq: 9,
    at: 90,
    kind: 'assistant',
    payload: receipt('c'.repeat(40), ['src/not-a-tool.ts']),
  },
  {
    globalSeq: 10,
    at: 100,
    kind: 'tool',
    payload: { name: 'apply_patch', input: { TargetFile: 'src/session.ts' } },
  },
  {
    globalSeq: 11,
    at: 110,
    kind: 'tool',
    payload: receipt('b'.repeat(40), ['src/login.ts', 'src/session.ts']),
  },
  { globalSeq: 12, at: 120, kind: 'tool', payload: 'plain output' },
];

describe('stream summary fold', () => {
  it('keeps the latest tool receipt, each subagent once and each edited file once across the whole session', () => {
    const summary = foldStreamSummary(EMPTY_STREAM_SUMMARY, SESSION);
    expect(summary).toEqual({
      throughSeq: 12,
      gitReceipt: {
        receipt: expect.objectContaining({
          headSha: 'b'.repeat(40),
          files: ['src/login.ts', 'src/session.ts'],
        }),
        at: 110,
      },
      subagentPaths: [['Explore'], ['Explore', 'Plan']],
      editedFiles: ['src/login.ts', 'src/session.ts'],
    });
  });

  it('continues from where it stopped, whatever slice of records it is handed', () => {
    const head = foldStreamSummary(EMPTY_STREAM_SUMMARY, SESSION.slice(0, 6));
    expect(foldStreamSummary(head, SESSION.slice(0, 6))).toBe(head);
    const whole = foldStreamSummary(head, SESSION);
    expect(whole).toEqual(foldStreamSummary(EMPTY_STREAM_SUMMARY, SESSION));
    const tail = foldStreamSummary(whole, [
      { globalSeq: 13, at: 130, kind: 'assistant', payload: { text: '好了' } },
    ]);
    expect(tail.throughSeq).toBe(13);
    expect(tail.subagentPaths).toBe(whole.subagentPaths);
    expect(tail.editedFiles).toBe(whole.editedFiles);
    expect(whole.editedFiles).not.toBe(head.editedFiles);
    expect(head.editedFiles).toEqual(['src/login.ts']);
  });
});

test('TASK_SHIP_STATES and taskShipSchema retire queued state and ahead queue count', () => {
  expect(TASK_SHIP_STATES).toEqual(['shipping', 'shipped', 'failed']);
  expect(taskShipSchema.safeParse({ state: 'queued', target: 'main', at: 1 }).success).toBe(false);
  const parsed = taskShipSchema.parse({ state: 'shipping', target: 'main', at: 1, ahead: 2 });
  expect('ahead' in parsed).toBe(false);
});
