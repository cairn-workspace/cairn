import type { RetryReasonCode } from '@cairn/shared';
import { taskStatus } from '../phase.js';
import type { TodoRecord } from '../types/records.js';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM } from './file-pane.js';
import { quotaWaitWord, STATUS_WORDS } from './status-words.js';

const RUNNING_PHASES: ReadonlySet<TodoRecord['phase']> = new Set([
  'queued',
  'planning',
  'building',
]);

export function oneLine(raw: string): string {
  const firstLine = raw.trim().split('\n')[0] ?? '';
  return firstLine.length > 64 ? `${firstLine.slice(0, 63)}…` : firstLine;
}

export function mergeConflictPhrase(
  todo: TodoRecord,
): { key: string; params?: Record<string, string | number> } | null {
  const conflict = todo.mergeConflict;
  if (conflict == null) return null;
  switch (conflict.state) {
    case 'handing_back':
      return { key: '正在接上最新主干' };
    case 'conflict':
      return { key: '和最新主干有冲突，合并时先接上' };
    case 'stuck':
      return { key: '接不上最新主干：{reason}', params: { reason: oneLine(conflict.reason) } };
  }
}

export function mergeQueuePhrase(todo: TodoRecord): {
  key: string;
  params?: Record<string, string | number>;
} | null {
  if (todo.ship?.state === 'shipping') return { key: '正在合并' };
  if (todo.ship?.state !== 'queued') return null;
  const ahead = todo.ship.ahead ?? 0;
  return ahead > 0
    ? { key: '排队合并，前面还有 {count} 个', params: { count: ahead } }
    : { key: '排队合并' };
}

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
    case 'waiting_merge':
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
  params.delete('task');
  params.delete('tab');
  if (params.get('pane') !== null && params.get('pane') !== 'tasks') {
    params.delete('pane');
  }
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

const GIVEN_UP = '遇到不可自动恢复的错误，请查看详情后重试';
const TRANSIENT = '网络或服务暂时异常，请重试';
const UNKNOWN = '运行异常，请查看详情后重试';

const FAILURE_CAUSE: Record<RetryReasonCode, string> = {
  setup_hook: '环境初始化失败，请修复脚本后重试',
  missing_tool: '缺少所需命令，请安装后重试',
  auth: '认证或登录已失效，请检查凭据后重试',
  config: '配置或参数有误，请检查后重试',
  model_unavailable: '所选模型不可用，请更换模型后重试',
  runtime_outdated: '运行环境版本过旧，请更新后重试',
  gate_rejection: '未通过验收检查，请处理后重试',
  branch_divergence: '远端分支存在冲突，请解决后重试',
  spend_limit: '已达费用上限，请调整预算后重试',
  window_exhausted: GIVEN_UP,
  retries_exhausted: GIVEN_UP,
  rate_limit_exhausted: '触发限流，请稍后重试',
  breaker: GIVEN_UP,
  parked: GIVEN_UP,
  network: TRANSIENT,
  server_error: TRANSIENT,
  disk: '执行机磁盘空间不足，请清理后重试',
  runner_disconnect: '执行机连接中断，请重试',
  workspace_busy: '工作区正被占用，请稍后重试',
  runtime_exited: UNKNOWN,
  runtime_startup_timeout: '运行环境启动超时，请重试',
  stream_timeout: TRANSIENT,
  silent_no_op: '没有产出结果，请补充说明后重试',
  rate_limit: '触发限流，请稍后重试',
  quota: '模型额度已用完，请更换模型或等待恢复后重试',
  not_installed: '运行环境还没有安装，装好后会自动继续',
  signed_out: '账号还没有登录，登录后会自动继续',
  unknown: UNKNOWN,
};

export function failureCauseCopy(
  todo: Pick<TodoRecord, 'missingCommand' | 'failureCode' | 'retry'>,
): string {
  if (todo.missingCommand != null && todo.missingCommand !== '') return FAILURE_CAUSE.missing_tool;
  const code =
    todo.failureCode ?? (todo.retry?.state === 'parked' ? todo.retry.reasonCode : 'unknown');
  return FAILURE_CAUSE[code];
}

export function threadCopy(todo: TodoRecord): ThreadCopy {
  if (todo.waitingOn?.on === 'machine') {
    return { state: '等待执行机上线', reason: '等默认执行机上线' };
  }
  if (todo.quotaWait != null) {
    const quota = todo.quotaWait.kind === 'quota';
    const armed = todo.quotaWait.userResumeAt != null;
    return {
      state: quotaWaitWord(todo.quotaWait.kind),
      reason: quota
        ? armed
          ? '额度用完，到点将自动继续'
          : '额度用完，已取消自动继续'
        : armed
          ? '被限流，到点将自动继续'
          : '被限流，已取消自动继续',
    };
  }
  if (todo.owner === 'owner' && RUNNING_PHASES.has(todo.phase))
    return { state: STATUS_WORDS.needsYou, reason: '在问你一个问题', primary: '回答' };
  switch (todo.phase) {
    case 'confirm':
    case 'needs_input':
      return { state: STATUS_WORDS.needsYou, reason: '在问你一个问题', primary: '回答' };
    case 'waiting_merge':
      if (todo.ship?.state === 'queued') {
        return { state: STATUS_WORDS.running, reason: '排队合并' };
      }
      if (todo.ship?.state === 'shipping') {
        return { state: STATUS_WORDS.running, reason: '正在合并' };
      }
      if (todo.mergeConflict?.state === 'stuck') {
        return { state: STATUS_WORDS.waitingMerge, reason: '接不上最新主干' };
      }
      return todo.ship?.state === 'failed'
        ? {
            state: STATUS_WORDS.waitingMerge,
            reason: '合并未能完成，可重试或继续调整',
          }
        : {
            state: STATUS_WORDS.waitingMerge,
            reason: '代码改动已就绪，待合并',
          };
    case 'failed':
      return { state: taskStatus('failed').word, reason: failureCauseCopy(todo), primary: '重试' };
    case 'queued':
      return todo.section === 'up_next'
        ? { state: STATUS_WORDS.waiting, reason: '等前置任务完成' }
        : { state: STATUS_WORDS.queued, reason: '准备开工' };
    case 'planning':
    case 'building':
      return { state: STATUS_WORDS.running, reason: '正在动手' };
    case 'done':
      return { state: taskStatus('done').word, reason: '任务已完成，发送消息即可继续' };
    case 'stopped':
      return { state: taskStatus('stopped').word, reason: '你停下了它，发送消息即可重新开始' };
    case 'closed':
      return { state: taskStatus('closed').word, reason: '任务已归档' };
    case 'todo':
      return todo.section === 'working'
        ? { state: STATUS_WORDS.running, reason: '正在启动' }
        : { state: STATUS_WORDS.notStarted, reason: '尚未开始' };
  }
}
