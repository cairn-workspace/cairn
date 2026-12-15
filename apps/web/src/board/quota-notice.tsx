import { Clock } from 'lucide-react';
import { ComposerNotice } from '../components/chat/composer-notice.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { formatRetryClock, formatRetryWhen } from './retry-copy.js';

const TERMINAL_QUOTA_PHASES = new Set(['done', 'failed', 'stopped', 'closed']);

export interface QuotaNoticeInfo {
  lane: string;
  kind: 'quota' | 'capacity';
  kindText: string;
  modelId?: string | null;
  count: number;
  probe: string;
  probeAt: number;
}

export function quotaNoticeInfo(
  todos: readonly TodoRecord[],
  archivedProjectIds: ReadonlySet<string> = new Set(),
): QuotaNoticeInfo[] | null {
  const groups = new Map<string, QuotaNoticeInfo>();
  for (const todo of todos) {
    const quota = todo.quotaWait;
    if (quota == null) continue;
    if (todo.archivedAt != null || TERMINAL_QUOTA_PHASES.has(todo.phase)) continue;
    if (todo.projectId != null && archivedProjectIds.has(todo.projectId)) continue;
    const lane = quota.label ?? quota.providerId;
    const key = `${lane}|${quota.kind}`;
    const kindText = quota.kind === 'quota' ? '额度用完' : '已限流';
    const probe = formatRetryClock(quota.probeAt);
    const previous = groups.get(key);
    if (previous === undefined) {
      groups.set(key, {
        lane,
        kind: quota.kind,
        kindText,
        modelId: quota.modelId ?? null,
        count: 1,
        probe,
        probeAt: quota.probeAt,
      });
      continue;
    }
    previous.count += 1;
    if (previous.modelId !== (quota.modelId ?? null)) previous.modelId = null;
    if (quota.probeAt < previous.probeAt) {
      previous.probeAt = quota.probeAt;
      previous.probe = probe;
    }
  }
  return groups.size === 0 ? null : [...groups.values()];
}

export function quotaNoticeFingerprint(infos: readonly QuotaNoticeInfo[]): string {
  return infos
    .map((item) => `${item.lane}|${item.kind}|${item.count}|${item.probeAt}`)
    .sort()
    .join(';');
}

export function QuotaNotice({
  infos,
  onDismiss,
}: {
  infos: QuotaNoticeInfo[];
  onDismiss?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const single = infos.length === 1 ? infos[0] : null;
  const totalCount = infos.reduce((sum, item) => sum + item.count, 0);
  const earliest = infos.reduce((min, item) => (item.probeAt < min.probeAt ? item : min)).probeAt;
  const label =
    single != null
      ? `${single.lane} ${t(single.kindText)} · ${t('{count} 个任务 · {time} 恢复', {
          count: single.count,
          time: formatRetryWhen(single.probeAt),
        })}`
      : `${t('{count} 个任务额度用完', { count: totalCount })} · ${t('最早 {probe} 恢复', {
          probe: formatRetryWhen(earliest),
        })}`;
  const resume = t('额度恢复前，这些任务停在原处；和 Coordinator 的对话不受影响。');
  const why =
    single != null
      ? resume
      : `${infos
          .map(
            (item) =>
              `${item.lane} ${t(item.kindText)} · ${t('{count} 个任务 · {time} 恢复', {
                count: item.count,
                time: formatRetryWhen(item.probeAt),
              })}`,
          )
          .join(t('；'))}${t('。')}${resume}`;
  return (
    <ComposerNotice
      icon={Clock}
      tone="waiting"
      testId="quota-notice"
      data-quota-banner=""
      title={label}
      why={why}
      onDismiss={onDismiss}
      dismissTestId="quota-notice-dismiss"
    />
  );
}
