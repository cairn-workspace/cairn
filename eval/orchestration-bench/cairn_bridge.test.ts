import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractCoordinatorFinalReply,
  extractCoordinatorToolCalls,
  extractOarToolCalls,
} from './cairn_bridge.js';

describe('cairn_bridge orchestration trace extraction', () => {
  it('extracts real tool names, statuses, and summaries from OAR StreamRecord payloads without degrading to generic "tool"', () => {
    const records = [
      {
        sessionId: 'w-1',
        runEpoch: 1,
        globalSeq: 1,
        oarSeq: 1,
        at: 1000,
        kind: 'tool',
        payload: {
          callId: 'call-1',
          name: 'read_file',
          status: 'running',
          input: { path: 'summarize_logs.py' },
        },
      },
      {
        sessionId: 'w-1',
        runEpoch: 1,
        globalSeq: 2,
        oarSeq: 2,
        at: 1100,
        kind: 'tool',
        payload: {
          callId: 'call-1',
          name: 'read_file',
          status: 'completed',
          output: 'file contents',
        },
      },
      {
        sessionId: 'w-1',
        runEpoch: 1,
        globalSeq: 3,
        oarSeq: 3,
        at: 1200,
        kind: 'tool',
        payload: {
          toolCall: {
            id: 'call-2',
            toolName: 'bash',
            args: { command: 'python3 -m pytest -q test_summarize.py' },
          },
          isError: false,
        },
      },
      {
        sessionId: 'w-1',
        runEpoch: 1,
        globalSeq: 4,
        oarSeq: 4,
        at: 1300,
        kind: 'tool',
        payload: {
          tool: { name: 'edit_file' },
          status: 'failed',
          isError: true,
          path: 'summarize_logs.py',
        },
      },
    ];

    const calls = extractOarToolCalls(records);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual({
      name: 'read_file',
      status: 'completed',
      summary: '{"path":"summarize_logs.py"}',
    });
    expect(calls[1]).toEqual({
      name: 'bash',
      status: 'ok',
      summary: '{"command":"python3 -m pytest -q test_summarize.py"}',
    });
    expect(calls[2]).toEqual({
      name: 'edit_file',
      status: 'failed',
      summary: 'summarize_logs.py',
    });
    expect(calls.every((c) => c.name !== 'tool' && c.summary.length > 0)).toBe(true);
  });

  it('merges real OAR tool_execution_start/update/end records by callId with result status', () => {
    const records = [
      {
        kind: 'tool',
        payload: {
          frameType: 'tool_execution_start',
          stage: 'started',
          callId: 'call_abc',
          tool: 'mcp__cairn__dispatch_task',
          input: '{"projectId":"cairn-bench","title":"Implement summarize_logs.py"}',
        },
      },
      {
        kind: 'tool',
        payload: {
          frameType: 'tool_execution_update',
          stage: 'progress',
          callId: 'call_abc',
          output: '{"content":[]}',
        },
      },
      {
        kind: 'tool',
        payload: {
          frameType: 'tool_execution_end',
          stage: 'ended',
          callId: 'call_abc',
          result: 'ok',
        },
      },
    ];
    const calls = extractOarToolCalls(records);
    expect(calls).toEqual([
      {
        name: 'mcp__cairn__dispatch_task',
        status: 'ok',
        summary: '{"projectId":"cairn-bench","title":"Implement summarize_logs.py"}',
      },
    ]);
  });

  it('extracts Coordinator tool calls from Coordinator OAR stream records and chiefMessage parts', () => {
    const coordRecords = [
      {
        sessionId: 'coord-1',
        runEpoch: 1,
        globalSeq: 1,
        oarSeq: 1,
        at: 1000,
        kind: 'tool',
        payload: {
          callId: 'c-1',
          toolName: 'dispatch_task',
          status: 'completed',
          args: { projectId: 'cairn-bench', title: 'Write summarize_logs.py' },
        },
      },
    ];
    const messages = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolName: 'get_task_status',
            state: 'result',
            args: { sessionId: 'w-1' },
          },
          { type: 'text', text: 'Done — tests pass.' },
        ],
      },
    ];

    const calls = extractCoordinatorToolCalls(messages, coordRecords);
    expect(calls.map((c) => c.name)).toEqual(['dispatch_task', 'get_task_status']);
    expect(calls[0]?.summary).toContain('cairn-bench');
    expect(calls[1]?.summary).toContain('w-1');
  });

  it('extracts the final non-empty Coordinator assistant reply from chiefMessage rows', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'Fix the bug' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Dispatched worker.' }] },
      { role: 'assistant', content: [{ type: 'text', text: '   ' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: '已完成 `summarize_logs.py` 实现，`pytest -q test_summarize.py` 全部通过。',
          },
        ],
      },
    ];

    expect(extractCoordinatorFinalReply(messages)).toBe(
      '已完成 `summarize_logs.py` 实现，`pytest -q test_summarize.py` 全部通过。',
    );
  });
});

describe('orchestration-bench historical task manifests', () => {
  it('resolves every pinned product_files, test_files, and verify_cmd path inside its historical commits', () => {
    const repoRoot = join(import.meta.dirname, '../..');
    const hasCommit = (commit: string): boolean => {
      try {
        execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], {
          cwd: repoRoot,
          stdio: 'ignore',
        });
        return true;
      } catch {
        return false;
      }
    };
    const existsAt = (commit: string, file: string): boolean => {
      try {
        execFileSync('git', ['cat-file', '-e', `${commit}:${file}`], {
          cwd: repoRoot,
          stdio: 'ignore',
        });
        return true;
      } catch {
        return false;
      }
    };
    const missing: string[] = [];
    for (const manifest of ['tasks/single_file.json', 'tasks/multi_part.json']) {
      const tasks = JSON.parse(readFileSync(join(import.meta.dirname, manifest), 'utf8')) as Array<{
        id: string;
        fix_commit: string;
        parent_commit: string;
        product_files?: string[];
        test_files?: string[];
        verify_cmd?: string;
      }>;
      for (const task of tasks) {
        if (!hasCommit(task.fix_commit) || !hasCommit(task.parent_commit)) continue;
        for (const file of [...(task.product_files ?? []), ...(task.test_files ?? [])]) {
          if (!existsAt(task.fix_commit, file) && !existsAt(task.parent_commit, file)) {
            missing.push(`${manifest} ${task.id}: missing ${file}`);
          }
        }
        for (const token of (task.verify_cmd ?? '').split(/\s+/)) {
          if (/^(?:apps|packages|scripts|infra|eval)\//.test(token)) {
            if (!existsAt(task.fix_commit, token) && !existsAt(task.parent_commit, token)) {
              missing.push(`${manifest} ${task.id}: verify_cmd missing ${token}`);
            }
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
