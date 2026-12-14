import type { TodoRetryState } from '@cairn/shared';
import type { TodoRecord } from '../fixtures/records.js';
import { activeLocale } from '../i18n/locale.js';
import { dateTimeFormat } from '../lib/date-format.js';

export interface RetryPhrase {
  key: string;
  params?: Record<string, string | number>;
}

export function formatRetryClock(ms: number): string {
  return dateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(ms);
}

export function formatRetryWhen(ms: number, now = Date.now()): string {
  const clock = formatRetryClock(ms);
  const target = new Date(ms);
  const today = new Date(now);
  const sameDay =
    target.getFullYear() === today.getFullYear() &&
    target.getMonth() === today.getMonth() &&
    target.getDate() === today.getDate();
  if (sameDay) return clock;
  const date = dateTimeFormat(activeLocale() === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'long',
    day: 'numeric',
  }).format(ms);
  return `${date} ${clock}`;
}

export function quotaResumePhrase(
  kind: 'quota' | 'capacity',
  retryAt: number | null,
  modelId: string | null | undefined = null,
  autoResume = false,
): RetryPhrase {
  if (kind === 'quota') {
    if (modelId != null) {
      return retryAt === null
        ? { key: '额度用完 · {model}', params: { model: modelId } }
        : {
            key: autoResume
              ? '额度用完 · {model} · 到点将自动继续 · {time}'
              : '额度用完 · {model} · {time} 恢复',
            params: { model: modelId, time: formatRetryWhen(retryAt) },
          };
    }
    return retryAt === null
      ? { key: '额度用完' }
      : {
          key: autoResume ? '额度用完 · 到点将自动继续 · {time}' : '额度用完 · {time} 恢复',
          params: { time: formatRetryWhen(retryAt) },
        };
  }
  if (modelId != null) {
    return retryAt === null
      ? { key: '已限流 · {model}', params: { model: modelId } }
      : {
          key: autoResume
            ? '已限流 · {model} · 到点将自动继续 · {time}'
            : '已限流 · {model} · {time} 恢复',
          params: { model: modelId, time: formatRetryWhen(retryAt) },
        };
  }
  return retryAt === null
    ? { key: '已限流' }
    : {
        key: autoResume ? '已限流 · 到点将自动继续 · {time}' : '已限流 · {time} 恢复',
        params: { time: formatRetryWhen(retryAt) },
      };
}

export function isWaitingToRetry(todo: Pick<TodoRecord, 'phase' | 'retry'>): boolean {
  return todo.phase === 'failed' && todo.retry?.state === 'scheduled';
}

export function scheduledRetryPhrase(
  retry: Extract<TodoRetryState, { state: 'scheduled' }>,
): RetryPhrase {
  return {
    key: '自动重试中 · 第 {attempt} 次 · 下次 {time}',
    params: { time: formatRetryWhen(retry.nextRetryAt), attempt: retry.attempt },
  };
}

export function parkedRetryCopy(retry: Extract<TodoRetryState, { state: 'parked' }>): {
  title: RetryPhrase;
  fix: RetryPhrase;
} {
  switch (retry.reasonCode) {
    case 'setup_hook':
      return {
        title: { key: '环境初始化失败，已停止自动重试' },
        fix: { key: '请修复项目的环境初始化脚本后重试。' },
      };
    case 'missing_tool':
      return {
        title:
          retry.detail !== null && retry.detail !== ''
            ? { key: '缺少所需工具（{tool}），已停止自动重试', params: { tool: retry.detail } }
            : { key: '缺少所需工具，已停止自动重试' },
        fix: { key: '请在执行机安装缺少的工具后重试。' },
      };
    case 'auth':
      return {
        title: { key: '凭据或登录失效，已停止自动重试' },
        fix: { key: '请检查凭据或重新连接服务商后重试。' },
      };
    case 'spend_limit':
      return {
        title: { key: '已达到费用上限，已停止自动重试' },
        fix: { key: '请调整服务商预算上限或更换服务商后重试。' },
      };
    case 'config':
      return {
        title: { key: '配置或请求参数有误，已停止自动重试' },
        fix: { key: '请检查任务或服务商配置后重试。' },
      };
    case 'model_unavailable':
      return {
        title:
          retry.detail !== null && retry.detail !== ''
            ? { key: '模型 {model} 不可用，已停止自动重试', params: { model: retry.detail } }
            : { key: '所选模型不可用，已停止自动重试' },
        fix: { key: '请在「设置 → 模型」中更换可用模型后重试。' },
      };
    case 'runtime_outdated':
      return {
        title:
          retry.detail !== null && retry.detail !== ''
            ? {
                key: '内置运行环境版本过旧（需 {need}），已停止自动重试',
                params: { need: retry.detail },
              }
            : { key: '内置运行环境版本过旧，已停止自动重试' },
        fix: { key: '更新 Cairn 后重新运行这个任务。' },
      };
    case 'disk':
      return {
        title: { key: '执行机磁盘已满' },
        fix: { key: 'Cairn 无法写入本轮记录。请在这台执行机上腾出磁盘空间后重试。' },
      };
    case 'gate_rejection':
      return {
        title: { key: '未通过验收检查，已停止自动重试' },
        fix: { key: '请查看检查说明并处理后再重试。' },
      };
    case 'branch_divergence':
      return {
        title: { key: '远端分支存在冲突改动，已停止自动重试' },
        fix: { key: '请先处理远端分支冲突后再重试。' },
      };
    case 'window_exhausted':
      return {
        title: { key: '连续重试 6 小时未恢复，已停止自动重试' },
        fix: { key: '服务商或网络持续异常，确认恢复后可点击立即重试。' },
      };
    case 'rate_limit_exhausted':
      return {
        title: { key: '限流等待已超过 24 小时，已停止自动重试' },
        fix: { key: '请确认额度或限流状态后点击立即重试。' },
      };
    case 'retries_exhausted':
      return {
        title:
          retry.attemptsMade > 0
            ? { key: '自动重试 {n} 次未恢复，已停止自动重试', params: { n: retry.attemptsMade } }
            : { key: '已停止自动重试' },
        fix: { key: '请查看原始错误并处理后点击立即重试。' },
      };
    case 'breaker':
      return {
        title: { key: '一小时内连续失败过多，已停止自动重试' },
        fix: { key: '请查看原始错误并排查原因后点击立即重试。' },
      };
    default:
      return {
        title: { key: '已停止自动重试' },
        fix: { key: '请查看原始错误后点击立即重试，或在下方回复说明修改方式。' },
      };
  }
}

export function todoRetryPhrase(todo: TodoRecord): RetryPhrase | null {
  if (todo.quotaWait != null) {
    return quotaResumePhrase(
      todo.quotaWait.kind,
      todo.quotaWait.userResumeAt ?? todo.quotaWait.probeAt,
      todo.quotaWait.modelId,
      todo.quotaWait.userResumeAt != null,
    );
  }
  if (todo.waitingOn?.on === 'quota') {
    return quotaResumePhrase('quota', todo.waitingOn.retryAt);
  }
  if (todo.phase !== 'failed' || todo.retry == null) return null;
  return todo.retry.state === 'scheduled'
    ? scheduledRetryPhrase(todo.retry)
    : parkedRetryCopy(todo.retry).title;
}
