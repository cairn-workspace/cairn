import { describe, expect, it } from 'vitest';
import { formatRetryWhen } from '../src/board/retry-copy.js';
import { taskRowCopy } from '../src/board/tasks-sections.js';
import { threadCopy, threadStatus } from '../src/board/thread-copy.js';
import type { TodoRecord } from '../src/fixtures/records.js';

function todo(over: Partial<TodoRecord>): TodoRecord {
  return { id: 't', phase: 'building', ...over } as TodoRecord;
}

const WAIT = {
  providerId: 'p',
  label: 'Stub Gateway',
  modelId: null,
  kind: 'quota' as const,
  retryAfterMs: null,
  probeAt: 0,
};

const DONE = { state: '已完成', reason: '任务已完成，发送消息即可继续' };

describe('threadCopy', () => {
  it('a building task blocked on quota says it waits for quota and auto-resumes when armed', () => {
    expect(threadCopy(todo({ quotaWait: { ...WAIT, userResumeAt: 100 } }))).toEqual({
      state: '额度用完',
      reason: '额度用完，到点将自动继续',
    });
    expect(threadCopy(todo({ quotaWait: { ...WAIT, userResumeAt: null } }))).toEqual({
      state: '额度用完',
      reason: '额度用完，已取消自动继续',
    });
  });

  it('a rate-limited task says it waits for the rate limit', () => {
    expect(
      threadCopy(todo({ quotaWait: { ...WAIT, kind: 'capacity' as const, userResumeAt: 100 } })),
    ).toEqual({
      state: '已限流',
      reason: '被限流，到点将自动继续',
    });
  });

  it('the task row states the wait and when it resumes', () => {
    const probeAt = new Date(2026, 11, 5, 4, 20, 0).getTime();
    const row = taskRowCopy({
      todo: todo({ quotaWait: { ...WAIT, probeAt } }),
      section: 'working',
    });
    expect(row.what).toEqual({
      key: '额度用完 · {time} 恢复',
      params: { time: formatRetryWhen(probeAt) },
    });
    expect(row.running).toBe(false);
  });

  it('a building task whose worker question waits for the owner reads as waiting for him', () => {
    const asking = todo({ owner: 'owner', section: 'needs_input' });
    expect(threadStatus(asking)).toBe('needs-you');
    expect(threadCopy(asking)).toEqual({
      state: '待你决定',
      reason: '在问你一个问题',
      primary: '回答',
    });
    expect(taskRowCopy({ todo: asking, section: 'needs_input' }).word).toBe('待回答');
  });

  it('a building task waiting for its default Runner says so on the board', () => {
    expect(threadCopy(todo({ waitingOn: { on: 'machine', retryAt: null } }))).toEqual({
      state: '等待执行机上线',
      reason: '等默认执行机上线',
    });
  });

  it('the task row names the default Runner it waits for', () => {
    const row = taskRowCopy({
      todo: todo({
        waitingOn: {
          on: 'machine',
          retryAt: null,
          waitingFor: { machineId: 'm1', name: 'Mac mini' },
          blocked: { kind: 'machine-offline', missing: [] },
        },
      }),
      section: 'working',
    });
    expect(row.what).toEqual({ key: '等 {machine} 上线', params: { machine: 'Mac mini' } });
  });

  it('the task row says it waits for the GitHub lookup and when it tries again', () => {
    const retryAt = new Date(2026, 11, 5, 4, 20, 0).getTime();
    const row = taskRowCopy({
      todo: todo({ waitingOn: { on: 'github-lookup', retryAt } }),
      section: 'working',
    });
    expect(row.what).toEqual({
      key: '等待 GitHub 仓库查询 · {time} 重试',
      params: { time: formatRetryWhen(retryAt) },
    });
  });

  it('the task row gives the reason a default Runner cannot take the step', () => {
    const row = taskRowCopy({
      todo: todo({
        waitingOn: {
          on: 'machine',
          retryAt: null,
          waitingFor: { machineId: 'm1', name: 'Mac mini' },
          blocked: { kind: 'github-push-missing', missing: [] },
        },
      }),
      section: 'working',
    });
    expect(row.what.params).toEqual(expect.objectContaining({ machine: 'Mac mini' }));
    expect(row.what.key).toContain('gh auth login');
  });

  it('a task waiting in Up next names the Runner it waits for and asks nothing of the owner', () => {
    const row = taskRowCopy({
      todo: todo({
        waitingOn: {
          on: 'machine',
          retryAt: null,
          waitingFor: { machineId: 'm1', name: 'Mac mini' },
          blocked: { kind: 'machine-offline', missing: [] },
        },
      }),
      section: 'up_next',
    });
    expect(row).toMatchObject({
      waiting: false,
      running: false,
      word: '待开始',
      what: { key: '等 {machine} 上线', params: { machine: 'Mac mini' } },
      where: null,
    });
  });

  it('a task waiting in Up next for quota or the GitHub lookup says when it tries again', () => {
    const retryAt = new Date(2026, 11, 5, 4, 20, 0).getTime();
    const time = formatRetryWhen(retryAt);
    const quota = taskRowCopy({
      todo: todo({ waitingOn: { on: 'quota', retryAt } }),
      section: 'up_next',
    });
    expect(quota.what).toEqual({ key: '额度用完 · {time} 恢复', params: { time } });
    const lookup = taskRowCopy({
      todo: todo({ waitingOn: { on: 'github-lookup', retryAt } }),
      section: 'up_next',
    });
    expect(lookup.what).toEqual({ key: '等待 GitHub 仓库查询 · {time} 重试', params: { time } });
    expect(lookup.where).toBeNull();
  });

  it('a task that was never started reads as not started in one word, never as idle', () => {
    for (const section of [undefined, 'up_next'] as const) {
      expect(threadCopy(todo({ phase: 'todo', section }))).toEqual({
        state: '尚未开始',
        reason: '尚未开始',
      });
    }
  });

  it('a todo task already in the working section still reads as starting up', () => {
    expect(threadCopy(todo({ phase: 'todo', section: 'working' }))).toEqual({
      state: '运行中',
      reason: '正在启动',
    });
  });

  it('an ordinary building task still says it is working', () => {
    expect(threadCopy(todo({})).reason).toBe('正在动手');
  });

  it('a task waiting for a Runner reads as running with no queue sentence', () => {
    const copy = threadCopy(todo({ phase: 'queued', section: 'working' }));
    expect(copy.state).toBe('运行中');
    expect(`${copy.state}${copy.reason}`).not.toMatch(/排队/);
  });

  it('a finished thread uses one done word and ignores the verify bit', () => {
    expect(threadCopy(todo({ phase: 'done' }))).toEqual(DONE);
    expect(threadCopy(todo({ phase: 'done', verified: true }))).toEqual(DONE);
    expect(threadCopy(todo({ phase: 'done', verified: false }))).toEqual(DONE);
  });

  it('a task archived before it finished does not read as finished', () => {
    expect(threadCopy(todo({ phase: 'closed' }))).toEqual({
      state: '已归档',
      reason: '任务已归档',
    });
  });
});
