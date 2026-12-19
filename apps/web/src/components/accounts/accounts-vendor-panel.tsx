import {
  ACCOUNT_COPY_MODE,
  type AccountSwitchRunningSessionsMode,
  type AccountVendor,
  accountNeedsSignIn,
  accountVendorSignsOutOnRemoval,
  type ProviderRecord,
} from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { MoreHorizontal, Plus, RefreshCw } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { useLiveData } from '../../api/provider.js';
import {
  type AccountHost,
  type AccountHosts,
  patchAccountSwitchSettings,
  useAccountCalls,
  useAccountSwitchSettings,
  useAccountSyncFor,
  useGlobalPriorityOrder,
} from '../../api/runner-accounts.js';
import type { ModelOption } from '../../fixtures/records.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { describeError } from '../../lib/error-copy.js';
import { isImeComposing } from '../../lib/ime.js';
import { DeleteConfirm } from '../../overlay/delete-confirm.js';
import type { VendorListing } from '../../resources/listed-providers.js';
import { IconTooltip } from '../icon-tooltip.js';
import { ProviderDetailFrame } from '../providers/provider-detail-frame.js';
import {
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
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { Input } from '../ui/input.js';
import { Select, SelectContent, SelectItem, SelectValue } from '../ui/select.js';
import { toastError, toastSuccess } from '../ui/toaster.js';
import { openAccountDialog, useSwitchAccount } from './account-actions.js';
import {
  AccountEmptyLine,
  AccountLine,
  AccountPlaceLine,
  AccountTag,
  LineLink,
  placeHostNames,
} from './account-row.js';
import {
  canOfferSync,
  SyncTargetIcon,
  syncFailureWord,
  syncTargetWord,
} from './account-sync-dialog.js';
import { UsageBar, useResetClock } from './account-usage.js';
import {
  type AccountIdentity,
  type AccountPlace,
  accountIdentities,
  accountName,
  accountNeedsYou,
  activeAccountOf,
  headlineWindow,
  hostShortName,
  pickBlocked,
  providerMatchesVendor,
  VENDOR_MARKS,
  type VendorRow,
  vendorHosts,
  vendorSignInStatus,
} from './account-vendors.js';

const RUNNING_OPTIONS: { value: AccountSwitchRunningSessionsMode; label: string }[] = [
  { value: 'ask', label: '先问我（空闲的直接重启）' },
  { value: 'restart', label: '总是重启' },
  { value: 'keep', label: '不重启' },
];

const canSwitch = (rows: readonly VendorRow[]) =>
  rows.some(
    ({ slot }) => slot.accounts.filter((account) => !accountNeedsSignIn(account)).length > 1,
  );

export function accountVendorItem(
  { vendor, key, name, Mark }: VendorListing,
  { hosts }: Pick<AccountHosts, 'hosts' | 'runnerCount'>,
  t: TFunc,
  clock: (ts: number) => string,
): ProviderItem {
  const rows = vendorHosts(hosts, vendor);
  const shortName = (host: AccountHost) => hostShortName(host, hosts);
  let attention: string | null = null;
  let worst: number | null = null;
  for (const { host, slot } of rows) {
    if (!host.online) continue;
    const active = activeAccountOf(slot);
    if (active === null) continue;
    if (attention === null && active.state === 'limited')
      attention =
        active.limitedUntil === undefined
          ? t('{host} 额度用完', { host: shortName(host) })
          : t('{host} 额度用完 · {time} 恢复', {
              host: shortName(host),
              time: clock(active.limitedUntil),
            });
    if (attention === null && active.state !== 'limited' && accountNeedsYou(host, active))
      attention = t('{host} 需要登录', { host: shortName(host) });
    const window = headlineWindow(active);
    if (window !== null && (worst === null || window.usedPercent > worst))
      worst = window.usedPercent;
  }
  const secondary = attention ?? vendorSignInStatus(rows, t);
  return {
    id: key,
    name,
    secondary,
    Mark,
    statusLabel: attention ?? '',
    statusGlyph: attention === null ? 'ok' : 'warn',
    tone: attention === null ? 'ok' : 'warn',
    ...(worst === null ? {} : { aside: <UsageBar usedPercent={worst} className="w-11" /> }),
  };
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
        if (isImeComposing(event)) return;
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

interface Removal {
  identity: AccountIdentity;
  only: AccountPlace | null;
}

interface RowProps {
  vendor: AccountVendor;
  identity: AccountIdentity;
  hosts: readonly AccountHost[];
  automatic: boolean;
  onRemove: (removal: Removal) => void;
  grip: ReactNode;
  bind: SortableItemBind;
  onPromotePrimary?: () => void;
}

function AccountRow({
  vendor,
  identity,
  hosts,
  automatic,
  onRemove,
  grip,
  bind,
  onPromotePrimary,
}: RowProps) {
  const { t } = useI18n();
  const calls = useAccountCalls();
  const sync = useAccountSyncFor(vendor, identity.key);
  const switchAccount = useSwitchAccount();
  const clock = useResetClock();
  const [renaming, setRenaming] = useState(false);
  const now = Date.now();
  const { lead, places } = identity;
  const account = lead.account;
  const online = places.filter((place) => place.host.online);
  const isActive = (place: AccountPlace) => place.slot.activeAccountId === place.account.id;
  const active = places.some(isActive);
  const blocked = places.every((place) => pickBlocked(place.host, place.account));
  const title = accountName(account, t);
  const relogin = (place: AccountPlace) => () =>
    openAccountDialog({
      kind: 'login',
      vendor,
      hostId: place.host.id,
      reloginAccountId: place.account.id,
    });
  const live = online.filter((place) => place.account.state === 'signed-in');
  const current = live.filter(isActive);
  const paused = places.filter((place) => place.account.paused);
  const cooling = places.filter(
    (place) =>
      place.account.cooldownUntil !== undefined &&
      place.account.cooldownUntil > now &&
      place.account.state !== 'limited',
  );
  const coolUntil = Math.max(...cooling.map((place) => place.account.cooldownUntil ?? 0));
  const tags =
    automatic && cooling.length > 0 ? (
      <AccountTag>
        {cooling.length === places.length
          ? t('冷却至 {time}', { time: clock(coolUntil, now) })
          : t('{hosts} 冷却至 {time}', {
              hosts: placeHostNames(cooling, hosts, t),
              time: clock(coolUntil, now),
            })}
      </AccountTag>
    ) : undefined;
  const syncing = (sync?.targets ?? []).filter((target) => target.state !== 'completed');
  const syncLines = syncing.flatMap((target) => {
    const host = hosts.find((option) => option.id === target.hostId);
    if (host === undefined || sync === null) return [];
    return [
      <AccountPlaceLine
        key={`sync:${target.hostId}`}
        host={host}
        hosts={hosts}
        lead={<SyncTargetIcon target={target} className="size-3 flex-none" />}
        needsYou={target.state === 'failed'}
        word={
          target.state === 'failed'
            ? syncFailureWord(target.failure, hostShortName(lead.host, hosts), t)
            : syncTargetWord(target, t)
        }
        {...(target.state === 'failed'
          ? {
              action: {
                label: target.failure === 'needs-authorize' ? t('授权') : t('重试'),
                testId: 'account-sync-retry-one',
                onClick: () =>
                  void calls
                    .retrySync(sync.id, [target.hostId])
                    .then(({ authorizing }) => {
                      if (authorizing)
                        openAccountDialog({ kind: 'sync', vendor, identityKey: identity.key });
                    })
                    .catch((error: unknown) => toastError(t('未能重试，请稍后重试。'), error)),
              },
            }
          : {})}
      />,
    ];
  });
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
  const reloginTargets = online.filter((place) => accountNeedsSignIn(place.account));
  const offerSync = canOfferSync(identity, hosts, vendor, sync);
  const autoSync = sync?.auto === true && ACCOUNT_COPY_MODE[vendor] !== 'sign-in';
  const stopAutoSync = () =>
    sync === null
      ? undefined
      : void calls
          .setSyncAuto(sync.id, false)
          .catch((error: unknown) => toastError(t('设置未能保存，请重试。'), error));
  return (
    <div
      ref={bind.rowRef}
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
      {!renaming && (
        <button
          type="button"
          ref={bind.activatorRef}
          {...bind.activatorProps}
          data-testid="account-pick"
          aria-disabled={blocked ? true : undefined}
          aria-label={t('设为当前：{name}', { name: title })}
          onClick={() => {
            for (const place of places)
              if (!pickBlocked(place.host, place.account))
                switchAccount(place.host, vendor, place.account.id);
          }}
          className={cn(
            'absolute inset-0 rounded-(--radius-control) outline-none',
            blocked ? 'cursor-default' : 'cursor-pointer',
          )}
          title={title}
        />
      )}
      <AccountLine
        vendor={vendor}
        account={account}
        current={
          current.length === 0
            ? false
            : current.length === live.length ||
              t('{hosts} 当前使用', { hosts: placeHostNames(current, hosts, t) })
        }
        paused={
          paused.length === 0
            ? false
            : paused.length === places.length ||
              t('{hosts} 已暂停', { hosts: placeHostNames(paused, hosts, t) })
        }
        {...(renaming
          ? {
              name: (
                <RenameField
                  label={account.label}
                  onSave={rename}
                  onDone={() => setRenaming(false)}
                />
              ),
            }
          : {})}
        tags={tags}
        aside={
          <span className="relative flex flex-none items-center">
            <AccountRowMenu
              places={places}
              hosts={hosts}
              label={title}
              automatic={automatic}
              paused={paused.length > 0}
              onPromotePrimary={onPromotePrimary}
              onRename={() => setRenaming(true)}
              onRelogin={
                reloginTargets.length === 1 ? relogin(reloginTargets[0] as AccountPlace) : undefined
              }
              onTogglePause={togglePause}
              onRemove={(only) => onRemove({ identity, only })}
            />
          </span>
        }
        where={{
          places,
          hosts,
          onRelogin: (place) => relogin(place)(),
          pending: { hostIds: new Set(syncing.map((target) => target.hostId)), lines: syncLines },
        }}
        footer={
          autoSync ? (
            <span
              data-testid="account-sync-status"
              className="relative flex min-w-0 items-center gap-1.5 text-caption text-content-secondary"
            >
              <RefreshCw aria-hidden className="size-3 flex-none" />
              <span className="min-w-0 truncate">{t('新加的执行机会自动加上')}</span>
              <LineLink
                action={{
                  label: t('关闭自动同步'),
                  testId: 'account-sync-stop',
                  onClick: stopAutoSync,
                }}
              />
            </span>
          ) : (
            offerSync && (
              <Button
                variant="ghost"
                size="xs"
                data-testid="account-sync-open"
                className="relative -ml-1.5 text-content-secondary hover:text-foreground"
                onClick={() =>
                  openAccountDialog({ kind: 'sync', vendor, identityKey: identity.key })
                }
              >
                <RefreshCw aria-hidden data-icon="inline-start" />
                {t('同步到所有执行机')}
              </Button>
            )
          )
        }
      />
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
              <IconTooltip
                label={t('{name} 的更多操作', { name: provider.label })}
                trigger={
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="relative text-content-secondary pointer-coarse:size-11"
                      />
                    }
                  />
                }
              >
                <MoreHorizontal aria-hidden />
              </IconTooltip>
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
  hosts,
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
  hosts: readonly AccountHost[];
  label: string;
  automatic: boolean;
  paused: boolean;
  onPromotePrimary?: () => void;
  onRename: () => void;
  onRelogin?: () => void;
  onTogglePause: () => void;
  onRemove: (only: AccountPlace | null) => void;
}) {
  const { t } = useI18n();
  const off = places.every((place) => !place.host.online);
  const removable = places.filter((place) => place.host.online);
  return (
    <DropdownMenu>
      <IconTooltip
        label={t('{name} 的更多操作', { name: label })}
        trigger={
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                data-testid="account-more"
                className="relative text-content-secondary pointer-coarse:size-11"
              />
            }
          />
        }
      >
        <MoreHorizontal aria-hidden />
      </IconTooltip>
      <DropdownMenuContent align="end" className="w-52" data-testid="account-more-menu">
        {off && (
          <p className="m-0 px-2.5 pt-2 pb-1 text-caption text-content-secondary">
            {t('{host} 离线，暂时不能修改', { host: placeHostNames(places, hosts, t) })}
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
        {removable.length < 2 ? (
          <DropdownMenuItem
            disabled={off}
            variant="destructive"
            data-testid="account-remove"
            onClick={() => onRemove(null)}
          >
            {t('移除…')}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-testid="account-remove-from" className="text-destructive">
              {t('移除')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-56" data-testid="account-remove-menu">
              {removable.map((place) => (
                <DropdownMenuItem
                  key={place.host.id}
                  variant="destructive"
                  data-testid="account-remove-one"
                  data-host-id={place.host.id}
                  onClick={() => onRemove(place)}
                >
                  {t('从 {host} 移除…', { host: hostShortName(place.host, hosts) })}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                data-testid="account-remove"
                onClick={() => onRemove(null)}
              >
                {t('从全部执行机移除…')}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function removalConsequence(
  { identity, only }: Removal,
  vendorId: AccountVendor,
  hosts: readonly AccountHost[],
  t: TFunc,
): string {
  const vendor = VENDOR_MARKS[vendorId].name;
  const keepsOwnLogin = (place: AccountPlace) =>
    place.account.hostLogin === true && !accountVendorSignsOutOnRemoval(vendorId);
  if (only !== null) {
    const host = hostShortName(only.host, hosts);
    const others = identity.places.filter((place) => place.host.id !== only.host.id);
    const next = only.slot.accounts.find((row) => row.id !== only.account.id);
    const current = only.slot.activeAccountId === only.account.id;
    return [
      keepsOwnLogin(only)
        ? t('Cairn 不再在 {host} 上使用它，{host} 上 {vendor} 自己的登录保持不变。', {
            host,
            vendor,
          })
        : t('只移除 {host} 上的登录，{others} 上的不受影响。', {
            host,
            others: placeHostNames(others, hosts, t),
          }),
      only.account.hostLogin === true && !keepsOwnLogin(only)
        ? t('在 {host} 终端里使用的 {vendor} 也会一起退出。', { host, vendor })
        : '',
      !current
        ? ''
        : next === undefined
          ? t('它是当前账号，移除后 {host} 将没有可用的 {vendor} 账号。', { host, vendor })
          : t('它是当前账号，移除后 {host} 自动改用 {next}。', {
              host,
              next: accountName(next, t),
            }),
    ].join('');
  }
  const online = identity.places.filter((place) => place.host.online);
  const offline = identity.places.filter((place) => !place.host.online);
  const signedOut = online.filter((place) => !keepsOwnLogin(place));
  const signedOutWithTerminal = signedOut.filter((place) => place.account.hostLogin === true);
  const kept = online.filter(keepsOwnLogin);
  const hostsByNext = new Map<string | null, AccountPlace[]>();
  for (const place of online) {
    if (place.slot.activeAccountId !== place.account.id) continue;
    const next = place.slot.accounts.find((row) => row.id !== place.account.id);
    const key = next === undefined ? null : accountName(next, t);
    hostsByNext.set(key, [...(hostsByNext.get(key) ?? []), place]);
  }
  return [
    signedOut.length === 0
      ? ''
      : t('{host} 上的 {vendor} 会退出登录。', {
          host: placeHostNames(signedOut, hosts, t),
          vendor,
        }),
    signedOutWithTerminal.length === 0
      ? ''
      : t('在 {host} 终端里使用的 {vendor} 也会一起退出。', {
          host: placeHostNames(signedOutWithTerminal, hosts, t),
          vendor,
        }),
    kept.length === 0
      ? ''
      : t('Cairn 不再在 {host} 上使用它，{host} 上 {vendor} 自己的登录保持不变。', {
          host: placeHostNames(kept, hosts, t),
          vendor,
        }),
    ...[...hostsByNext].map(([next, places]) =>
      next === null
        ? t('它是当前账号，移除后 {host} 将没有可用的 {vendor} 账号。', {
            host: placeHostNames(places, hosts, t),
            vendor,
          })
        : t('它是当前账号，移除后 {host} 自动改用 {next}。', {
            host: placeHostNames(places, hosts, t),
            next,
          }),
    ),
    offline.length === 0
      ? ''
      : t('{host} 离线，这次不会移除那里的登录。', { host: placeHostNames(offline, hosts, t) }),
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
  models,
  onOpenProvider,
}: {
  vendor: AccountVendor;
  accountHosts: Pick<AccountHosts, 'hosts' | 'runnerCount'>;
  providers?: readonly ProviderRecord[];
  models: readonly ModelOption[];
  onOpenProvider?: (providerId: string) => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const { live, teamId } = useLiveData();
  const calls = useAccountCalls();
  const settings = useAccountSwitchSettings();
  const [confirmingSwitch, setConfirmingSwitch] = useState(false);
  const { order: globalOrder, setOrder: setGlobalOrder } = useGlobalPriorityOrder(vendor);
  const [removing, setRemoving] = useState<Removal | null>(null);
  const [removingNow, setRemovingNow] = useState(false);
  const [removalRefusals, setRemovalRefusals] = useState<readonly string[]>([]);
  const askRemoval = (next: Removal | null) => {
    setRemovalRefusals([]);
    setRemoving(next);
  };

  const saveSwitch = (body: Parameters<typeof patchAccountSwitchSettings>[2]) => {
    if (live && teamId === undefined) return;
    patchAccountSwitchSettings(client, live ? (teamId ?? '') : '', body).catch((error: unknown) =>
      toastError(t('设置未能保存，已恢复原来的设置。'), error),
    );
  };

  const runningOption = RUNNING_OPTIONS.find((option) => option.value === settings.runningSessions);
  const { name, Mark } = VENDOR_MARKS[vendor];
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
      const nextName = accountName(entry.identity.lead.account, t);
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

  const target = removing;

  const accountList =
    priorityEntries.length === 0 ? (
      <div
        data-testid="account-host-empty"
        className="flex min-h-12 items-center rounded-(--radius-control) px-2.5 py-2"
      >
        <AccountEmptyLine />
      </div>
    ) : (
      <SortableList
        items={priorityEntries}
        getId={(entry) => entry.key}
        getName={(entry) =>
          entry.kind === 'account'
            ? accountName(entry.identity.lead.account, t)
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
                  onOpenProvider === undefined ? undefined : () => onOpenProvider(entry.provider.id)
                }
                onPromotePrimary={() => promoteKeyToPrimary(entry)}
              />
            );
          }
          return (
            <AccountRow
              vendor={vendor}
              identity={entry.identity}
              hosts={accountHosts.hosts}
              automatic={settings.automatic === true}
              onPromotePrimary={() => promoteKeyToPrimary(entry)}
              onRemove={askRemoval}
              grip={<SortableGrip dragging={bind.dragging} testId="account-drag-grip" />}
              bind={bind}
            />
          );
        }}
      />
    );

  return (
    <ProviderDetailFrame
      kind="subscription"
      head={{
        Mark,
        name,
        status: rows.length === 0 ? [] : [vendorSignInStatus(rows, t)],
        aside: (
          <Button
            variant="primary"
            size="sm"
            data-testid="account-add"
            onClick={() => openAccountDialog({ kind: 'login', vendor })}
          >
            <Plus aria-hidden data-icon="inline-start" />
            {t('添加账号')}
          </Button>
        ),
      }}
      connection={{
        title: t('账号'),
        body: (
          <div data-testid="account-vendor" data-vendor={vendor} className="flex min-w-0 flex-col">
            {accountList}
          </div>
        ),
      }}
      models={{
        rows: models.map((model) => ({
          id: model.modelId,
          provider: model.provider,
          label: model.modelName,
          dead: false,
          check: undefined,
          busy: false,
        })),
        summary: models.length === 0 ? null : t('{n} 个', { n: models.length }),
        empty: t('没有模型'),
      }}
      {...(canSwitch(rows) ? { footer } : {})}
    >
      {autoSwitchConfirmDialog}
      <DeleteConfirm
        title={
          target?.only == null
            ? t('移除账号？')
            : t('从 {host} 移除账号？', {
                host: hostShortName(target.only.host, accountHosts.hosts),
              })
        }
        ariaLabel={t('移除账号')}
        name={target === null ? '' : accountName(target.identity.lead.account, t)}
        consequence={
          target === null ? '' : removalConsequence(target, vendor, accountHosts.hosts, t)
        }
        confirmLabel={removingNow ? t('正在移除…') : t('移除')}
        busy={removingNow}
        pending={removingNow}
        error={
          removalRefusals.length > 0 && (
            <p role="alert" className="m-0 mt-3 text-ui text-destructive">
              {removalRefusals.join('')}
            </p>
          )
        }
        open={target !== null}
        onClose={() => {
          if (!removingNow) askRemoval(null);
        }}
        onConfirm={() => {
          if (target === null || removingNow) return;
          const name = accountName(target.identity.lead.account, t);
          const places =
            target.only === null
              ? target.identity.places.filter((place) => place.host.online)
              : [target.only];
          setRemovingNow(true);
          setRemovalRefusals([]);
          void Promise.allSettled(
            places.map((place) =>
              calls.remove(
                place.host.id,
                vendor,
                place.account.id,
                target.only === null ? 'everywhere' : 'this-runner',
              ),
            ),
          ).then((outcomes) => {
            setRemovingNow(false);
            const refusals = outcomes.flatMap((outcome, index) =>
              outcome.status === 'fulfilled'
                ? []
                : [
                    t('{host} 上未能移除：{reason}', {
                      host: hostShortName(
                        places[index]?.host ?? target.identity.lead.host,
                        accountHosts.hosts,
                      ),
                      reason: describeError(outcome.reason, t) ?? t('未能移除，请重试。'),
                    }),
                  ],
            );
            if (refusals.length > 0) {
              setRemovalRefusals(refusals);
              return;
            }
            askRemoval(null);
            toastSuccess(
              target.only === null
                ? t('已移除 {name}', { name })
                : t('已从 {host} 移除 {name}', {
                    host: hostShortName(target.only.host, accountHosts.hosts),
                    name,
                  }),
            );
          });
        }}
      />
    </ProviderDetailFrame>
  );
}
