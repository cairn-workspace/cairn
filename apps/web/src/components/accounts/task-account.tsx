import {
  ACCOUNT_VENDORS,
  type AccountSwitchRecord,
  type AccountVendor,
  accountSwitchRecordSchema,
  accountVendorScope,
} from '@cairn/shared';
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronDown } from 'lucide-react';
import { useMachines } from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import {
  type AccountHost,
  oarSessionQuery,
  useAccountCalls,
  useAccountHosts,
  useAccountSwitchSettings,
} from '../../api/runner-accounts.js';
import type { ChiefStreamItem } from '../../fixtures/records.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { isUsageLimitPayload, type OarStreamDisplayItem } from '../../oar/stream-model.js';
import { NOTICE_ACTION_CLS, NoticeLine } from '../chat/notice-line.js';
import { Button } from '../ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { toastError, toastSuccess } from '../ui/toaster.js';
import { openAccountDialog } from './account-actions.js';
import { HostAccountsMenu } from './account-switch-menu.js';
import { accountStateWord, UsageBar, UsageLeft, useResetClock } from './account-usage.js';
import { accountLabel, pickBlocked, tightestWindow, VENDOR_MARKS } from './account-vendors.js';

/** Which host and account a task's session runs on. */
export interface TaskAccount {
  hostName: string | null;
  host: AccountHost | null;
  vendor: AccountVendor | null;
  accountId: string | null;
  /**
   * The team switches accounts automatically and the session is not parked on its limit: s125 then holds a confirmed
   * limit until the turn ends and switches, or writes why it could not.
   */
  autoSwitch: boolean;
}

/** The session's host and account (`OarSession.account`); a later switch in its stream wins over the session's start. */
export function useTaskAccount(
  sessionId: string | null,
  moved: AccountSwitchRecord | null,
): TaskAccount | null {
  const { live, teamId } = useLiveData();
  const sessionQ = useQuery({
    ...oarSessionQuery(sessionId),
    enabled: live && sessionId !== null,
  });
  const machines = useMachines(teamId, live).data ?? [];
  const { hosts } = useAccountHosts();
  const automatic = useAccountSwitchSettings().automatic === true;
  const session = sessionQ.data;
  if (session == null) return null;
  const host = hosts.find((row) => row.id === session.machineId) ?? null;
  const hostName =
    host?.name ?? machines.find((machine) => machine.id === session.machineId)?.name ?? null;
  const accountId =
    moved?.state === 'switched' && moved.toAccountId !== undefined
      ? moved.toAccountId
      : (session.account?.accountId ?? null);
  return {
    hostName,
    host,
    vendor: session.account?.vendor ?? vendorOfRuntime(session.runtime),
    accountId,
    autoSwitch: automatic && session.status !== 'rate_limited',
  };
}

/** A CLI runtime runs on the runner account of the same name (s119 lists a vendor's sessions by `runtime`). */
function vendorOfRuntime(runtime: string): AccountVendor | null {
  return (ACCOUNT_VENDORS as readonly string[]).includes(runtime)
    ? (runtime as AccountVendor)
    : null;
}

function accountSwitchOf(item: OarStreamDisplayItem): AccountSwitchRecord | null {
  if (item.kind !== 'lifecycle') return null;
  return accountSwitchRecordSchema.safeParse(item.payload).data ?? null;
}

export function latestAccountSwitch(
  items: readonly OarStreamDisplayItem[],
): AccountSwitchRecord | null {
  let latest: AccountSwitchRecord | null = null;
  for (const item of items) latest = accountSwitchOf(item) ?? latest;
  return latest;
}

/** True when the task's latest usage limit has no account switch record after it: no switch outcome yet. */
export function limitUnsettled(items: readonly OarStreamDisplayItem[]): boolean {
  let unsettled = false;
  for (const item of items) {
    if (accountSwitchOf(item) !== null) unsettled = false;
    else if (item.kind === 'error' && isUsageLimitPayload(item.payload)) unsettled = true;
  }
  return unsettled;
}

/** When the task's latest usage limit resets, as the runtime reported it (OAR `resetsAt`); the server resumes it then. */
export function limitResetsAt(items: readonly OarStreamDisplayItem[]): number | null {
  let resetsAt: number | null = null;
  for (const item of items) {
    if (item.kind !== 'error' || !isUsageLimitPayload(item.payload)) continue;
    const raw: unknown =
      typeof item.payload === 'object' && item.payload !== null && 'resetsAt' in item.payload
        ? item.payload.resetsAt
        : undefined;
    const at =
      typeof raw === 'string' ? Date.parse(raw) : typeof raw === 'number' ? raw : Number.NaN;
    resetsAt = Number.isFinite(at) ? at : null;
  }
  return resetsAt;
}

function labelIn(host: AccountHost | null, vendor: AccountVendor, id: string) {
  const account = host?.accounts[vendor]?.accounts.find((row) => row.id === id);
  return account === undefined ? id : accountLabel(account);
}

/** The conversation's marker rows for each finished account switch, at the time the switch happened. */
export function accountSwitchNotes(
  items: readonly OarStreamDisplayItem[],
  host: AccountHost | null,
  _t: TFunc,
): { at: number; row: ChiefStreamItem }[] {
  return items.flatMap((item) => {
    const record = accountSwitchOf(item);
    if (record?.state !== 'switched' || record.toAccountId === undefined) return [];
    const to = labelIn(host, record.vendor, record.toAccountId);
    const from = labelIn(host, record.vendor, record.fromAccountId);
    return [
      {
        at: item.at,
        row: {
          kind: 'note',
          id: `account-switch:${item.id}`,
          text: record.automatic
            ? '{from} 额度用完，已自动切换到 {to}，接着原来的对话继续'
            : '已切换到 {to}，任务重启后接着原来的对话继续',
          vars: { from, to },
        },
      },
    ];
  });
}

/** The task runs on a host that reports its accounts, so its limit notice can name the account and offer a switch. */
export function accountKnown(account: TaskAccount): boolean {
  return account.host !== null && account.vendor !== null;
}

export function TaskAccountLine({
  sessionId,
  account,
  accountLine,
}: {
  sessionId: string;
  account: TaskAccount | null;
  accountLine: string;
}) {
  const { t } = useI18n();
  const calls = useAccountCalls();
  const clock = useResetClock();
  const host = account?.host ?? null;
  const vendor = account?.vendor ?? null;
  const slot = host !== null && vendor !== null ? host.accounts[vendor] : undefined;
  const accounts = slot?.accounts ?? [];

  const singleAccountOnly =
    vendor !== null &&
    (slot?.scope === 'single_account' || accountVendorScope(vendor) === 'single_account');

  if (host === null || vendor === null || singleAccountOnly || accounts.length < 2) {
    return (
      <p
        data-testid="task-account-line"
        className="m-0 h-5 flex-none truncate px-4 text-caption leading-5 text-content-secondary"
      >
        {accountLine}
      </p>
    );
  }

  const now = Date.now();
  const onSelect = (accountId: string) => {
    if (accountId === account?.accountId) return;
    const picked = accounts.find((row) => row.id === accountId);
    const label = picked === undefined ? accountId : accountLabel(picked);
    calls.switchSessionAccount(sessionId, accountId).then(
      () => toastSuccess(t('此任务已切换到 {account}', { account: label })),
      (error: unknown) => toastError(t('未能切换此任务账号'), error),
    );
  };

  return (
    <div className="flex h-6 flex-none items-center px-4">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              data-testid="task-account-picker"
              aria-label={t('切换此任务账号')}
              className="-mx-1 inline-flex min-h-6 max-w-full items-center gap-1 rounded-(--radius-tile) px-1 text-caption leading-5 text-content-secondary transition-colors hover:bg-secondary/60 hover:text-foreground"
            />
          }
        >
          <span data-testid="task-account-line" className="truncate">
            {accountLine}
          </span>
          <ChevronDown aria-hidden className="size-3 flex-none opacity-70" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="bottom"
          className="w-72"
          data-testid="task-account-picker-menu"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('此任务使用账号')}</DropdownMenuLabel>
            {accounts.map((acc) => {
              const active = acc.id === account?.accountId;
              const word = accountStateWord(acc, t, (ts) => clock(ts, now), now, 'short');
              const window = tightestWindow(acc);
              return (
                <DropdownMenuItem
                  key={acc.id}
                  data-testid="task-account-option"
                  data-account-id={acc.id}
                  role="menuitemradio"
                  aria-checked={active}
                  disabled={pickBlocked(host, acc)}
                  onClick={() => onSelect(acc.id)}
                  className="h-auto min-h-8 gap-2 py-1.5"
                >
                  <span className="flex size-4 flex-none items-center justify-center">
                    {active && <Check aria-hidden className="size-4" />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate" title={accountLabel(acc)}>
                      {accountLabel(acc)}
                    </span>
                    {acc.plan !== undefined && (
                      <span className="truncate text-caption text-content-secondary">
                        {acc.plan}
                      </span>
                    )}
                  </span>
                  <span className="flex flex-none items-center gap-1.5 text-caption text-content-secondary">
                    {word !== null ? (
                      <span>{word}</span>
                    ) : window !== null ? (
                      <>
                        <UsageBar usedPercent={window.usedPercent} className="w-10" />
                        <UsageLeft usedPercent={window.usedPercent} />
                      </>
                    ) : null}
                  </span>
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** The host, vendor and account line under the head of a task. */
export function taskAccountLine(account: TaskAccount | null, _t: TFunc): string {
  if (account === null) return '';
  const parts = [account.hostName ?? ''];
  if (account.vendor !== null) {
    parts.push(VENDOR_MARKS[account.vendor].name);
    if (account.accountId !== null)
      parts.push(labelIn(account.host, account.vendor, account.accountId));
  }
  return parts.filter((part) => part !== '').join(' · ');
}

function SwitchAccountAction({ host, vendor }: { host: AccountHost; vendor: AccountVendor }) {
  const { t } = useI18n();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            data-testid="account-limit-switch"
            className={NOTICE_ACTION_CLS}
          />
        }
      >
        {t('切换账号')}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="top"
        className="w-80"
        data-testid="account-limit-switch-menu"
      >
        <HostAccountsMenu host={host} vendors={[vendor]} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A task out of quota on its account: when it can go on, and the way out — switch account, add one, or wait. While an
 * automatic switch waits for the turn to end it says so instead.
 */
export function AccountLimitNotice({
  account,
  record,
  rateLimited,
  switching,
  resetsAt,
}: {
  account: TaskAccount;
  /** The stream's latest account switch. */
  record: AccountSwitchRecord | null;
  rateLimited: boolean;
  /** An automatic switch waits for the turn to end. */
  switching: boolean;
  /** When the limit resets, from the limit record itself. */
  resetsAt: number | null;
}) {
  const { t } = useI18n();
  const clock = useResetClock();
  const { host, vendor, accountId } = account;
  if (vendor === null || host === null) return null;
  const vendorName = VENDOR_MARKS[vendor].name;
  // A session started before its runner reported accounts names no account: the notice names the vendor.
  const from = accountId === null ? vendorName : labelIn(host, vendor, accountId);
  if (switching)
    return (
      <NoticeLine
        testId="account-limit-notice"
        data-variant="switching"
        tone="waiting"
        waiting
        label={t('{from} 额度用完，正在自动切换账号', { from })}
      />
    );
  if (!rateLimited) return null;
  const until =
    resetsAt ??
    (accountId === null
      ? undefined
      : host.accounts[vendor]?.accounts.find((row) => row.id === accountId)?.limitedUntil);
  const now = Date.now();
  const when =
    until === undefined || until <= now
      ? t('额度恢复后继续')
      : t('{time} 恢复后继续', { time: clock(until, now) });
  if (record?.state === 'blocked' && record.reason === 'no-account')
    return (
      <NoticeLine
        testId="account-limit-notice"
        data-variant="no-account"
        tone="waiting"
        label={t('{from} 额度用完，{host} 上暂无其他可用的 {vendor} 账号，{when}', {
          from,
          host: host.name,
          vendor: vendorName,
          when,
        })}
        actions={
          <Button
            variant="ghost"
            size="sm"
            data-testid="account-limit-add"
            className={NOTICE_ACTION_CLS}
            onClick={() => openAccountDialog({ kind: 'login', vendor, hostId: host.id })}
          >
            {t('添加账号')}
          </Button>
        }
      />
    );
  if (record?.state === 'blocked' && record.reason === 'history-cannot-move')
    return (
      <NoticeLine
        testId="account-limit-notice"
        data-variant="history"
        tone="waiting"
        label={t('{from} 额度用完，这个任务的对话无法转到其他账号，{when}', { from, when })}
      />
    );
  return (
    <NoticeLine
      testId="account-limit-notice"
      data-variant="waiting"
      tone="waiting"
      label={t('{from} 额度用完，{when}', { from, when })}
      actions={<SwitchAccountAction host={host} vendor={vendor} />}
    />
  );
}
