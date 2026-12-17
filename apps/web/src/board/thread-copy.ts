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

const FAILURE_CLASS_REASON: Record<string, string> = {
  auth_error: '认证或登录已失效，请检查凭据后重试',
  rate_limit: '触发限流，请稍后重试',
  quota: '模型额度已用完，请更换模型或等待恢复后重试',
  spend_limit: '已达费用上限，请调整预算后重试',
  model_unavailable: '所选模型不可用，请更换模型后重试',
  config_error: '配置或参数有误，请检查后重试',
  tool_error: '工具调用失败，请查看详情后重试',
  setup_hook: '环境初始化失败，请修复脚本后重试',
  runtime_outdated: '运行环境版本过旧，请更新后重试',
  disk_full: '执行机磁盘空间不足，请清理后重试',
  gate_rejection: '未通过验收检查，请处理后重试',
  branch_divergence: '远端分支存在冲突，请解决后重试',
  permanent: '遇到不可自动恢复的错误，请查看详情后重试',
  transient: '网络或服务暂时异常，请重试',
  unknown: '运行异常，请查看详情后重试',
};

function failedThreadReason(todo: TodoRecord): string {
  if (todo.missingCommand != null && todo.missingCommand !== '') {
    return '缺少所需命令，请安装后重试';
  }
  if (todo.failureClass != null && todo.failureClass !== 'unknown') {
    const mapped = FAILURE_CLASS_REASON[todo.failureClass];
    if (mapped !== undefined) return mapped;
  }
  if (todo.retry?.state === 'parked' && todo.retry.failureClass !== 'unknown') {
    const mapped = FAILURE_CLASS_REASON[todo.retry.failureClass];
    if (mapped !== undefined) return mapped;
  }
  const raw = todo.failureMessage ?? todo.failureReason ?? null;
  if (raw !== null && raw.trim() !== '') {
    const firstLine = raw.trim().split('\n')[0] ?? '';
    return firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine;
  }
  return FAILURE_CLASS_REASON.unknown ?? '运行异常，请查看详情后重试';
}

export function threadCopy(todo: TodoRecord): ThreadCopy {
  if (todo.waitingOn?.on === 'machine') {
    return { state: '等待执行机上线', reason: '等默认执行机上线' };
  }
  if (todo.quotaWait != null) {
    const quota = todo.quotaWait.kind === 'quota';
    const armed = todo.quotaWait.userResumeAt != null;
    return {
      state: quota ? STATUS_WORDS.waitingQuota : STATUS_WORDS.waitingRateLimit,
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
    case 'waiting_merge': {
      if (todo.ship?.state === 'failed') {
        const raw = todo.ship.reason?.trim() ?? '';
        const firstLine = raw.split('\n')[0] ?? '';
        const summary = firstLine.length > 64 ? `${firstLine.slice(0, 63)}…` : firstLine;
        return {
          state: STATUS_WORDS.waitingMerge,
          reason: summary !== '' ? `合并未能完成：${summary}` : '合并未能完成，可重试或继续调整',
        };
      }
      return {
        state: STATUS_WORDS.waitingMerge,
        reason:
          todo.ship?.target != null && todo.ship.target.trim() !== ''
            ? `代码改动已就绪，待合并到 ${todo.ship.target}`
            : '代码改动已就绪，待合并',
      };
    }
    case 'failed':
      return { state: STATUS_WORDS.failed, reason: failedThreadReason(todo), primary: '重试' };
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
