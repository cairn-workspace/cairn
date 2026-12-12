import {
  ACCOUNT_VENDORS,
  type AccountSwitchRecord,
  type AccountVendor,
  accountSwitchRecordSchema,
} from '@cairn/shared';
import { useQuery } from '@tanstack/react-query';
import { useMachines } from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import {
  type AccountHost,
  oarSessionQuery,
  useAccountHosts,
  useAccountSwitchSettings,
} from '../../api/runner-accounts.js';
import type { ChiefStreamItem } from '../../fixtures/records.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { isUsageLimitPayload, type OarStreamDisplayItem } from '../../oar/stream-model.js';
import { NOTICE_ACTION_CLS, NoticeLine } from '../chat/notice-line.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { openAccountDialog } from './account-actions.js';
import { HostAccountsMenu } from './account-switch-menu.js';
import { useResetClock } from './account-usage.js';
import { accountLabel, VENDOR_MARKS } from './account-vendors.js';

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

function labelIn(host: AccountHost | null, vendor: AccountVendor, id: string, t: TFunc) {
  const account = host?.accounts[vendor]?.accounts.find((row) => row.id === id);
  return account === undefined ? id : accountLabel(account, t);
}

/** The conversation's marker rows for each finished account switch, at the time the switch happened. */
export function accountSwitchNotes(
  items: readonly OarStreamDisplayItem[],
  host: AccountHost | null,
  t: TFunc,
): { at: number; row: ChiefStreamItem }[] {
  return items.flatMap((item) => {
    const record = accountSwitchOf(item);
    if (record?.state !== 'switched' || record.toAccountId === undefined) return [];
    const to = labelIn(host, record.vendor, record.toAccountId, t);
    const from = labelIn(host, record.vendor, record.fromAccountId, t);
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

/** The host, vendor and account line under the head of a task. */
export function taskAccountLine(account: TaskAccount | null, t: TFunc): string {
  if (account === null) return '';
  const parts = [account.hostName ?? ''];
  if (account.vendor !== null) {
    parts.push(VENDOR_MARKS[account.vendor].name);
    if (account.accountId !== null)
      parts.push(labelIn(account.host, account.vendor, account.accountId, t));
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
  const from = accountId === null ? vendorName : labelIn(host, vendor, accountId, t);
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
