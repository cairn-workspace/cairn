import {
  ACCOUNT_SWITCH_EVENT,
  ACCOUNT_VENDORS,
  type AccountSwitchRecord,
  type AccountVendor,
  accountSwitchRecordSchema,
} from '@cairn/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../api/client.js';
import { type ModelControl, useModelCatalog } from '../../api/conversation-model.js';
import { useMachines } from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import {
  type AccountHost,
  COORDINATOR_HOST_ID,
  oarHandoffTargetsKey,
  oarHandoffTargetsQuery,
  oarSessionQuery,
  useAccountHosts,
  useAccountSwitchSettings,
} from '../../api/runner-accounts.js';
import { chosenRef, conversationCatalog, modelNameOf } from '../../coordinator/model-pane-data.js';
import { PaneFooter } from '../../coordinator/model-pane-footer.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { isUsageLimitPayload, type OarStreamDisplayItem } from '../../oar/stream-model.js';
import type { ChiefStreamItem } from '../../types/records.js';
import { NOTICE_ACTION_CLS, NoticeLine } from '../chat/notice-line.js';
import { ModelBrowser, useBrowserNav } from '../model-browser.js';
import { Button } from '../ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';
import { toastError } from '../ui/toaster.js';
import { openAccountDialog } from './account-actions.js';
import { HostAccountsMenu } from './account-switch-menu.js';
import { useResetClock } from './account-usage.js';
import { accountName, VENDOR_MARKS } from './account-vendors.js';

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
  const session = sessionQ.data;
  const machines = useMachines(teamId, live).data ?? [];
  const { hosts } = useAccountHosts({
    includeServer: session?.machineId === COORDINATOR_HOST_ID,
  });
  const automatic = useAccountSwitchSettings().automatic === true;
  if (session == null) return null;
  const host = hosts.find((row) => row.id === session.machineId) ?? null;
  const machine = machines.find((row) => row.id === session.machineId);
  const hostName = host?.name ?? (machine === undefined ? null : machine.displayName);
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
  const payload = item.payload;
  if (
    typeof payload !== 'object' ||
    payload === null ||
    Array.isArray(payload) ||
    (payload as Record<string, unknown>).event !== ACCOUNT_SWITCH_EVENT
  ) {
    return null;
  }
  return accountSwitchRecordSchema.safeParse(payload).data ?? null;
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
  return account === undefined ? id : accountName(vendor, account, t);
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

export function ContinueElsewhereAction({
  sessionId,
  streamSeq,
}: {
  sessionId: string;
  streamSeq: number;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const client = useQueryClient();
  const targets =
    useQuery({ ...oarHandoffTargetsQuery(sessionId, streamSeq), enabled: live }).data ?? [];
  const [moving, setMoving] = useState<string | null>(null);
  if (targets.length === 0) return null;
  const moveTo = (target: { machineId: string; name: string }) => {
    setMoving(target.name);
    api
      .post<unknown>(`/api/oar/sessions/${encodeURIComponent(sessionId)}/handoff`, {
        machineId: target.machineId,
      })
      .then(
        () => client.invalidateQueries({ queryKey: ['oar-session', sessionId] }),
        (error: unknown) => {
          setMoving(null);
          toastError(t('换到 {name} 失败，请重试。', { name: target.name }), error);
          void client.invalidateQueries({ queryKey: oarHandoffTargetsKey(sessionId) });
        },
      );
  };
  const [only] = targets;
  if (moving !== null || (targets.length === 1 && only !== undefined))
    return (
      <Button
        variant="ghost"
        size="sm"
        data-testid="quota-limit-continue-elsewhere"
        className={NOTICE_ACTION_CLS}
        disabled={moving !== null}
        onClick={() => only !== undefined && moveTo(only)}
      >
        {moving !== null
          ? t('正在换到 {name}…', { name: moving })
          : t('换到 {name} 继续', { name: only?.name ?? '' })}
      </Button>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            data-testid="quota-limit-continue-elsewhere"
            className={NOTICE_ACTION_CLS}
          />
        }
      >
        {t('换到其他电脑继续')}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="top"
        className="min-w-48"
        data-testid="quota-limit-continue-elsewhere-menu"
      >
        {targets.map((target) => (
          <DropdownMenuItem
            key={target.machineId}
            data-testid="quota-limit-continue-elsewhere-item"
            data-machine-id={target.machineId}
            onClick={() => moveTo(target)}
          >
            <span className="truncate">{target.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function SwitchModelAction({ model }: { model: ModelControl | null }) {
  const { t } = useI18n();
  const { options, favorites, loading } = useModelCatalog();
  const [open, setOpen] = useState(false);
  const nav = useBrowserNav();
  if (model === null || model.model === null || model.noModel) return null;
  const currentModel = model.model;
  const handleOpenChange = (next: boolean, details?: { reason: string; cancel: () => void }) => {
    if (!next && details?.reason === 'escape-key' && nav.escape()) {
      details.cancel();
      return;
    }
    if (!next) nav.reset();
    setOpen(next);
  };
  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        data-testid="quota-limit-switch-model"
        render={<Button variant="ghost" size="sm" className={NOTICE_ACTION_CLS} />}
      >
        {t('切换模型')}
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        collisionPadding={16}
        data-testid="quota-limit-switch-model-picker"
        aria-label={t('切换模型')}
        className="max-h-(--available-height) w-130 max-w-(--available-width) gap-0 overflow-hidden p-0"
      >
        <ModelBrowser
          key={loading ? 'loading' : 'ready'}
          catalog={conversationCatalog({
            model: currentModel,
            options,
            favorites,
            t,
            now: Date.now(),
          })}
          nav={nav}
          label={t('切换模型')}
          loading={loading}
          sheet={false}
          head={{
            label: t('跟随项目默认'),
            detail: modelNameOf(currentModel.projectDefault, options),
            selected: currentModel.choice === null,
            onPick: () => {
              model.choose(null);
              handleOpenChange(false);
            },
            testId: 'model-follow',
          }}
          onPick={(option) => {
            model.choose(chosenRef(option, favorites));
            handleOpenChange(false);
          }}
        />
        <PaneFooter onLeave={() => handleOpenChange(false)} />
      </PopoverContent>
    </Popover>
  );
}

/**
 * A task out of quota on its account: when it can go on, and the way out — switch account, add one, or wait. While an
 * automatic switch waits for the turn to end it says so instead.
 */
export function AccountLimitNotice({
  sessionId,
  streamSeq,
  account,
  record,
  rateLimited,
  switching,
  resetsAt,
  model = null,
}: {
  sessionId: string;
  streamSeq: number;
  account: TaskAccount;
  /** The stream's latest account switch. */
  record: AccountSwitchRecord | null;
  rateLimited: boolean;
  /** An automatic switch waits for the turn to end. */
  switching: boolean;
  /** When the limit resets, from the limit record itself. */
  resetsAt: number | null;
  model?: ModelControl | null;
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
          <>
            <SwitchModelAction model={model} />
            <Button
              variant="ghost"
              size="sm"
              data-testid="account-limit-add"
              className={NOTICE_ACTION_CLS}
              onClick={() => openAccountDialog({ kind: 'login', vendor, hostId: host.id })}
            >
              {t('添加账号')}
            </Button>
            <ContinueElsewhereAction sessionId={sessionId} streamSeq={streamSeq} />
          </>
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
        actions={
          <>
            <SwitchModelAction model={model} />
            <ContinueElsewhereAction sessionId={sessionId} streamSeq={streamSeq} />
          </>
        }
      />
    );
  return (
    <NoticeLine
      testId="account-limit-notice"
      data-variant="waiting"
      tone="waiting"
      label={t('{from} 额度用完，{when}', { from, when })}
      actions={
        <>
          <SwitchModelAction model={model} />
          <SwitchAccountAction host={host} vendor={vendor} />
          <ContinueElsewhereAction sessionId={sessionId} streamSeq={streamSeq} />
        </>
      }
    />
  );
}
