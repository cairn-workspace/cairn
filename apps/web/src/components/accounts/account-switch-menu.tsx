import { type AccountVendor, accountNeedsSignIn, type MachineAccountEntry } from '@cairn/shared';
import { cn } from 'cn';
import { Check, Plus } from 'lucide-react';
import { Fragment } from 'react';
import { useNavigate } from 'react-router';
import { type AccountHost, useAccountSwitchSettings } from '../../api/runner-accounts.js';
import { relativeTime } from '../../board/rel-time.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { settingsHref } from '../../settings/settings-href.js';
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '../ui/dropdown-menu.js';
import { openAccountDialog, useSwitchAccount } from './account-actions.js';
import { accountStateWord, leftPercent, UsageWindows, useResetClock } from './account-usage.js';
import {
  accountDetail,
  accountName,
  activeAccountOf,
  headlineWindow,
  hostNeedsYou,
  listedVendors,
  pickBlocked,
  strainedScopedPool,
  VENDOR_MARKS,
} from './account-vendors.js';

export const accountsHref = (vendor: AccountVendor) =>
  `${settingsHref('routing')}?item=${encodeURIComponent(`account:${vendor}`)}`;

/** The vendors a host has accounts for, in the page's order. */
export function hostVendors(host: AccountHost): AccountVendor[] {
  return listedVendors([host]).filter((vendor) => host.accounts[vendor] !== undefined);
}

/** The second line of a host's row: offline and when, or its two most pressing facts (limit, sign-in, least left). */
export function hostSummary(host: AccountHost, t: TFunc, now: number): string {
  if (!host.online) {
    const seen = relativeTime(host.lastSeenAt, now, t);
    return seen === '' ? t('离线') : t('离线 · {seen}', { seen });
  }
  const facts: { rank: number; text: string }[] = [];
  for (const vendor of hostVendors(host)) {
    const slot = host.accounts[vendor];
    const active = slot === undefined ? null : activeAccountOf(slot);
    const name = VENDOR_MARKS[vendor].name;
    if (active === null) continue;
    const window = headlineWindow(active);
    const strained = strainedScopedPool(active);
    if (active.state === 'limited')
      facts.push({ rank: 0, text: t('{vendor} 额度用完', { vendor: name }) });
    else if (accountNeedsSignIn(active))
      facts.push({ rank: 1, text: t('{vendor} 需要登录', { vendor: name }) });
    else if (window !== null) {
      const left = leftPercent(window.usedPercent);
      facts.push({
        rank: 2 + (100 - window.usedPercent) / 1000,
        text:
          strained === null
            ? t('{vendor} 剩 {left}%', { vendor: name, left })
            : strained.usedPercent >= 100
              ? t('{vendor} 剩 {left}%，{pool} 用完', { vendor: name, left, pool: strained.name })
              : t('{vendor} 剩 {left}%，{pool} 剩 {poolLeft}%', {
                  vendor: name,
                  left,
                  pool: strained.name,
                  poolLeft: leftPercent(strained.usedPercent),
                }),
      });
    } else facts.push({ rank: 5, text: `${name} ${accountName(active, t)}` });
  }
  return facts
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 2)
    .map((fact) => fact.text)
    .join(' · ');
}

function SwitchItem({
  host,
  vendor,
  account,
  active,
}: {
  host: AccountHost;
  vendor: AccountVendor;
  account: MachineAccountEntry;
  active: boolean;
}) {
  const { t } = useI18n();
  const switchAccount = useSwitchAccount();
  const automatic = useAccountSwitchSettings().automatic === true;
  const clock = useResetClock();
  const now = Date.now();
  const word = accountStateWord(account, t, (ts) => clock(ts, now), now, 'short');
  const disabled = pickBlocked(host, account);
  return (
    <DropdownMenuItem
      data-testid="account-switch-item"
      data-account-id={account.id}
      data-vendor={vendor}
      aria-checked={active}
      role="menuitemradio"
      disabled={disabled}
      onClick={() => switchAccount(host, vendor, account.id)}
      className="h-auto min-h-8 flex-wrap gap-x-2 gap-y-1 py-1.5"
    >
      <span className="flex size-4 flex-none items-center justify-center">
        {active && <Check aria-hidden className="size-4" />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        {(() => {
          const primary = accountName(account, t);
          const subtitle = accountDetail(account);
          return (
            <>
              <span className="truncate" title={primary}>
                {primary}
              </span>
              {subtitle !== '' && (
                <span className="truncate text-caption text-content-secondary" title={subtitle}>
                  {subtitle}
                </span>
              )}
            </>
          );
        })()}
      </span>
      {(word !== null || (automatic && account.paused)) && (
        <span
          data-testid="account-switch-state"
          className="flex-none text-caption text-content-secondary"
        >
          {word ?? t('已暂停')}
        </span>
      )}
      {word === null && (
        <span className="basis-full pl-6">
          <UsageWindows vendor={vendor} account={account} />
        </span>
      )}
    </DropdownMenuItem>
  );
}

/** One host's accounts for one vendor, as menu rows: a click makes the account current (Orca's AccountSwitchList). */
export function AccountSwitchGroup({
  host,
  vendor,
  leftCaption,
}: {
  host: AccountHost;
  vendor: AccountVendor;
  leftCaption: boolean;
}) {
  const { t } = useI18n();
  const slot = host.accounts[vendor];
  if (slot === undefined) return null;
  const { Mark, name } = VENDOR_MARKS[vendor];
  return (
    <DropdownMenuGroup data-testid="account-switch-group" data-vendor={vendor}>
      <DropdownMenuLabel className="flex items-center gap-1.5">
        <Mark aria-hidden className="size-3.5" />
        <span className="min-w-0 flex-1">{name}</span>
        {leftCaption && <span className="font-normal">{t('剩余')}</span>}
      </DropdownMenuLabel>
      {slot.accounts.length === 0 ? (
        <DropdownMenuItem
          data-testid="account-switch-empty"
          disabled={!host.online}
          onClick={() => openAccountDialog({ kind: 'login', vendor, hostId: host.id })}
          className="h-auto min-h-8 gap-2 py-1.5 text-content-secondary"
        >
          <span className="size-4 flex-none" />
          <span className="truncate">{t('未登录')}</span>
        </DropdownMenuItem>
      ) : (
        slot.accounts.map((account) => (
          <SwitchItem
            key={account.id}
            host={host}
            vendor={vendor}
            account={account}
            active={account.id === slot.activeAccountId}
          />
        ))
      )}
    </DropdownMenuGroup>
  );
}

/** Every vendor of a host, then 添加账号… and 管理账号…. */
export function HostAccountsMenu({
  host,
  vendors = hostVendors(host),
}: {
  host: AccountHost;
  vendors?: AccountVendor[];
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const first = vendors[0];
  return (
    <>
      {!host.online && (
        <p
          data-testid="account-switch-offline"
          className="m-0 px-2.5 pt-2 pb-1 text-caption text-content-secondary"
        >
          {t('{host} 离线 · {seen}，暂时不能切换', {
            host: host.name,
            seen: relativeTime(host.lastSeenAt, Date.now(), t),
          })}
        </p>
      )}
      {vendors.map((vendor, index) => (
        <Fragment key={vendor}>
          {index > 0 && <DropdownMenuSeparator />}
          <AccountSwitchGroup host={host} vendor={vendor} leftCaption={index === 0} />
        </Fragment>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        data-testid="account-switch-add"
        disabled={!host.online}
        onClick={() =>
          openAccountDialog({
            kind: 'login',
            vendor: vendors.length === 1 ? (first ?? null) : null,
            hostId: host.id,
          })
        }
      >
        <Plus aria-hidden className="text-content-secondary" />
        {t('添加账号…')}
      </DropdownMenuItem>
      <DropdownMenuItem
        data-testid="account-switch-manage"
        onClick={() => navigate(accountsHref(first ?? 'claude'))}
      >
        <span aria-hidden className="size-4.5" />
        {t('管理账号…')}
      </DropdownMenuItem>
    </>
  );
}

export function HostRowLabel({ host, now }: { host: AccountHost; now: number }) {
  const { t } = useI18n();
  const summary = hostSummary(host, t, now);
  const attention = hostNeedsYou(host);
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="truncate text-ui leading-4.5 font-medium text-foreground">{host.name}</span>
      {summary !== '' && (
        <span
          data-testid="place-summary"
          title={summary}
          className={cn(
            'truncate text-caption leading-4',
            attention ? 'text-(--accent-text)' : 'text-content-secondary',
          )}
        >
          {summary}
        </span>
      )}
    </span>
  );
}
