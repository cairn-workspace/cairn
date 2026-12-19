import type { QuotaWait, ThreadReportContent } from '@cairn/shared';

export const STATUS_WORDS = {
  needsYou: '待你决定',
  needsAnswer: '待回答',
  needsAttention: '待处理',
  confirm: '确认',
  waitingMerge: '待合并',
  merging: '合并中',
  mergeQueued: '排队合并',
  planning: '规划中',
  running: '运行中',
  queued: '排队中',
  waitingMachine: '等待执行机上线',
  waitingChecks: '等待检查',
  waitingQuota: '额度用完',
  waitingRateLimit: '已限流',
  inReview: '审阅中',
  failed: '失败',
  done: '已完成',
  stopped: '已停止',
  archived: '已归档',
  notStarted: '尚未开始',
  waiting: '待开始',
} as const;

export type StatusWord = (typeof STATUS_WORDS)[keyof typeof STATUS_WORDS];

export function reportStatusWord(report: Pick<ThreadReportContent, 'phase'>): StatusWord {
  switch (report.phase) {
    case 'done':
      return STATUS_WORDS.done;
    case 'failed':
      return STATUS_WORDS.failed;
    case 'review':
      return STATUS_WORDS.inReview;
    case 'needs-you':
      return STATUS_WORDS.needsYou;
  }
}

export function quotaWaitWord(kind: QuotaWait['kind']): StatusWord {
  return kind === 'quota' ? STATUS_WORDS.waitingQuota : STATUS_WORDS.waitingRateLimit;
}
