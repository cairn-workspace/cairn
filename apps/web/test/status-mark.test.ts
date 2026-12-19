import { describe, expect, it } from 'vitest';
import {
  chatMarkView,
  isActiveMark,
  type StatusMarkInput,
  statusMarkView,
  toolMarkState,
} from '../src/coordinator/status-mark.js';
import type { ChiefStreamItem } from '../src/types/records.js';

const USER: ChiefStreamItem = { kind: 'user', text: '帮我看看 r3-lifecycle 的构建' };
const REPLY: ChiefStreamItem = { kind: 'robot', markdown: '构建已经修好了。', seconds: '12s' };

function input(over: Partial<StatusMarkInput['chief']> = {}, rest: Partial<StatusMarkInput> = {}) {
  return {
    chief: { running: true, stream: [USER], ...over },
    questionPending: false,
    ...rest,
  } satisfies StatusMarkInput;
}

describe('statusMarkView', () => {
  it('is idle when no turn runs and the last turn replied', () => {
    expect(statusMarkView(input({ running: false, stream: [USER, REPLY] }))).toEqual({
      id: 'idle',
      label: '',
      announce: true,
    });
  });

  it('shows the error cross when the last turn failed', () => {
    const view = statusMarkView(
      input({ running: false, stream: [USER, { kind: 'error', text: 'model refused' }] }),
    );
    expect(view.id).toBe('error');
    expect(view.label).toBe('出错了');
  });

  it('the chat mark rests after a failed turn, leaving the failure to the card', () => {
    expect(
      chatMarkView(
        input({ running: false, stream: [USER, { kind: 'error', text: 'model refused' }] }),
      ).id,
    ).toBe('idle');
  });


  it('a pending question is ask, even while a tool runs', () => {
    expect(statusMarkView(input({ runningTool: 'bash' }, { questionPending: true })).id).toBe('ask');
  });


  it('an outage waits to resume', () => {
    const view = statusMarkView(
      input({ outage: { reason: 'quota', model: 'claude-sonnet-5', retryAt: null } }),
    );
    expect(view).toEqual({ id: 'offline', label: '等待恢复', announce: false });
  });

  it('a queue waiting for an offline machine is offline', () => {
    const view = statusMarkView(
      input({
        stream: [
          USER,
          {
            kind: 'streaming',
            label: '排队中：等执行机上线',
            queueWait: { kind: 'machine-offline', machine: 'studio-mac' },
          },
        ],
      }),
    );
    expect(view.id).toBe('offline');
    expect(view.label).toBe('等待执行机上线');
  });

  it('uses the running tool from the activity before the trace', () => {
    expect(statusMarkView(input({ runningTool: 'create_todo' })).id).toBe('task');
  });

  it('falls back to the running tool row of the live turn', () => {
    const view = statusMarkView(
      input({
        stream: [
          USER,
          {
            kind: 'streaming',
            label: '处理中…',
            tools: [{ label: 'projects' }, { label: 'bash pnpm test', running: true }],
          },
        ],
      }),
    );
    expect(view.id).toBe('run');
  });

  it('is replying while the model reports output', () => {
    expect(
      statusMarkView(input({ stream: [USER, { kind: 'streaming', label: '模型输出中…' }] })).id,
    ).toBe('write');
  });

  it('thinks while running with nothing more specific', () => {
    expect(statusMarkView(input({ stream: [USER, { kind: 'streaming', label: '处理中…' }] })).id).toBe(
      'think',
    );
    expect(statusMarkView(input({ stream: [USER, { kind: 'thinking', text: '先读' }] })).id).toBe(
      'think',
    );
  });
});

describe('toolMarkState', () => {
  it.each(['bash', 'Bash', 'shell_exec', 'run_command'])('runs a command through %s', (tool) => {
    expect(toolMarkState(tool)).toBe('run');
  });

  it.each([
    'create_todo',
    'dispatch_task',
    'open_thread',
    'message_thread',
    'schedule_create',
    'TodoWrite',
  ])('creates a task through %s', (tool) => {
    expect(toolMarkState(tool)).toBe('task');
  });

  it.each(['projects', 'todos', 'threads', 'read_history', 'search_history', 'Read', 'Grep'])(
    'looks through %s',
    (tool) => {
      expect(toolMarkState(tool)).toBe('look');
    },
  );

  it.each(['save_memory', 'notify_user', 'browser_act', 'mystery'])('thinks through %s', (tool) => {
    expect(toolMarkState(tool)).toBe('think');
  });
});

describe('isActiveMark', () => {
  it('counts working states as active and waiting states as not', () => {
    expect(['think', 'write', 'look', 'run', 'task'].every((id) => isActiveMark(id as never))).toBe(
      true,
    );
    expect(['idle', 'ask', 'error', 'offline'].some((id) => isActiveMark(id as never))).toBe(false);
  });
});
