import {
  currentQuotaWindows,
  type SubscriptionQuotaWindow as QuotaWindow,
  type SubscriptionQuotaBalance,
} from '@cairn/shared';
import { cn } from 'cn';
import { useEffect, useState } from 'react';
import { useLiveData } from '../api/provider.js';
import { useSubscriptionQuota } from '../api/subscription-quota.js';
import { useClock } from '../components/accounts/account-parts.js';
import { isLowQuota } from '../components/settings/quota-row.js';
import { SettingsCard, SettingsSection } from '../components/settings-list.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';

const DAY = 86_400_000;

const WINDOW_LABELS = new Map([
  ['five_hour', '5 小时'],
  ['seven_day', '每周'],
  ['billing_period', '计费周期'],
  ['gemini-5h', 'Gemini · 5 小时'],
  ['gemini-weekly', 'Gemini · 每周'],
  ['3p-5h', 'Claude / GPT · 5 小时'],
  ['3p-weekly', 'Claude / GPT · 每周'],
]);

function quotaWindows(windows: readonly QuotaWindow[]): QuotaWindow[] {
  return [
    ...Array.from(WINDOW_LABELS.keys()).flatMap((name) => windows.filter((w) => w.name === name)),
    ...windows.filter((w) => !WINDOW_LABELS.has(w.name)),
  ];
}

function quotaReading(window: QuotaWindow, t: TFunc) {
  const knownLabel = WINDOW_LABELS.get(window.name);
  const name = window.name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  const label =
    knownLabel === undefined ? name.charAt(0).toUpperCase() + name.slice(1) : t(knownLabel);
  const left = Math.min(100, Math.max(0, Math.round((1 - window.utilization) * 100)));
  const remaining = t('{window} 剩 {left}%', { window: label, left });
  return {
    label,
    left,
    remaining,
    value: t('剩 {left}%', { left }),
  };
}

const HOUR = 3_600_000;

function resetsIn(
  ts: number,
  now: number,
  t: TFunc,
  clock: (ts: number, now: number) => string,
): string {
  const left = ts - now;
  if (left <= 0) return t('即将重置');
  const minutes = Math.max(1, Math.round(left / 60_000));
  if (minutes < 90) return t('{n} 分钟后重置', { n: minutes });
  if (left < DAY) return t('{n} 小时后重置', { n: Math.round(left / HOUR) });
  return t('{time} 重置', { time: clock(ts, now) });
}

export function QuotaSection({
  id,
  kind,
  now,
  windows = [],
  revision = null,
  spacingClassName,
}: {
  id: string;
  kind: string;
  now: number;
  windows?: readonly QuotaWindow[];
  revision?: string | number | null;
  spacingClassName?: string;
}) {
  const { live, teamId } = useLiveData();
  const at = useQuotaTime(now, live, windows);
  const ordered = currentQuotaWindows(windows, at);
  if (ordered.length) {
    const readings = <QuotaReadings now={at} windows={ordered} />;
    return spacingClassName === undefined ? (
      readings
    ) : (
      <div className={spacingClassName}>{readings}</div>
    );
  }
  if (live && teamId) {
    return (
      <LiveQuota
        key={`${teamId}/${kind}/${id}/${revision}`}
        {...{ teamId, id, kind, now: at, revision, spacingClassName }}
      />
    );
  }
  return null;
}

function useQuotaTime(
  now: number,
  live: boolean,
  windows: readonly QuotaWindow[],
  reset?: number | null,
) {
  const [clock, setClock] = useState(now);
  const at = Math.max(now, clock);
  let next = reset != null && reset > at ? reset : Infinity;
  for (const window of windows) {
    const expiry = window.resetsAt ?? window.observedAt + DAY;
    if (expiry > at) next = Math.min(expiry, next);
  }
  useEffect(() => {
    if (!live || next === Infinity) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const remaining = next - Date.now();
      if (remaining <= 0) {
        setClock(Date.now());
        return;
      }
      timer = setTimeout(schedule, Math.min(2_147_483_647, remaining));
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [live, next]);
  return at;
}

export function quotaSourceLabel(
  windows: readonly QuotaWindow[],
  balances: readonly SubscriptionQuotaBalance[],
  t: TFunc,
): string | null {
  if (windows.length > 0) return t('订阅额度');
  if (balances.length > 0) return t('账户余额');
  return null;
}

function formatBalance(balance: SubscriptionQuotaBalance): string {
  try {
    return new Intl.NumberFormat('zh-CN', {
      style: 'currency',
      currency: balance.currency,
      maximumFractionDigits: 2,
    }).format(balance.total);
  } catch {
    return `${balance.total.toFixed(2)} ${balance.currency}`;
  }
}

function LiveQuota({
  teamId,
  kind,
  id,
  now,
  revision,
  spacingClassName,
}: {
  teamId: string;
  kind: string;
  id: string;
  now: number;
  revision: string | number | null;
  spacingClassName?: string;
}) {
  const query = useSubscriptionQuota(teamId, kind, id, revision);
  const at = useQuotaTime(now, true, query.data?.windows ?? [], query.data?.activity.resetsAt);
  const ordered = currentQuotaWindows(query.data?.windows ?? [], at);
  const balances = query.data?.balances ?? [];
  const hasQuota = !query.isPending && (ordered.length > 0 || balances.length > 0);
  if (!hasQuota) return null;
  const readings = <QuotaReadings now={at} windows={ordered} balances={balances} />;
  return spacingClassName === undefined ? (
    readings
  ) : (
    <div className={spacingClassName}>{readings}</div>
  );
}

function QuotaReadings({
  now,
  windows = [],
  balances = [],
}: {
  now: number;
  windows?: readonly QuotaWindow[];
  balances?: readonly SubscriptionQuotaBalance[];
}) {
  const { t } = useI18n();
  const clock = useClock();
  const ordered = quotaWindows(windows);
  const title = quotaSourceLabel(ordered, balances, t);
  if (title === null) return null;
  return (
    <SettingsSection title={title} testId="subscription-quota">
      {ordered.length ? (
        <SettingsCard className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_max-content_max-content] gap-x-2">
          {ordered.map((window) => {
            const { label, left, remaining, value } = quotaReading(window, t);
            const windowReset =
              window.resetsAt === null ? null : resetsIn(window.resetsAt, now, t, clock);
            const low = isLowQuota(left);
            return (
              <div
                key={window.name}
                data-testid="subscription-quota-window"
                className="settings-row col-span-full grid min-h-11 min-w-0 grid-cols-subgrid items-center gap-x-2 py-2 text-ui tabular-nums"
              >
                <span
                  data-testid="subscription-quota-name"
                  title={label}
                  className="min-w-0 truncate text-content-secondary"
                >
                  {label}
                </span>
                <span
                  role="progressbar"
                  aria-label={t('{window} 剩余', { window: label })}
                  aria-valuenow={left}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="h-1 min-w-0 overflow-hidden rounded-full bg-secondary"
                >
                  <span
                    className={cn(
                      'block h-full rounded-full',
                      low ? 'bg-(--card-button)' : 'bg-content-secondary',
                    )}
                    style={{ width: `${left}%` }}
                  />
                </span>
                <span
                  data-testid="subscription-quota-remaining"
                  role="img"
                  aria-label={remaining}
                  className={cn(
                    'flex-none whitespace-nowrap text-foreground',
                    low && 'text-tint-wait-ink',
                  )}
                >
                  {value}
                </span>
                {windowReset !== null && (
                  <span
                    data-testid="subscription-quota-reset"
                    title={windowReset}
                    className="flex-none whitespace-nowrap text-caption text-content-secondary"
                  >
                    {`· ${windowReset}`}
                  </span>
                )}
              </div>
            );
          })}
        </SettingsCard>
      ) : (
        <SettingsCard>
          {balances.map((balance) => (
            <div
              key={balance.currency}
              data-testid="subscription-quota-balance"
              className="settings-row flex min-h-11 items-center justify-between gap-2 py-2 text-ui tabular-nums"
            >
              <span className="text-content-secondary">{t('余额')}</span>
              <span className="text-foreground">{formatBalance(balance)}</span>
            </div>
          ))}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
