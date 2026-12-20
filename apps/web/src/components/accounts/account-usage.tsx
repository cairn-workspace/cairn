import {
  type AccountVendor,
  accountVendorReportsQuota,
  type MachineAccountEntry,
  type MachineAccountUsageWindow,
} from '@cairn/shared';
import { cn } from 'cn';
import { relativeTime } from '../../board/rel-time.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { ACCOUNT_VENDOR_COMPANIES, orderedUsageWindows, windowLabel } from './account-vendors.js';

/** Orca's usage health: used ≥ 80% is the attention ochre, ≥ 90% the danger red (`usage-health-tone.ts`). */
export type UsageTone = 'ok' | 'warn' | 'urgent';

export function usageTone(usedPercent: number): UsageTone {
  if (usedPercent >= 90) return 'urgent';
  return usedPercent >= 80 ? 'warn' : 'ok';
}

/** A window's reset time in epoch ms; runners report it as text (s119), so an unreadable one shows no time. */
export function resetsAtMs(resetsAt: string | undefined): number | null {
  if (resetsAt === undefined) return null;
  const ms = Date.parse(resetsAt);
  return Number.isNaN(ms) ? null : ms;
}

export const leftPercent = (usedPercent: number) =>
  Math.max(0, Math.min(100, Math.round(100 - usedPercent)));

const FILL: Record<UsageTone, string> = {
  ok: 'bg-content-secondary',
  warn: 'bg-(--card-button)',
  urgent: 'bg-destructive',
};

const INK: Record<UsageTone, string> = {
  ok: 'text-foreground',
  warn: 'font-medium text-tint-wait-ink',
  urgent: 'font-medium text-tint-fail-ink',
};

/** The bar is what is left, so it shrinks as the account is used. */
export function UsageBar({ usedPercent, className }: { usedPercent: number; className?: string }) {
  const tone = usageTone(usedPercent);
  return (
    <span
      aria-hidden="true"
      data-testid="account-usage-bar"
      data-tone={tone}
      className={cn('block h-1 overflow-hidden rounded-full bg-secondary', className)}
    >
      <span
        className={cn('block h-full rounded-full', FILL[tone])}
        style={{ width: `${leftPercent(usedPercent)}%` }}
      />
    </span>
  );
}

export function UsageLeft({ usedPercent, className }: { usedPercent: number; className?: string }) {
  const { t } = useI18n();
  const tone = usageTone(usedPercent);
  return (
    <span
      data-testid="account-usage-left"
      data-tone={tone}
      className={cn('whitespace-nowrap tabular-nums', INK[tone], className)}
    >
      {t('剩 {left}%', { left: leftPercent(usedPercent) })}
    </span>
  );
}

export function accountStateWord(
  account: MachineAccountEntry,
  vendor: AccountVendor,
  t: TFunc,
  clock: (ts: number) => string,
  now: number,
  length: 'long' | 'short' = 'long',
): string | null {
  switch (account.state) {
    case 'signed-out':
      return t('需要登录');
    case 'expired':
      return t('已过期');
    case 'limited':
      if (account.limitedUntil === undefined || account.limitedUntil <= now) return t('额度用完');
      return length === 'short'
        ? t('额度用完 · {time}', { time: clock(account.limitedUntil) })
        : t('额度用完 · {time} 恢复', { time: clock(account.limitedUntil) });
    case 'suspended':
      return t('已被 {company} 停用', { company: ACCOUNT_VENDOR_COMPANIES[vendor] });
    case 'unknown':
      return t('未检查');
    default:
      return null;
  }
}

const DAY = 86_400_000;

/** A reset or recovery time: the clock within a day, the weekday within a week, the date after that. */
export function useResetClock(): (ts: number, now: number) => string {
  const { locale } = useI18n();
  const tag = locale === 'en' ? 'en-US' : 'zh-CN';
  return (ts, now) =>
    new Intl.DateTimeFormat(
      tag,
      ts - now < DAY
        ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
        : ts - now < 7 * DAY
          ? { weekday: 'short' }
          : { month: 'numeric', day: 'numeric' },
    ).format(ts);
}

export function UsageWindows({
  vendor,
  account,
}: {
  vendor: AccountVendor;
  account: MachineAccountEntry;
}) {
  const { t } = useI18n();
  const windows = orderedUsageWindows(account);
  if (windows.length === 0) {
    return account.state === 'signed-in' && accountVendorReportsQuota(vendor) ? (
      <span data-testid="account-usage-unavailable" className="text-caption text-content-secondary">
        {t('未获取配额')}
      </span>
    ) : null;
  }
  return <UsageWindowGrid windows={windows} updatedAt={account.usage?.updatedAt ?? null} />;
}

export function UsageWindowGrid({
  windows,
  updatedAt,
}: {
  windows: readonly MachineAccountUsageWindow[];
  updatedAt: number | null;
}) {
  const { t } = useI18n();
  const clock = useResetClock();
  const now = Date.now();
  return (
    <span className="grid max-w-full grid-cols-[minmax(0,auto)_3.5rem_auto_auto] items-center gap-x-2 gap-y-0.5 text-caption text-content-secondary">
      {windows.map((window) => {
        const resets = resetsAtMs(window.resetsAt);
        const label = windowLabel(window, t);
        return (
          <span
            key={window.id ?? window.name}
            data-testid="account-usage-window"
            title={[
              t('{window} 已用 {used}%', {
                window: label,
                used: Math.round(window.usedPercent),
              }),
              resets === null ? null : t('{time} 重置', { time: clock(resets, now) }),
              updatedAt === null
                ? null
                : t('更新于 {time}', { time: relativeTime(updatedAt, now, t) }),
            ]
              .filter(Boolean)
              .join(' · ')}
            className="col-span-4 grid grid-cols-subgrid items-center"
          >
            <span data-testid="account-usage-label" className="min-w-0 truncate text-right">
              {label}
            </span>
            <UsageBar usedPercent={window.usedPercent} />
            <UsageLeft usedPercent={window.usedPercent} className="text-right tabular-nums" />
            <span
              data-testid="account-usage-reset"
              className="min-w-7 whitespace-nowrap tabular-nums"
            >
              {resets === null ? '' : clock(resets, now)}
            </span>
          </span>
        );
      })}
    </span>
  );
}
