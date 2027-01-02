import { describe, expect, it } from 'vitest';
import {
  RUN_LIST_PAGE_SIZE,
  RUN_PROBLEM_STATUSES,
  RUN_STATUSES,
  RUN_TRACE_VALUE_CAP,
  runListPageSchema,
  runListQuerySchema,
  runTraceItemSchema,
  runTracePath,
  runTraceSchema,
} from '../src/tools/run-trace.js';

describe('run-trace', () => {
  it('encodes run trace paths and exports stable constants', () => {
    expect(runTracePath('run/123?a=1#b')).toBe('/app/runs/run%2F123%3Fa%3D1%23b');
    expect(RUN_TRACE_VALUE_CAP).toBe(4_000);
    expect(RUN_LIST_PAGE_SIZE).toBe(20);
    expect(RUN_STATUSES).toEqual(['running', 'done', 'failed', 'stopped', 'quota']);
    expect(RUN_PROBLEM_STATUSES).toEqual(['failed', 'stopped', 'quota']);
  });

  it('enforces mutual exclusivity and bounds on runListQuerySchema', () => {
    expect(runListQuerySchema.parse({})).toEqual({
      limit: RUN_LIST_PAGE_SIZE,
      problems: '0',
      includeCounts: '0',
    });
    expect(runListQuerySchema.parse({ thread: 'th-1', limit: '50', problems: '1' })).toEqual({
      thread: 'th-1',
      limit: 50,
      problems: '1',
      includeCounts: '0',
    });
    const exclusive = runListQuerySchema.safeParse({ thread: 'th-1', todo: 'td-1' });
    expect(exclusive.success).toBe(false);
    if (!exclusive.success) {
      expect(exclusive.error.issues[0]?.message).toBe('thread and todo are exclusive');
    }
    expect(runListQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(runListQuerySchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(runListQuerySchema.safeParse({ problems: '2' }).success).toBe(false);
  });

  it('validates discriminated runTraceItemSchema variants and full runTraceSchema', () => {
    const items = [
      { kind: 'user', id: 'i1', at: 1, text: 'hi' },
      { kind: 'wake', id: 'i2', at: 2, reason: 'timer' },
      { kind: 'prompt', id: 'i3', at: 3, text: 'sys' },
      { kind: 'thinking', id: 'i4', at: 4, text: 'plan' },
      { kind: 'reply', id: 'i5', at: 5, text: 'ok' },
      { kind: 'model', id: 'i6', at: 6, model: 'claude', usage: null, startedAt: 5, endedAt: 6 },
      {
        kind: 'tool',
        id: 'i7',
        at: 7,
        name: 'read_file',
        arguments: { path: 'a.ts' },
        result: 'ok',
        isError: false,
        endedAt: 8,
        truncated: false,
      },
      { kind: 'error', id: 'i8', at: 8, text: 'boom' },
      { kind: 'stopped', id: 'i9', at: 9 },
      { kind: 'compaction', id: 'i10', at: 10, trigger: 'auto', preTokens: 1200 },
      { kind: 'note', id: 'i11', at: 11, text: 'approved', noteKind: 'approval' },
      { kind: 'step', id: 'i12', at: 12, stepKind: 'verify', status: 'passed' },
    ];
    for (const item of items) {
      expect(runTraceItemSchema.parse(item).kind).toBe(item.kind);
    }
    expect(runTraceItemSchema.safeParse({ kind: 'unknown', id: 'x', at: 1 }).success).toBe(false);

    const parsed = runTraceSchema.parse({
      kind: 'task',
      id: 'run-1',
      runPath: runTracePath('run-1'),
      title: 'Fix bug',
      threadId: 'th-1',
      todoId: 'td-1',
      status: 'done',
      startedAt: 100,
      finishedAt: 200,
      runEpoch: 1,
      models: ['claude'],
      usage: {
        input: 10,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        contextTokens: 30,
        contextWindow: 100,
      },
      failure: null,
      promptMeta: {
        promptSha256: 'abc',
        toolNames: ['read_file'],
        toolCount: 1,
        truncatedItemCount: 0,
        promptSource: 'dispatch',
      },
      linkedRuns: [
        { kind: 'coordinator', id: 'c-1', runPath: '/app/runs/c-1', relation: 'parent' },
      ],
      verification: {
        checks: [{ command: 'vitest', exitCode: 0, status: 'passed', at: 150 }],
        passedCount: 1,
        failedCount: 0,
        unknownCount: 0,
      },
      items,
    });
    expect(parsed.items).toHaveLength(12);
    expect(runTraceSchema.safeParse({ ...parsed, runEpoch: 0 }).success).toBe(false);
    expect(
      runTraceSchema.safeParse({ ...parsed, promptMeta: { ...parsed.promptMeta, runEpoch: 0 } })
        .success,
    ).toBe(false);

    const page = runListPageSchema.parse({
      runs: [
        {
          id: 'run-1',
          kind: 'coordinator',
          threadId: 'th-1',
          at: 100,
          status: 'done',
          firstLine: 'Done',
          woke: false,
          source: null,
          toolCount: 2,
          durationMs: 50,
        },
      ],
      nextCursor: null,
      problemCounts: [{ threadId: 'th-1', count: 0 }],
    });
    expect(page.runs[0]?.status).toBe('done');
  });
});
