import type { TodoRecord } from '../fixtures/records.js';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM } from './file-pane.js';
import { STATUS_WORDS } from './status-words.js';

const RUNNING_PHASES: ReadonlySet<TodoRecord['phase']> = new Set([
  'queued',
  'planning',
  'building',
]);

export type ThreadStatus = 'running' | 'needs-you' | 'failed' | 'done' | 'idle';

export function threadStatus(todo: TodoRecord): ThreadStatus {
  if (todo.owner === 'owner' && RUNNING_PHASES.has(todo.phase)) return 'needs-you';
  switch (todo.phase) {
    case 'queued':
    case 'planning':
    case 'building':
      return 'running';
    case 'confirm':
    case 'needs_input':
      return 'needs-you';
    case 'failed':
      return 'failed';
    case 'done':
    case 'stopped':
    case 'closed':
      return 'done';
    case 'todo':
      return 'idle';
  }
}

export const THREAD_PARAM = 'thread';

export const VIEW_PARAM = 'view';

export function withThread(search: string | URLSearchParams, id: string): URLSearchParams {
  const params = new URLSearchParams(search);
  params.set(THREAD_PARAM, id);
  params.delete(VIEW_PARAM);
  params.delete(ARTIFACT_PARAM);
  params.delete(ARTIFACT_NAME_PARAM);
  return params;
}

export function threadHref(id: string, homeSearch: string): string {
  return `/app?${withThread(homeSearch, id).toString()}`;
}

export function threadHrefFrom(id: string, search: string): string {
  const cur = new URLSearchParams(search);
  const kept = new URLSearchParams();
  const scenario = cur.get('scenario');
  if (scenario !== null) kept.set('scenario', scenario);
  const sim = cur.get('sim');
  if (sim !== null) kept.set('sim', sim);
  return threadHref(id, kept.toString());
}

export interface ThreadCopy {
  state: string;
  reason: string;
  primary?: string;
}

export function threadCopy(todo: TodoRecord): ThreadCopy {
  if (todo.waitingOn?.on === 'machine') {
    return { state: '等待执行机上线', reason: '等默认执行机上线' };
  }
  if (todo.quotaWait != null) {
    const quota = todo.quotaWait.kind === 'quota';
    return {
      state: quota ? STATUS_WORDS.waitingQuota : STATUS_WORDS.waitingRateLimit,
      reason: quota ? '额度用完，点「到点继续」按恢复时间继续' : '被限流，恢复后自动继续运行',
    };
  }
  if (todo.owner === 'owner' && RUNNING_PHASES.has(todo.phase))
    return { state: STATUS_WORDS.needsYou, reason: '在问你一个问题', primary: '回答' };
  switch (todo.phase) {
    case 'confirm':
    case 'needs_input':
      return { state: STATUS_WORDS.needsYou, reason: '在问你一个问题', primary: '回答' };
    case 'failed':
      return { state: STATUS_WORDS.failed, reason: '失败了，打开它重试' };
    case 'queued':
      return todo.section === 'up_next'
        ? { state: STATUS_WORDS.waiting, reason: '等前置任务完成' }
        : { state: STATUS_WORDS.running, reason: '准备开工' };
    case 'planning':
    case 'building':
      return { state: STATUS_WORDS.running, reason: '正在动手' };
    case 'done':
      return { state: STATUS_WORDS.done, reason: '任务已完成，发送消息即可继续' };
    case 'stopped':
      return { state: STATUS_WORDS.stopped, reason: '你停下了它，发送消息即可重新开始' };
    case 'closed':
      return { state: STATUS_WORDS.archived, reason: '任务已归档' };
    case 'todo':
      return todo.section === 'working'
        ? { state: STATUS_WORDS.running, reason: '正在启动' }
        : { state: STATUS_WORDS.notStarted, reason: '尚未开始' };
  }
}
