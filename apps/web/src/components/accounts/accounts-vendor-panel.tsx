import type {
  AccountSwitchRunningSessionsMode,
  AccountVendor,
  MachineAccountEntry,
  MachineVendorAccounts,
  ProviderRecord,
} from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { MoreHorizontal, Plus, Server } from 'lucide-react';
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useLiveData } from '../../api/provider.js';
import {
  type AccountHost,
  type AccountHosts,
  isCoordinatorHost,
  patchAccountSwitchSettings,
  useAccountCalls,
  useAccountSwitchSettings,
  useGlobalPriorityOrder,
} from '../../api/runner-accounts.js';
import { relativeTime } from '../../board/rel-time.js';
import { useFocusReturn } from '../../hooks/focus-return.js';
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
import { SettingsSelectTrigger } from '../settings-list.js';
import { ToggleSwitch } from '../toggle-switch.js';
import { AlertDialogShell } from '../ui/alert-dialog-shell.js';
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
import { Separator } from '../ui/separator.js';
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
  type AccountIdentity,
  type AccountPlace,
  accountDetail,
  accountIdentities,
  accountLabel,
  accountNeedsYou,
  activeAccountOf,
  HARNESS_TIER_META,
  needsSignIn,
  pickBlocked,
  providerMatchesVendor,
  tightestWindow,
  VENDOR_MARKS,
  vendorTierOf,
  visibleUsageWindows,
  windowLabel,
} from './account-vendors.js';

const NEEDS_YOU_INK = 'text-(--accent-text)';

const RUNNING_OPTIONS: { value: AccountSwitchRunningSessionsMode; label: string }[] = [
  { value: 'ask', label: '先问我（空闲的直接重启）' },
  { value: 'restart', label: '总是重启' },
  { value: 'keep', label: '不重启' },
];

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

function vendorSummary(rows: { host: AccountHost; slot: MachineVendorAccounts }[], t: TFunc) {
  const runners = rows.filter(({ host }) => !isCoordinatorHost(host)).length;
  const accounts = accountIdentities(rows).length;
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
    attention ??
    (rows.length === 0
      ? runnerCount === 0 && runnerHosts(hosts).length === 0
        ? t('暂无执行机')
        : t('尚未在执行机上安装')
      : vendorSummary(rows, t).join(' · '));
  return {
    id: `account:${vendor}`,
    name,
    secondary,
    Mark,
    statusLabel: attention ?? '',
    statusGlyph: attention === null ? 'ok' : 'warn',
    tone: attention === null ? 'ok' : 'warn',
    ...(worst === null ? {} : { aside: <UsageBar usedPercent={worst} className="w-11" /> }),
  };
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
    <span className="grid max-w-full grid-cols-[auto_3.5rem_auto_auto] items-center gap-x-2 gap-y-0.5 text-caption text-content-secondary">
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
            <UsageLeft usedPercent={window.usedPercent} className="text-right tabular-nums" />
            <span className="min-w-7 whitespace-nowrap tabular-nums">
              {resets === null ? '' : clock(resets, now)}
            </span>
          </span>
        );
      })}
    </span>
  );
}

const hostNames = (places: readonly AccountPlace[], t: TFunc) =>
  [...new Set(places.map((place) => place.host.name))].join(t('、'));

function onHosts(
  part: readonly AccountPlace[],
  whole: readonly AccountPlace[],
  t: TFunc,
  bare: string,
  scoped: (hosts: string) => string,
): string {
  return part.length === whole.length ? bare : scoped(hostNames(part, t));
}

function PlaceLine({
  place,
  word,
  onRelogin,
}: {
  place: AccountPlace;
  word: string;
  onRelogin?: () => void;
}) {
  const { t } = useI18n();
  return (
    <span
      data-testid="account-place-line"
      data-host-id={place.host.id}
      className="flex min-w-0 items-center gap-1 text-caption text-content-secondary"
    >
      <span className="min-w-0 truncate" title={`${place.host.name} ${word}`}>
        {place.host.name} {word}
      </span>
      {onRelogin !== undefined && (
        <>
          <span aria-hidden>·</span>
          <Button
            variant="link"
            size="sm"
            data-testid="account-relogin"
            className="h-auto flex-none p-0 text-caption text-content-secondary underline underline-offset-3 hover:text-foreground"
            onClick={onRelogin}
          >
            {t('重新登录')}
          </Button>
        </>
      )}
    </span>
  );
}

interface RowProps {
  vendor: AccountVendor;
  identity: AccountIdentity;
  vendorHostCount: number;
  automatic: boolean;
  onRemove: (identity: AccountIdentity) => void;
  grip: ReactNode;
  bind: SortableItemBind;
  onPromotePrimary?: () => void;
}

function AccountRow({
  vendor,
  identity,
  vendorHostCount,
  automatic,
  onRemove,
  grip,
  bind,
  onPromotePrimary,
}: RowProps) {
  const { t } = useI18n();
  const calls = useAccountCalls();
  const switchAccount = useSwitchAccount();
  const clock = useResetClock();
  const [renaming, setRenaming] = useState(false);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const bindRowRef = bind.rowRef;
  const setRow = useCallback(
    (node: HTMLDivElement | null) => {
      rowRef.current = node;
      bindRowRef(node);
    },
    [bindRowRef],
  );
  useFocusReturn(
    renaming,
    () => rowRef.current?.querySelector<HTMLElement>('[data-testid="account-pick"]') ?? null,
  );
  const now = Date.now();
  const { lead, places } = identity;
  const account = lead.account;
  const lone = places.length === 1 && vendorHostCount <= 1;
  const online = places.filter((place) => place.host.online);
  const isActive = (place: AccountPlace) => place.slot.activeAccountId === place.account.id;
  const active = places.some(isActive);
  const blocked = places.every((place) => pickBlocked(place.host, place.account));
  const label = accountLabel(account);
  const word = accountStateWord(account, t, (ts) => clock(ts, now), now);
  const relogin = (place: AccountPlace) => () =>
    openAccountDialog({
      kind: 'login',
      vendor,
      hostId: place.host.id,
      reloginAccountId: place.account.id,
    });
  const live = online.filter((place) => place.account.state === 'signed-in');
  const current = live.filter(isActive);
  const tags: ReactNode[] = [];
  if (current.length > 0) {
    tags.push(
      <span
        key="active"
        data-testid="account-tag"
        className="flex-none text-caption font-medium whitespace-nowrap text-running-text"
      >
        {onHosts(current, live, t, t('当前使用'), (hosts) => t('{hosts} 当前使用', { hosts }))}
      </span>,
    );
  }
  const limited = places.find((place) => place.account.state === 'limited');
  const stateWord = lone
    ? needsSignIn(account) || account.state === 'limited'
      ? word
      : null
    : limited === undefined
      ? null
      : accountStateWord(limited.account, t, (ts) => clock(ts, now), now);
  if (stateWord !== null)
    tags.push(
      <Tag key="state" needsYou>
        {stateWord}
      </Tag>,
    );
  const paused = places.filter((place) => place.account.paused);
  if (automatic && paused.length > 0)
    tags.push(
      <Tag key="paused">
        {onHosts(paused, places, t, t('已暂停'), (hosts) => t('{hosts} 已暂停', { hosts }))}
      </Tag>,
    );
  const cooling = places.filter(
    (place) =>
      place.account.cooldownUntil !== undefined &&
      place.account.cooldownUntil > now &&
      place.account.state !== 'limited',
  );
  const coolUntil = Math.max(...cooling.map((place) => place.account.cooldownUntil ?? 0));
  if (automatic && cooling.length > 0)
    tags.push(
      <Tag key="cooldown">
        {onHosts(cooling, places, t, t('冷却至 {time}', { time: clock(coolUntil, now) }), (hosts) =>
          t('{hosts} 冷却至 {time}', { hosts, time: clock(coolUntil, now) }),
        )}
      </Tag>,
    );
  const detail = accountDetail(account);
  const working = online.filter((place) => !needsSignIn(place.account));
  const hostMeta =
    working.length > 0 && working.length < vendorHostCount ? hostNames(working, t) : '';
  const metaText = [detail, hostMeta].filter((part) => part !== '').join(' · ');
  const lines = places.flatMap((place) => {
    if (!place.host.online && !isCoordinatorHost(place.host)) {
      const seen = relativeTime(place.host.lastSeenAt, now, t);
      return [
        <PlaceLine
          key={`${place.host.id}:${place.account.id}`}
          place={place}
          word={seen === '' ? t('离线') : t('离线 · {seen}', { seen })}
        />,
      ];
    }
    if (lone || !needsSignIn(place.account)) return [];
    return [
      <PlaceLine
        key={`${place.host.id}:${place.account.id}`}
        place={place}
        word={accountStateWord(place.account, t, (ts) => clock(ts, now), now) ?? ''}
        onRelogin={relogin(place)}
      />,
    ];
  });
  const usage = needsSignIn(account) ? (
    lone && lead.host.online ? (
      <Button
        variant="link"
        size="sm"
        data-testid="account-relogin"
        className="h-auto p-0 text-caption text-content-secondary underline underline-offset-3 hover:text-foreground"
        onClick={relogin(lead)}
      >
        {t('重新登录')}
      </Button>
    ) : null
  ) : account.state === 'unknown' ? (
    <span className="text-caption text-content-secondary">{t('未检查')}</span>
  ) : (
    <UsageWindows account={account} />
  );
  const eachOnline = (call: (place: AccountPlace) => Promise<unknown>) =>
    Promise.all(online.map(call));
  const rename = (next: string) =>
    eachOnline((place) =>
      calls.patch(place.host.id, vendor, place.account.id, { label: next }),
    ).catch((error: unknown) => toastError(t('名称未能保存，已恢复原来的名称。'), error));
  const togglePause = () =>
    eachOnline((place) =>
      calls.patch(place.host.id, vendor, place.account.id, { paused: paused.length === 0 }),
    ).catch((error: unknown) => toastError(t('设置未能保存，请重试。'), error));
  const reloginTargets = online.filter((place) => needsSignIn(place.account));
  return (
    <div
      ref={setRow}
      style={bind.style}
      {...bind.rowListeners}
      data-testid="account-row"
      data-account-id={account.id}
      data-host-id={lead.host.id}
      data-active={active ? 'true' : undefined}
      data-state={account.state}
      data-dragging={bind.dragging ? 'true' : undefined}
      className={cn(
        'group/row relative flex min-h-12 min-w-0 items-center gap-1.5 rounded-(--radius-control) py-1.5 pr-1 pl-0.5',
        bind.dragging
          ? 'z-10 cursor-grabbing bg-popover shadow-(--popover-edge)'
          : !blocked && 'hover:bg-sidebar-hover',
      )}
    >
      {grip}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 pl-0.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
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
                  for (const place of places)
                    if (!pickBlocked(place.host, place.account))
                      switchAccount(place.host, vendor, place.account.id);
                }}
                className={cn(
                  'min-w-0 truncate text-left text-ui font-medium outline-none after:absolute after:inset-0 after:rounded-(--radius-control)',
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
          <span className="relative flex flex-none items-center">
            <AccountRowMenu
              places={places}
              label={label}
              automatic={automatic}
              paused={paused.length > 0}
              onPromotePrimary={onPromotePrimary}
              onRename={() => setRenaming(true)}
              onRelogin={
                reloginTargets.length === 1 ? relogin(reloginTargets[0] as AccountPlace) : undefined
              }
              onTogglePause={togglePause}
              onRemove={() => onRemove(identity)}
            />
          </span>
        </div>
        {(metaText !== '' || usage !== null) && (
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1">
            {metaText !== '' && (
              <span
                className="flex min-w-0 items-center gap-1 text-caption text-content-secondary"
                title={metaText}
              >
                {detail !== '' && (
                  <span data-testid="account-detail" className="min-w-0 truncate">
                    {detail}
                  </span>
                )}
                {detail !== '' && hostMeta !== '' && <span aria-hidden>·</span>}
                {hostMeta !== '' && (
                  <span data-testid="account-host-meta" className="min-w-0 truncate">
                    {hostMeta}
                  </span>
                )}
              </span>
            )}
            {usage !== null && (
              <span className="relative ml-auto flex max-w-full flex-none items-center">
                {usage}
              </span>
            )}
          </div>
        )}
        {lines.length > 0 && <div className="flex min-w-0 flex-col gap-0.5">{lines}</div>}
      </div>
    </div>
  );
}

function ApiKeyPriorityRow({
  provider,
  grip,
  bind,
  onOpen,
  onPromotePrimary,
}: {
  provider: ProviderRecord;
  grip: ReactNode;
  bind: SortableItemBind;
  onOpen?: () => void;
  onPromotePrimary: () => void;
}) {
  const { t } = useI18n();
  const detail =
    provider.models.length > 0
      ? `${t('API Key 兜底')} · ${t('{n} 个模型', { n: provider.models.length })}`
      : t('API Key 兜底');
  return (
    <div
      ref={bind.rowRef}
      style={bind.style}
      {...bind.rowListeners}
      data-testid="account-apikey-row"
      data-dragging={bind.dragging ? 'true' : undefined}
      className={cn(
        'group/row relative flex min-h-12 min-w-0 items-center gap-1.5 rounded-(--radius-control) py-1.5 pr-1 pl-0.5',
        bind.dragging
          ? 'z-10 cursor-grabbing bg-popover shadow-(--popover-edge)'
          : 'hover:bg-sidebar-hover',
      )}
    >
      {grip}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 pl-0.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <button
            type="button"
            ref={bind.activatorRef}
            {...bind.activatorProps}
            onClick={onOpen}
            className="min-w-0 cursor-pointer truncate text-left text-ui font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-(--radius-control)"
          >
            {provider.label}
          </button>
          <span className="relative flex flex-none items-center">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('{name} 的更多操作', { name: provider.label })}
                    className="relative text-content-secondary pointer-coarse:size-11"
                  />
                }
              >
                <MoreHorizontal aria-hidden />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem onClick={onPromotePrimary}>{t('设为首位')}</DropdownMenuItem>
                {onOpen !== undefined && (
                  <DropdownMenuItem onClick={onOpen}>{t('打开配置')}</DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </div>
        <span className="truncate text-caption text-content-secondary">{detail}</span>
      </div>
    </div>
  );
}

function AccountRowMenu({
  places,
  label,
  automatic,
  paused,
  onPromotePrimary,
  onRename,
  onRelogin,
  onTogglePause,
  onRemove,
}: {
  places: readonly AccountPlace[];
  label: string;
  automatic: boolean;
  paused: boolean;
  onPromotePrimary?: () => void;
  onRename: () => void;
  onRelogin?: () => void;
  onTogglePause: () => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const off = places.every((place) => !place.host.online);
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
            {t('{host} 离线，暂时不能修改', { host: hostNames(places, t) })}
          </p>
        )}
        {onPromotePrimary !== undefined && (
          <DropdownMenuItem
            disabled={off}
            data-testid="account-promote-primary"
            onClick={onPromotePrimary}
          >
            {t('设为首位')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem disabled={off} data-testid="account-rename" onClick={onRename}>
          {t('重命名')}
        </DropdownMenuItem>
        {onRelogin !== undefined && (
          <DropdownMenuItem data-testid="account-menu-relogin" onClick={onRelogin}>
            {t('重新登录')}
          </DropdownMenuItem>
        )}
        {automatic && (
          <DropdownMenuItem disabled={off} data-testid="account-pause" onClick={onTogglePause}>
            {paused ? t('恢复自动切换') : t('暂停自动切换')}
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

function removalConsequence(identity: AccountIdentity, vendor: string, t: TFunc): string {
  const online = identity.places.filter((place) => place.host.online);
  const offline = identity.places.filter((place) => !place.host.online);
  const hostsByNext = new Map<string | null, AccountPlace[]>();
  for (const place of online) {
    if (place.slot.activeAccountId !== place.account.id) continue;
    const next = place.slot.accounts.find((row) => row.id !== place.account.id);
    const key = next === undefined ? null : accountLabel(next);
    hostsByNext.set(key, [...(hostsByNext.get(key) ?? []), place]);
  }
  return [
    online.length === 0
      ? ''
      : t('{host} 上的 {vendor} 账号会退出登录，登录目录一并删除。', {
          host: hostNames(online, t),
          vendor,
        }),
    ...[...hostsByNext].map(([next, places]) =>
      next === null
        ? t('它是当前账号，移除后 {host} 将没有可用的 {vendor} 账号。', {
            host: hostNames(places, t),
            vendor,
          })
        : t('它是当前账号，移除后 {host} 自动改用 {next}。', {
            host: hostNames(places, t),
            next,
          }),
    ),
    offline.length === 0
      ? ''
      : t('{host} 离线，这次不会移除那里的登录。', { host: hostNames(offline, t) }),
  ].join('');
}

type UnifiedPriorityEntry =
  | {
      readonly key: string;
      readonly kind: 'account';
      readonly identity: AccountIdentity;
    }
  | {
      readonly key: string;
      readonly kind: 'apikey';
      readonly provider: ProviderRecord;
    };

export function AccountVendorDetail({
  vendor,
  accountHosts,
  providers = [],
  onOpenProvider,
  onAddProvider,
}: {
  vendor: AccountVendor;
  accountHosts: Pick<AccountHosts, 'hosts' | 'runnerCount'>;
  providers?: readonly ProviderRecord[];
  onOpenProvider?: (providerId: string) => void;
  onAddProvider?: () => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const { live, teamId } = useLiveData();
  const navigate = useNavigate();
  const calls = useAccountCalls();
  const settings = useAccountSwitchSettings();
  const [confirmingSwitch, setConfirmingSwitch] = useState(false);
  const { order: globalOrder, setOrder: setGlobalOrder } = useGlobalPriorityOrder(vendor);
  const [removing, setRemoving] = useState<AccountIdentity | null>(null);

  const saveSwitch = (body: Parameters<typeof patchAccountSwitchSettings>[2]) => {
    if (live && teamId === undefined) return;
    patchAccountSwitchSettings(client, live ? (teamId ?? '') : '', body).catch((error: unknown) =>
      toastError(t('设置未能保存，已恢复原来的设置。'), error),
    );
  };

  const runningOption = RUNNING_OPTIONS.find((option) => option.value === settings.runningSessions);
  const { name, Mark } = VENDOR_MARKS[vendor];
  const tierMeta = HARNESS_TIER_META[vendorTierOf(vendor)];
  const rows = vendorHosts(accountHosts.hosts, vendor);
  const matchedProviders = useMemo(
    () =>
      providers.filter((provider) =>
        providerMatchesVendor(provider.providerId, provider.label, vendor),
      ),
    [providers, vendor],
  );

  const identities = useMemo(() => accountIdentities(rows), [rows]);
  const rawPriorityEntries = useMemo<UnifiedPriorityEntry[]>(() => {
    const accountItems: UnifiedPriorityEntry[] = identities.map((identity) => ({
      key: `acct:${identity.key}`,
      kind: 'account' as const,
      identity,
    }));
    const keyItems: UnifiedPriorityEntry[] = matchedProviders.map((provider) => ({
      key: `apikey:${provider.id}`,
      kind: 'apikey' as const,
      provider,
    }));
    return [...accountItems, ...keyItems];
  }, [identities, matchedProviders]);

  const priorityEntries = useMemo(() => {
    if (globalOrder === null || globalOrder.length === 0) return rawPriorityEntries;
    const byKey = new Map(rawPriorityEntries.map((item) => [item.key, item]));
    const ordered: UnifiedPriorityEntry[] = [];
    for (const key of globalOrder) {
      const hit = byKey.get(key);
      if (hit !== undefined) {
        ordered.push(hit);
        byKey.delete(key);
      }
    }
    return [...ordered, ...byKey.values()];
  }, [rawPriorityEntries, globalOrder]);

  const reorderGlobal = (nextKeys: string[]) => {
    const prevOrder = globalOrder;
    setGlobalOrder(nextKeys);
    const byKey = new Map(priorityEntries.map((entry) => [entry.key, entry]));
    for (const { host, slot } of rows) {
      if (!host.online || slot.accounts.length < 2) continue;
      const hostIds = nextKeys.flatMap((key) => {
        const entry = byKey.get(key);
        return entry?.kind !== 'account'
          ? []
          : entry.identity.places.flatMap((place) =>
              place.host.id === host.id ? [place.account.id] : [],
            );
      });
      const unchanged = hostIds.every((id, index) => slot.accounts[index]?.id === id);
      if (hostIds.length === slot.accounts.length && !unchanged) {
        void calls.reorder(host.id, vendor, hostIds).catch((error: unknown) => {
          setGlobalOrder(prevOrder);
          toastError(t('顺序未能保存，已恢复原来的顺序。'), error);
        });
      }
    }
  };

  const promoteKeyToPrimary = (entry: UnifiedPriorityEntry) => {
    const prevOrder = globalOrder;
    const rest = priorityEntries.filter((item) => item.key !== entry.key).map((item) => item.key);
    reorderGlobal([entry.key, ...rest]);
    if (entry.kind === 'account') {
      const nextName = accountLabel(entry.identity.lead.account);
      const targets = entry.identity.places.filter(
        (place) => !pickBlocked(place.host, place.account),
      );
      void Promise.all(
        targets.map((place) => calls.setActive(place.host.id, vendor, place.account.id)),
      ).then(
        () => toastSuccess(t('已将 {name} 设为首位', { name: nextName })),
        (error: unknown) => {
          setGlobalOrder(prevOrder);
          toastError(t('未能切换到 {next}', { next: nextName }), error);
        },
      );
    } else {
      toastSuccess(t('已将 {name} 设为首位', { name: entry.provider.label }));
    }
  };

  const head = (
    <div className="flex-none px-4 pt-3.5 pb-3">
      <ProviderEditorHead
        Mark={Mark}
        name={name}
        kind={
          rows.length === 0
            ? [t('订阅'), t(tierMeta.shortLabel)]
            : [t('订阅'), ...vendorSummary(rows, t), t(tierMeta.shortLabel)]
        }
      />
    </div>
  );

  const footer = (
    <div data-testid="account-vendor-footer" className="flex flex-none flex-col gap-2 px-4 py-2.5">
      <div
        data-testid="account-switch-settings"
        className="flex min-w-0 items-center justify-between gap-2 max-sm:flex-wrap"
      >
        {settings.automatic !== null && (
          <div className="flex min-w-0 items-center gap-2" data-testid="account-switch-automatic">
            <ToggleSwitch
              data-testid="account-switch-automatic-toggle"
              aria-label={t('额度用完时自动切换账号')}
              checked={settings.automatic}
              onCheckedChange={(on) => {
                if (on) setConfirmingSwitch(true);
                else saveSwitch({ automaticAccountSwitching: false });
              }}
            />
            <span className="truncate text-caption text-foreground">{t('额度用完自动切换')}</span>
          </div>
        )}
        <div
          className="ml-auto flex min-w-0 items-center gap-1.5"
          data-testid="account-switch-running"
        >
          <span className="flex-none text-caption whitespace-nowrap text-content-secondary">
            {t('切换后任务')}
          </span>
          <Select
            value={settings.runningSessions}
            onValueChange={(next) => {
              if (next !== null)
                saveSwitch({
                  accountSwitchRunningSessions: next as AccountSwitchRunningSessionsMode,
                });
            }}
          >
            <SettingsSelectTrigger
              size="sm"
              data-testid="account-switch-running-select"
              aria-label={t('切换后，运行中的任务')}
              className="max-w-full"
            >
              <SelectValue>{runningOption === undefined ? '' : t(runningOption.label)}</SelectValue>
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
        </div>
      </div>
      <div
        data-testid="account-vendor-actions"
        className="flex min-w-0 items-center justify-between gap-2 max-sm:flex-wrap"
      >
        <div className="flex flex-wrap items-center gap-2">
          {rows.length > 0 && (
            <Button
              variant="primary"
              size="sm"
              data-testid="account-add"
              onClick={() => openAccountDialog({ kind: 'login', vendor })}
            >
              <Plus aria-hidden data-icon="inline-start" />
              {t('添加账号')}
            </Button>
          )}
          {onAddProvider !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="account-add-apikey"
              onClick={onAddProvider}
            >
              <Plus aria-hidden data-icon="inline-start" />
              {t('添加 API Key 兜底')}
            </Button>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          data-testid="account-manage-runners"
          onClick={() => navigate(settingsHref('machines'))}
        >
          {t('管理执行机')}
        </Button>
      </div>
    </div>
  );

  const autoSwitchConfirmDialog = (
    <AlertDialogShell
      title={t('开启自动切换？')}
      ariaLabel={t('开启自动切换')}
      size="s"
      open={confirmingSwitch}
      onClose={() => setConfirmingSwitch(false)}
      footer={
        <>
          <Button
            variant="secondary"
            className={DIALOG_BUTTON}
            onClick={() => setConfirmingSwitch(false)}
          >
            {t('取消')}
          </Button>
          <Button
            variant="primary"
            className={DIALOG_BUTTON}
            data-testid="account-switch-automatic-confirm"
            onClick={() => {
              setConfirmingSwitch(false);
              saveSwitch({ automaticAccountSwitching: true });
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
  );

  if (rows.length === 0) {
    const noRunners =
      accountHosts.runnerCount === 0 && runnerHosts(accountHosts.hosts).length === 0;
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {head}
        <Separator />
        <div
          data-testid="account-vendor-scroll"
          className="flex min-h-0 flex-1 flex-col justify-center overflow-y-auto px-4 py-6 max-md:overflow-visible"
        >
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
        </div>
        <Separator />
        {footer}
        {autoSwitchConfirmDialog}
      </div>
    );
  }

  const target = removing;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {head}
      <Separator />
      <div
        data-testid="account-vendor-scroll"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 py-2 max-md:overflow-visible"
      >
        <div
          data-testid="account-vendor"
          data-vendor={vendor}
          className="flex min-w-0 flex-col gap-0.5"
        >
          {priorityEntries.length === 0 ? (
            <div
              data-testid="account-host-empty"
              data-host-id={rows.length === 1 ? rows[0]?.host.id : undefined}
              className="flex min-h-12 items-center justify-between gap-3 rounded-(--radius-control) px-2.5 py-2 text-ui text-content-secondary"
            >
              <span>{t('未登录')}</span>
            </div>
          ) : (
            <SortableList
              items={priorityEntries}
              getId={(entry) => entry.key}
              getName={(entry) =>
                entry.kind === 'account'
                  ? accountLabel(entry.identity.lead.account)
                  : entry.provider.label
              }
              onReorder={reorderGlobal}
              className="@container flex flex-col gap-0.5"
              renderItem={(entry, bind) => {
                if (entry.kind === 'apikey') {
                  return (
                    <ApiKeyPriorityRow
                      provider={entry.provider}
                      grip={<SortableGrip dragging={bind.dragging} testId="account-drag-grip" />}
                      bind={bind}
                      onOpen={
                        onOpenProvider === undefined
                          ? undefined
                          : () => onOpenProvider(entry.provider.id)
                      }
                      onPromotePrimary={() => promoteKeyToPrimary(entry)}
                    />
                  );
                }
                return (
                  <AccountRow
                    vendor={vendor}
                    identity={entry.identity}
                    vendorHostCount={rows.length}
                    automatic={settings.automatic === true}
                    onPromotePrimary={() => promoteKeyToPrimary(entry)}
                    onRemove={setRemoving}
                    grip={<SortableGrip dragging={bind.dragging} testId="account-drag-grip" />}
                    bind={bind}
                  />
                );
              }}
            />
          )}
        </div>
      </div>
      <Separator />
      {footer}
      {autoSwitchConfirmDialog}
      <DeleteConfirm
        title={t('移除账号？')}
        ariaLabel={t('移除账号')}
        name={target?.lead.account.label ?? ''}
        consequence={target === null ? '' : removalConsequence(target, name, t)}
        confirmLabel={t('移除')}
        open={target !== null}
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          setRemoving(null);
          if (target === null) return;
          const online = target.places.filter((place) => place.host.online);
          Promise.all(
            online.map((place) => calls.remove(place.host.id, vendor, place.account.id)),
          ).then(
            () => toastSuccess(t('已移除 {name}', { name: target.lead.account.label })),
            (error: unknown) => toastError(t('未能移除账号，请重试。'), error),
          );
        }}
      />
    </div>
  );
}
