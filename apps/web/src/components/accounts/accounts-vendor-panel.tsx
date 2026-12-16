import type {
  AccountSwitchRunningSessionsMode,
  AccountVendor,
  MachineAccountEntry,
  MachineVendorAccounts,
} from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { Check, Laptop, MoreHorizontal, Plus, Server } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useNavigate } from 'react-router';
import { useLiveData } from '../../api/provider.js';
import {
  type AccountHost,
  type AccountHosts,
  isCoordinatorHost,
  patchAccountSwitchSettings,
  useAccountCalls,
  useAccountSwitchSettings,
} from '../../api/runner-accounts.js';
import { relativeTime } from '../../board/rel-time.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { DeleteConfirm } from '../../overlay/delete-confirm.js';
import { settingsHref } from '../../settings/settings-href.js';
import { EmptyState } from '../empty-state.js';
import {
  ProviderEditorHead,
  type ProviderItem,
  SortableGrip,
  type SortableItemBind,
  SortableList,
} from '../providers/provider-panel.js';
import {
  SETTINGS_POPUP_TRIGGER_CLS,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelectTrigger,
} from '../settings-list.js';
import { ToggleSwitch } from '../toggle-switch.js';
import { AlertDialogShell } from '../ui/alert-dialog-shell.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { DIALOG_BUTTON } from '../ui/dialog-shell.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { Input } from '../ui/input.js';
import { Select, SelectContent, SelectItem, SelectValue } from '../ui/select.js';
import { toastError, toastSuccess } from '../ui/toaster.js';
import { openAccountDialog, useSwitchAccount } from './account-actions.js';
import {
  accountStateWord,
  resetsAtMs,
  UsageBar,
  UsageLeft,
  useResetClock,
} from './account-usage.js';
import {
  accountDetail,
  accountLabel,
  accountNeedsYou,
  activeAccountOf,
  needsSignIn,
  pickBlocked,
  tightestWindow,
  VENDOR_MARKS,
  visibleUsageWindows,
  windowLabel,
} from './account-vendors.js';

const NEEDS_YOU_INK = 'text-(--accent-text)';

export function vendorHosts(hosts: AccountHost[], vendor: AccountVendor) {
  const hasRunnerHost = hosts.some(
    (host) => !isCoordinatorHost(host) && host.accounts[vendor] !== undefined,
  );
  return hosts.flatMap((host) => {
    const slot = host.accounts[vendor];
    if (slot === undefined) return [];
    if (hasRunnerHost && isCoordinatorHost(host) && slot.accounts.length === 0) {
      return [];
    }
    return [{ host, slot }];
  });
}

const runnerHosts = (hosts: AccountHost[]) => hosts.filter((host) => !isCoordinatorHost(host));

/**
 * Where a vendor's accounts are and how many: the Coordinator by name, runners by count, then the accounts or 未登录.
 */
function vendorSummary(rows: { host: AccountHost; slot: MachineVendorAccounts }[], t: TFunc) {
  const runners = rows.filter(({ host }) => !isCoordinatorHost(host)).length;
  const accounts = rows.reduce((sum, row) => sum + row.slot.accounts.length, 0);
  if (
    rows.length === 1 &&
    rows[0] !== undefined &&
    isCoordinatorHost(rows[0].host) &&
    accounts === 0
  ) {
    return [t('未登录')];
  }
  return [
    ...(rows.some(({ host }) => isCoordinatorHost(host)) ? ['Coordinator'] : []),
    ...(runners === 0 ? [] : [t('{n} 台执行机', { n: runners })]),
    accounts > 0 ? t('{n} 个账号', { n: accounts }) : t('未登录'),
  ];
}

/** The vendor's row in the providers list: what needs you first, else how many hosts and accounts. */
export function accountVendorItem(
  vendor: AccountVendor,
  { hosts, runnerCount }: Pick<AccountHosts, 'hosts' | 'runnerCount'>,
  t: TFunc,
  clock: (ts: number) => string,
): ProviderItem {
  const { name, Mark } = VENDOR_MARKS[vendor];
  const rows = vendorHosts(hosts, vendor);
  let attention: string | null = null;
  let worst: number | null = null;
  for (const { host, slot } of rows) {
    if (!host.online) continue;
    const active = activeAccountOf(slot);
    if (active === null) continue;
    if (attention === null && active.state === 'limited')
      attention =
        active.limitedUntil === undefined
          ? t('{host} 额度用完', { host: host.name })
          : t('{host} 额度用完 · {time} 恢复', {
              host: host.name,
              time: clock(active.limitedUntil),
            });
    if (attention === null && active.state !== 'limited' && accountNeedsYou(host, active))
      attention = t('{host} 需要登录', { host: host.name });
    const window = tightestWindow(active);
    if (window !== null && (worst === null || window.usedPercent > worst))
      worst = window.usedPercent;
  }
  const secondary =
    rows.length === 0
      ? runnerCount === 0 && runnerHosts(hosts).length === 0
        ? t('暂无执行机')
        : t('尚未在执行机上安装')
      : (attention ?? vendorSummary(rows, t).join(' · '));
  return {
    id: `account:${vendor}`,
    name,
    Mark,
    secondary,
    statusLabel: attention ?? '',
    statusGlyph: attention === null ? 'ok' : 'warn',
    tone: attention === null ? 'ok' : 'warn',
    ...(worst === null ? {} : { aside: <UsageBar usedPercent={worst} className="w-11" /> }),
  };
}

/** A host's name over its accounts; the Coordinator is the server, which is online whenever this page is. */
function HostGroupTitle({ host }: { host: AccountHost }) {
  const { t } = useI18n();
  const Glyph = host.kind === 'local' ? Laptop : Server;
  const seen = relativeTime(host.lastSeenAt, Date.now(), t);
  const coordinator = isCoordinatorHost(host);
  return (
    <h3
      data-testid="account-host-title"
      className="m-0 flex min-w-0 items-center gap-1.5 px-2.5 text-caption font-medium text-content-secondary"
    >
      <Glyph aria-hidden className="size-3.5 flex-none" />
      <span className="truncate">{host.name}</span>
      {!coordinator && (
        <span className="flex-none font-normal">
          {host.online
            ? `· ${t('在线')}`
            : `· ${seen === '' ? t('离线') : t('离线 · {seen}', { seen })}`}
        </span>
      )}
    </h3>
  );
}

function Tag({ children, needsYou = false }: { children: ReactNode; needsYou?: boolean }) {
  return (
    <span
      data-testid="account-tag"
      data-needs-you={needsYou ? 'true' : 'false'}
      className={cn(
        'flex-none text-caption whitespace-nowrap',
        needsYou ? NEEDS_YOU_INK : 'text-content-secondary',
      )}
    >
      {children}
    </span>
  );
}

function RenameField({
  label,
  onSave,
  onDone,
}: {
  label: string;
  onSave: (next: string) => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(label);
  const commit = () => {
    const next = draft.trim();
    onDone();
    if (next !== '' && next !== label) onSave(next);
  };
  return (
    <Input
      autoFocus
      aria-label={t('账号名称')}
      data-testid="account-rename-input"
      value={draft}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commit();
        if (event.key === 'Escape') {
          event.stopPropagation();
          onDone();
        }
      }}
      className="-ml-1.5 h-7 max-w-64 rounded-(--radius-control) px-1.5 text-ui"
    />
  );
}

function UsageWindows({ account }: { account: MachineAccountEntry }) {
  const { t } = useI18n();
  const clock = useResetClock();
  const now = Date.now();
  const windows = visibleUsageWindows(account);
  if (windows.length === 0) {
    return account.state === 'signed-in' ? (
      <span data-testid="account-usage-unavailable" className="text-caption text-content-secondary">
        {t('未获取配额')}
      </span>
    ) : null;
  }
  return (
    <span className="grid grid-cols-[auto_3.5rem_auto_auto] items-center gap-x-2 gap-y-0.5 text-caption text-content-secondary">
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
              account.usage === undefined
                ? null
                : t('更新于 {time}', { time: relativeTime(account.usage.updatedAt, now, t) }),
            ]
              .filter(Boolean)
              .join(' · ')}
            className="col-span-4 grid grid-cols-subgrid items-center"
          >
            <span className="text-right whitespace-nowrap">{label}</span>
            <UsageBar usedPercent={window.usedPercent} />
            <UsageLeft usedPercent={window.usedPercent} className="text-right" />
            <span className="min-w-8 whitespace-nowrap tabular-nums">
              {resets === null ? '' : clock(resets, now)}
            </span>
          </span>
        );
      })}
    </span>
  );
}

interface RowProps {
  host: AccountHost;
  vendor: AccountVendor;
  slot: MachineVendorAccounts;
  account: MachineAccountEntry;
  automatic: boolean;
  onRemove: (account: MachineAccountEntry) => void;
  grip: ReactNode;
  bind: SortableItemBind;
}

function AccountRow({ host, vendor, slot, account, automatic, onRemove, grip, bind }: RowProps) {
  const { t } = useI18n();
  const calls = useAccountCalls();
  const switchAccount = useSwitchAccount();
  const clock = useResetClock();
  const [renaming, setRenaming] = useState(false);
  const now = Date.now();
  const active = account.id === slot.activeAccountId;
  const blocked = pickBlocked(host, account);
  const label = accountLabel(account);
  const word = accountStateWord(account, t, (ts) => clock(ts, now), now);
  const relogin = () =>
    openAccountDialog({ kind: 'login', vendor, hostId: host.id, reloginAccountId: account.id });
  const tags: ReactNode[] = [];
  if (account.state === 'signed-out' || account.state === 'expired' || account.state === 'limited')
    tags.push(
      <Tag key="state" needsYou={accountNeedsYou(host, account)}>
        {word}
      </Tag>,
    );
  if (automatic && account.paused) tags.push(<Tag key="paused">{t('已暂停')}</Tag>);
  if (
    automatic &&
    account.cooldownUntil !== undefined &&
    account.cooldownUntil > now &&
    account.state !== 'limited'
  )
    tags.push(
      <Tag key="cooldown">{t('冷却至 {time}', { time: clock(account.cooldownUntil, now) })}</Tag>,
    );
  const detail = accountDetail(account);
  const usage = needsSignIn(account) ? (
    host.online ? (
      <Button
        variant="link"
        size="sm"
        data-testid="account-relogin"
        className="h-auto p-0 text-ui text-content-secondary underline underline-offset-3 hover:text-foreground"
        onClick={relogin}
      >
        {t('重新登录')}
      </Button>
    ) : null
  ) : account.state === 'unknown' ? (
    <span className="text-caption text-content-secondary">{t('未检查')}</span>
  ) : (
    <UsageWindows account={account} />
  );
  const rename = (next: string) =>
    calls
      .patch(host.id, vendor, account.id, { label: next })
      .catch((error: unknown) => toastError(t('名称未能保存，已恢复原来的名称。'), error));
  const togglePause = () =>
    calls
      .patch(host.id, vendor, account.id, { paused: !account.paused })
      .catch((error: unknown) => toastError(t('设置未能保存，请重试。'), error));
  return (
    <div
      ref={bind.rowRef}
      style={bind.style}
      {...bind.rowListeners}
      data-testid="account-row"
      data-account-id={account.id}
      data-active={active ? 'true' : undefined}
      data-state={account.state}
      data-dragging={bind.dragging ? 'true' : undefined}
      className={cn(
        'group/row relative flex min-h-14 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-(--radius-control) py-1.5 pr-1 pl-0.5',
        bind.dragging
          ? 'z-10 cursor-grabbing bg-popover shadow-(--popover-edge)'
          : !blocked && 'hover:bg-sidebar-hover',
      )}
    >
      {grip}
      <span className="flex min-w-36 flex-1 items-center gap-2">
        <span className="flex size-4 flex-none items-center justify-center text-foreground">
          {active && <Check aria-label={t('当前账号')} className="size-4" />}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2">
            {renaming ? (
              <RenameField
                label={account.label}
                onSave={rename}
                onDone={() => setRenaming(false)}
              />
            ) : (
              <button
                type="button"
                ref={bind.activatorRef}
                {...bind.activatorProps}
                data-testid="account-pick"
                aria-disabled={blocked ? true : undefined}
                aria-label={t('设为当前：{name}', { name: label })}
                onClick={() => {
                  if (!blocked) switchAccount(host, vendor, account.id);
                }}
                className={cn(
                  'min-w-0 truncate text-left text-ui outline-none after:absolute after:inset-0 after:rounded-(--radius-control) focus-visible:after:ring-2 focus-visible:after:ring-(--focus-ring)',
                  blocked
                    ? 'cursor-default text-content-secondary'
                    : 'cursor-pointer text-foreground',
                )}
                title={label}
              >
                {label}
              </button>
            )}
            {tags}
          </span>
          {detail !== '' && (
            <span
              data-testid="account-detail"
              className="truncate text-caption text-content-secondary"
              title={detail}
            >
              {detail}
            </span>
          )}
        </span>
      </span>
      <span className="relative ml-auto flex flex-none items-center gap-1 pl-6 @lg:pl-0">
        {usage}
        <AccountRowMenu
          host={host}
          account={account}
          label={label}
          automatic={automatic}
          onRename={() => setRenaming(true)}
          onRelogin={relogin}
          onTogglePause={togglePause}
          onRemove={() => onRemove(account)}
        />
      </span>
    </div>
  );
}

function AccountRowMenu({
  host,
  account,
  label,
  automatic,
  onRename,
  onRelogin,
  onTogglePause,
  onRemove,
}: {
  host: AccountHost;
  account: MachineAccountEntry;
  label: string;
  automatic: boolean;
  onRename: () => void;
  onRelogin: () => void;
  onTogglePause: () => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const off = !host.online;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="account-more"
            aria-label={t('{name} 的更多操作', { name: label })}
            className="relative text-content-secondary pointer-coarse:size-11"
          />
        }
      >
        <MoreHorizontal aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52" data-testid="account-more-menu">
        {off && (
          <p className="m-0 px-2.5 pt-2 pb-1 text-caption text-content-secondary">
            {t('{host} 离线，暂时不能修改', { host: host.name })}
          </p>
        )}
        <DropdownMenuItem disabled={off} data-testid="account-rename" onClick={onRename}>
          {t('重命名')}
        </DropdownMenuItem>
        {needsSignIn(account) && (
          <DropdownMenuItem disabled={off} data-testid="account-menu-relogin" onClick={onRelogin}>
            {t('重新登录')}
          </DropdownMenuItem>
        )}
        {automatic && (
          <DropdownMenuItem disabled={off} data-testid="account-pause" onClick={onTogglePause}>
            {account.paused ? t('恢复自动切换') : t('暂停自动切换')}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={off}
          variant="destructive"
          data-testid="account-remove"
          onClick={onRemove}
        >
          {t('移除…')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function HostGroup({
  host,
  vendor,
  slot,
  automatic,
  hideTitle = false,
  onRemove,
}: {
  host: AccountHost;
  vendor: AccountVendor;
  slot: MachineVendorAccounts;
  automatic: boolean;
  hideTitle?: boolean;
  onRemove: (host: AccountHost, account: MachineAccountEntry) => void;
}) {
  const { t } = useI18n();
  const calls = useAccountCalls();
  return (
    <section
      data-testid="account-host"
      data-host-id={host.id}
      className="flex min-w-0 flex-col gap-1"
    >
      {!hideTitle && <HostGroupTitle host={host} />}
      {slot.accounts.length === 0 ? (
        <div
          data-testid="account-host-empty"
          className="flex min-h-12 items-center justify-between gap-3 rounded-(--radius-control) px-2.5 py-2 text-ui text-content-secondary"
        >
          <span>{t('未登录')}</span>
          <Button
            variant="secondary"
            size="sm"
            data-testid="account-host-add"
            disabled={!host.online}
            onClick={() => openAccountDialog({ kind: 'login', vendor, hostId: host.id })}
          >
            <Plus aria-hidden data-icon="inline-start" />
            {t('添加账号')}
          </Button>
        </div>
      ) : (
        <SortableList
          items={slot.accounts}
          getId={(account) => account.id}
          getName={(account) => accountLabel(account)}
          onReorder={(ids) =>
            calls
              .reorder(host.id, vendor, ids)
              .catch((error: unknown) => toastError(t('顺序未能保存，已恢复原来的顺序。'), error))
          }
          className="@container flex flex-col gap-0.5"
          renderItem={(account, bind) => (
            <AccountRow
              host={host}
              vendor={vendor}
              slot={slot}
              account={account}
              automatic={automatic}
              onRemove={(target) => onRemove(host, target)}
              grip={<SortableGrip dragging={bind.dragging} testId="account-drag-grip" />}
              bind={bind}
            />
          )}
        />
      )}
    </section>
  );
}

/** A subscription vendor's accounts on every host (Settings › 模型 › 服务商): one group per host, each row a login. */
export function AccountVendorDetail({
  vendor,
  accountHosts,
}: {
  vendor: AccountVendor;
  accountHosts: Pick<AccountHosts, 'hosts' | 'runnerCount'>;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const calls = useAccountCalls();
  const settings = useAccountSwitchSettings();
  const [removing, setRemoving] = useState<{
    host: AccountHost;
    account: MachineAccountEntry;
  } | null>(null);
  const { name, Mark } = VENDOR_MARKS[vendor];
  const rows = vendorHosts(accountHosts.hosts, vendor);
  const head = (
    <ProviderEditorHead
      Mark={Mark}
      name={name}
      kind={rows.length === 0 ? [t('订阅')] : [t('订阅'), ...vendorSummary(rows, t)]}
      aside={
        rows.length === 0 ? undefined : (
          <Button
            variant="secondary"
            size="sm"
            data-testid="account-add"
            onClick={() => openAccountDialog({ kind: 'login', vendor })}
          >
            <Plus aria-hidden data-icon="inline-start" />
            {t('添加账号')}
          </Button>
        )
      }
    />
  );
  if (rows.length === 0) {
    const noRunners =
      accountHosts.runnerCount === 0 && runnerHosts(accountHosts.hosts).length === 0;
    return (
      <>
        {head}
        <EmptyState
          testId="account-vendor-empty"
          icon={Server}
          title={noRunners ? t('暂无执行机') : t('尚未在执行机上安装 {vendor}', { vendor: name })}
          {...(noRunners
            ? {
                description: t('订阅账号登录在执行机上'),
                action: {
                  label: t('添加执行机'),
                  onClick: () => navigate(settingsHref('machines')),
                  testId: 'account-add-runner',
                },
              }
            : {})}
        />
      </>
    );
  }
  const target = removing;
  const targetSlot = target === null ? undefined : target.host.accounts[vendor];
  const targetActive = target !== null && targetSlot?.activeAccountId === target.account.id;
  const nextActive =
    target !== null && targetActive && targetSlot !== undefined
      ? (targetSlot.accounts.find((row) => row.id !== target.account.id) ?? null)
      : null;
  return (
    <>
      {head}
      <div
        data-testid="account-vendor"
        data-vendor={vendor}
        className="flex min-w-0 flex-col gap-4"
      >
        {rows.map(({ host, slot }) => (
          <HostGroup
            key={host.id}
            host={host}
            vendor={vendor}
            slot={slot}
            automatic={settings.automatic === true}
            hideTitle={rows.length === 1 && isCoordinatorHost(host)}
            onRemove={(group, account) => setRemoving({ host: group, account })}
          />
        ))}
      </div>
      <DeleteConfirm
        title={t('移除账号？')}
        ariaLabel={t('移除账号')}
        name={target?.account.label ?? ''}
        consequence={
          target === null
            ? ''
            : [
                t('{host} 上的 {vendor} 账号会退出登录，登录目录一并删除。', {
                  host: target.host.name,
                  vendor: name,
                }),
                targetActive
                  ? nextActive !== null
                    ? t('它是当前账号，移除后 {host} 自动改用 {next}。', {
                        host: target.host.name,
                        next: accountLabel(nextActive),
                      })
                    : t('它是当前账号，移除后 {host} 将没有可用的 {vendor} 账号。', {
                        host: target.host.name,
                        vendor: name,
                      })
                  : '',
              ].join('')
        }
        confirmLabel={t('移除')}
        open={target !== null}
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          setRemoving(null);
          if (target === null) return;
          const { host, account } = target;
          calls.remove(host.id, vendor, account.id).then(
            () => toastSuccess(t('已移除 {name}', { name: account.label })),
            (error: unknown) => toastError(t('未能移除账号，请重试。'), error),
          );
        }}
      />
    </>
  );
}

const RUNNING_OPTIONS: { value: AccountSwitchRunningSessionsMode; label: string }[] = [
  { value: 'ask', label: '先问我（空闲的直接重启）' },
  { value: 'restart', label: '总是重启' },
  { value: 'keep', label: '不重启' },
];

/** The team's account-switching settings under the providers list. */
export function AccountSwitchSettings() {
  const { t } = useI18n();
  const client = useQueryClient();
  const { teamId } = useLiveData();
  const settings = useAccountSwitchSettings();
  const [confirming, setConfirming] = useState(false);
  const save = (body: Parameters<typeof patchAccountSwitchSettings>[2]) => {
    if (teamId === undefined) return;
    patchAccountSwitchSettings(client, teamId, body).catch((error: unknown) =>
      toastError(t('设置未能保存，已恢复原来的设置。'), error),
    );
  };
  const running = RUNNING_OPTIONS.find((option) => option.value === settings.runningSessions);
  return (
    <SettingsSection title={t('账号切换')} testId="account-switch-settings">
      <SettingsCard>
        <SettingsRow label={t('切换后，运行中的任务')} testId="account-switch-running">
          <Select
            value={settings.runningSessions}
            onValueChange={(next) => {
              if (next !== null)
                save({ accountSwitchRunningSessions: next as AccountSwitchRunningSessionsMode });
            }}
          >
            <SettingsSelectTrigger
              size="sm"
              data-variant="secondary"
              data-testid="account-switch-running-select"
              className={cn(SETTINGS_POPUP_TRIGGER_CLS, 'max-w-full')}
            >
              <SelectValue>{running === undefined ? '' : t(running.label)}</SelectValue>
            </SettingsSelectTrigger>
            <SelectContent
              align="end"
              alignItemWithTrigger={false}
              className="w-auto min-w-(--anchor-width)"
            >
              {RUNNING_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {t(option.label)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
        {settings.automatic !== null && (
          <SettingsRow label={t('额度用完时自动切换账号')} testId="account-switch-automatic">
            <Badge variant="secondary" className="font-normal">
              Beta
            </Badge>
            <ToggleSwitch
              data-testid="account-switch-automatic-toggle"
              aria-label={t('额度用完时自动切换账号')}
              checked={settings.automatic}
              onCheckedChange={(on) => {
                if (on) setConfirming(true);
                else save({ automaticAccountSwitching: false });
              }}
            />
          </SettingsRow>
        )}
      </SettingsCard>
      <AlertDialogShell
        title={t('开启自动切换？')}
        ariaLabel={t('开启自动切换')}
        size="s"
        open={confirming}
        onClose={() => setConfirming(false)}
        footer={
          <>
            <Button
              variant="secondary"
              className={DIALOG_BUTTON}
              onClick={() => setConfirming(false)}
            >
              {t('取消')}
            </Button>
            <Button
              variant="primary"
              className={DIALOG_BUTTON}
              data-testid="account-switch-automatic-confirm"
              onClick={() => {
                setConfirming(false);
                save({ automaticAccountSwitching: true });
              }}
            >
              {t('开启')}
            </Button>
          </>
        }
      >
        <p className="m-0 text-ui text-content-secondary">
          {t(
            '某个账号额度用完时，Cairn 在同一台执行机上换到同一服务商的下一个可用账号：等当前这一轮结束，重启任务，接着原来的对话继续。已暂停、冷却中或没有额度的账号会跳过。',
          )}
        </p>
      </AlertDialogShell>
    </SettingsSection>
  );
}
