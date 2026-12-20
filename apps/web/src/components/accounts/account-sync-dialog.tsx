import {
  ACCOUNT_COPY_MODE,
  type AccountCopyFailure,
  type AccountCopyMode,
  type AccountSync,
  type AccountSyncTarget,
  type AccountVendor,
  accountNeedsSignIn,
  accountSyncFit,
  managedUpdateRuntimeSchema,
  OAR_HARNESS_CATALOG,
} from '@cairn/shared';
import { cn } from 'cn';
import { CircleAlert, CircleCheck, Clock } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useLiveData } from '../../api/provider.js';
import {
  type AccountHost,
  isCoordinatorHost,
  useAccountCalls,
  useAccountHosts,
  useAccountSync,
  useAccountSyncFor,
} from '../../api/runner-accounts.js';
import { useInstallManagedRuntime } from '../../api/runner-runtimes.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { isImeComposing } from '../../lib/ime.js';
import { FORM_CONTROL_CLS } from '../form-layout.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { DIALOG_BUTTON, DialogShell } from '../ui/dialog-shell.js';
import { DropdownMenuItem } from '../ui/dropdown-menu.js';
import { Input } from '../ui/input.js';
import { RingSpinner } from '../ui/ring-spinner.js';
import { toastError } from '../ui/toaster.js';
import { type AccountDialog, openAccountDialog } from './account-actions.js';
import { HostLabel, Waiting } from './account-parts.js';
import { AccountTitle } from './account-row.js';
import { UrlBox } from './account-url-box.js';
import {
  type AccountIdentity,
  accountIdentities,
  hostShortName,
  VENDOR_MARKS,
  vendorHosts,
} from './account-vendors.js';

type Fit = 'ready' | 'stale' | 'has' | 'offline' | 'not-installed';

interface Candidate {
  host: AccountHost;
  fit: Fit;
}

const FIT_ORDER: Record<Fit, number> = {
  ready: 0,
  stale: 0,
  has: 1,
  offline: 2,
  'not-installed': 3,
};

const takes = (fit: Fit) => fit === 'ready' || fit === 'stale';

const pending = (target: AccountSyncTarget) =>
  target.state === 'copying' || target.state === 'waiting';

function cliName(vendor: AccountVendor): string {
  return vendor in OAR_HARNESS_CATALOG
    ? OAR_HARNESS_CATALOG[vendor as keyof typeof OAR_HARNESS_CATALOG].label
    : VENDOR_MARKS[vendor].name;
}

export function syncCandidates(
  identity: AccountIdentity,
  hosts: readonly AccountHost[],
  vendor: AccountVendor,
): Candidate[] {
  return hosts
    .filter((host) => !isCoordinatorHost(host))
    .map((host): Candidate => {
      const fit = accountSyncFit(
        { accounts: host.accounts, runtimes: host.capabilities?.runtimes },
        vendor,
        identity.key,
      );
      if (fit === 'has' || fit === 'not-installed') return { host, fit };
      return { host, fit: host.online ? fit : 'offline' };
    })
    .sort((a, b) => FIT_ORDER[a.fit] - FIT_ORDER[b.fit]);
}

function canOfferSync(
  identity: AccountIdentity,
  hosts: readonly AccountHost[],
  vendor: AccountVendor,
  sync: AccountSync | null,
): boolean {
  const source = identity.lead;
  if (!source.host.online || accountNeedsSignIn(source.account) || isCoordinatorHost(source.host))
    return false;
  const addsRunner = syncCandidates(identity, hosts, vendor).some((row) => takes(row.fit));
  if (ACCOUNT_COPY_MODE[vendor] === 'sign-in') return addsRunner;
  return sync?.auto !== true && addsRunner;
}

export interface AccountSyncOffer {
  readonly vendor: AccountVendor;
  readonly identity: AccountIdentity;
  readonly targets: readonly AccountHost[];
}

export function accountSyncOffers(
  vendor: AccountVendor,
  hosts: readonly AccountHost[],
  syncs: readonly AccountSync[],
): AccountSyncOffer[] {
  return accountIdentities(vendorHosts(hosts, vendor)).flatMap((identity) => {
    const sync =
      syncs.find((row) => row.vendor === vendor && row.identityKey === identity.key) ?? null;
    if (!canOfferSync(identity, hosts, vendor, sync)) return [];
    const targets = syncCandidates(identity, hosts, vendor)
      .filter((row) => takes(row.fit))
      .map((row) => row.host);
    return [{ vendor, identity, targets }];
  });
}

export function AccountSyncOfferItems({
  offers,
  hosts,
}: {
  offers: readonly AccountSyncOffer[];
  hosts: readonly AccountHost[];
}) {
  const { t } = useI18n();
  return offers.map(({ vendor, identity, targets }) => (
    <DropdownMenuItem
      key={`${vendor}:${identity.key}`}
      data-testid="account-sync-offer"
      data-identity-key={identity.key}
      onClick={() => openAccountDialog({ kind: 'sync', vendor, identityKey: identity.key })}
      className="h-auto min-h-8 items-start py-1.5"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <AccountTitle vendor={vendor} account={identity.lead.account} />
        <span className="truncate pl-6 text-caption text-content-secondary">
          {t('加到 {hosts}', {
            hosts: targets.map((host) => hostShortName(host, hosts)).join(t('、')),
          })}
        </span>
      </span>
    </DropdownMenuItem>
  ));
}

function fitWord(fit: Fit, vendor: AccountVendor, t: TFunc): string {
  if (fit === 'has') return t('已登录');
  if (fit === 'stale') return t('需要登录');
  if (fit === 'offline') return t('离线');
  if (fit === 'not-installed') return t('未安装 {cli}', { cli: cliName(vendor) });
  return '';
}

export function syncFailureWord(
  failure: AccountCopyFailure | undefined,
  source: string,
  t: TFunc,
): string {
  if (failure === 'runner-outdated') return t('这台执行机的 Cairn 版本过旧，更新后请重试');
  if (failure === 'offline') return t('执行机离线，未能同步');
  if (failure === 'source-signed-out')
    return t('{host} 上的登录已失效，请先重新登录', { host: source });
  if (failure === 'needs-authorize') return t('需要授权');
  return t('同步后登录检查未通过');
}

export function syncTargetWord(target: AccountSyncTarget, t: TFunc): string {
  if (target.state === 'copying') return t('正在同步…');
  if (target.state === 'waiting') return t('等来源执行机上线');
  if (target.state === 'completed') return t('已登录');
  return t('未能同步');
}

function subtitleOf(mode: AccountCopyMode, vendor: string, source: string, t: TFunc): string {
  if (mode === 'copy') return t('从 {host} 复制登录，不用重新登录', { host: source });
  if (mode === 'authorize-once') return t('在浏览器里授权一次，选中的执行机都能用');
  return t('{vendor} 的登录不能复制，需要在那台执行机上登录', { vendor });
}

function TargetRow({
  host,
  hosts,
  lead,
  trail,
  children,
  problem,
  off = false,
}: {
  host: AccountHost;
  hosts: readonly AccountHost[];
  lead?: ReactNode;
  trail?: ReactNode;
  children?: ReactNode;
  problem?: string;
  off?: boolean;
}) {
  return (
    <div
      data-testid="account-sync-target"
      data-host-id={host.id}
      className="flex min-w-0 flex-col justify-center gap-0.5 rounded-(--radius-control) px-1 py-1.5 pointer-coarse:min-h-11"
    >
      <span className="flex min-h-7 min-w-0 items-center gap-2">
        {lead !== undefined && <span className="flex size-4 flex-none items-center">{lead}</span>}
        <HostLabel
          host={host}
          hosts={hosts}
          className={cn('min-w-0 flex-1 text-ui', off ? 'text-content-faint' : 'text-foreground')}
        />
        {children !== undefined && (
          <span className="flex-none text-caption text-content-secondary">{children}</span>
        )}
        {trail}
      </span>
      {problem !== undefined && (
        <span
          data-testid="account-sync-problem"
          className={cn('min-w-0 text-caption text-destructive', lead !== undefined && 'pl-6')}
        >
          {problem}
        </span>
      )}
    </div>
  );
}

const close = () => openAccountDialog(null);

function closeButton(label: string) {
  return (
    <Button variant="secondary" className={DIALOG_BUTTON} onClick={close}>
      {label}
    </Button>
  );
}

function SignInList({
  vendor,
  candidates,
  hosts,
}: {
  vendor: AccountVendor;
  candidates: readonly Candidate[];
  hosts: readonly AccountHost[];
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 flex-col">
      {candidates.map(({ host, fit }) => (
        <TargetRow
          key={host.id}
          host={host}
          hosts={hosts}
          off={!takes(fit) && fit !== 'has'}
          trail={
            takes(fit) ? (
              <Button
                variant="secondary"
                size="sm"
                data-testid="account-sync-sign-in"
                className="flex-none pointer-coarse:h-11"
                onClick={() => openAccountDialog({ kind: 'login', vendor, hostId: host.id })}
              >
                {t('登录')}
              </Button>
            ) : fit === 'not-installed' && host.online && !isCoordinatorHost(host) ? (
              <InstallVendorButton vendor={vendor} machineId={host.id} />
            ) : undefined
          }
        >
          {fitWord(fit, vendor, t)}
        </TargetRow>
      ))}
    </div>
  );
}

function InstallVendorButton({ vendor, machineId }: { vendor: AccountVendor; machineId: string }) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const install = useInstallManagedRuntime(teamId);
  const runtime = managedUpdateRuntimeSchema.safeParse(vendor);
  if (!runtime.success) return null;
  return (
    <Button
      variant="secondary"
      size="sm"
      data-testid="account-sync-install"
      className="flex-none pointer-coarse:h-11"
      disabled={install.isPending}
      aria-busy={install.isPending || undefined}
      onClick={() =>
        install.mutate(
          { runtime: runtime.data, machineId },
          { onError: (err) => toastError(t('触发运行环境安装失败，请检查执行机连接后重试'), err) },
        )
      }
    >
      {install.isPending ? <RingSpinner className="size-3.5" /> : null}
      {t('安装')}
    </Button>
  );
}

const OPTION_ROW =
  'flex min-h-10 min-w-0 items-center gap-2 rounded-(--radius-control) px-1 pointer-coarse:min-h-11';

function PickList({
  vendor,
  candidates,
  hosts,
  picked,
  onPick,
  auto,
  onAuto,
}: {
  vendor: AccountVendor;
  candidates: readonly Candidate[];
  hosts: readonly AccountHost[];
  picked: ReadonlySet<string>;
  onPick: (hostId: string, on: boolean) => void;
  auto: boolean;
  onAuto: (on: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-col">
        {candidates.map(({ host, fit }) => {
          const open = takes(fit);
          const word = fitWord(fit, vendor, t);
          return (
            <label
              key={host.id}
              data-testid="account-sync-option"
              data-host-id={host.id}
              data-fit={fit}
              className={cn(OPTION_ROW, open && 'cursor-pointer hover:bg-(--menu-hover)')}
            >
              <Checkbox
                checked={fit === 'has' || picked.has(host.id)}
                disabled={!open}
                onCheckedChange={(on) => onPick(host.id, on)}
              />
              <HostLabel
                host={host}
                hosts={hosts}
                className={cn(
                  'min-w-0 flex-1 text-ui',
                  open || fit === 'has' ? 'text-foreground' : 'text-content-faint',
                )}
              />
              {word !== '' && (
                <span className="flex-none text-caption text-content-secondary">{word}</span>
              )}
            </label>
          );
        })}
      </div>
      <label
        data-testid="account-sync-auto"
        className={cn(
          OPTION_ROW,
          'cursor-pointer border-t border-border-subtle pt-1 hover:bg-(--menu-hover)',
        )}
      >
        <Checkbox checked={auto} onCheckedChange={onAuto} />
        <span className="min-w-0 flex-1 text-ui text-foreground">
          {t('以后新加的执行机也自动加上')}
        </span>
      </label>
    </div>
  );
}

function AuthorizeStep({
  url,
  vendor,
  code,
  onCode,
  onSubmit,
}: {
  url: string;
  vendor: AccountVendor;
  code: string;
  onCode: (code: string) => void;
  onSubmit: () => void;
}) {
  const { t } = useI18n();
  return (
    <div data-testid="account-sync-authorize" className="flex min-w-0 flex-col gap-3">
      <p className="m-0 text-ui text-foreground">{t('在这台设备上打开这个页面并授权。')}</p>
      <UrlBox url={url} vendor={vendor} />
      <p className="m-0 text-ui text-foreground">{t('授权后页面会显示一段代码，粘贴到这里。')}</p>
      <Input
        data-testid="account-sync-code"
        aria-label={t('代码')}
        className={cn(FORM_CONTROL_CLS, 'font-mono')}
        placeholder={t('粘贴代码')}
        autoComplete="off"
        value={code}
        onChange={(event) => onCode(event.target.value)}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return;
          if (event.key === 'Enter') onSubmit();
        }}
      />
    </div>
  );
}

function runTitle(sync: AccountSync, hosts: readonly AccountHost[], t: TFunc): string {
  const busy = sync.targets.filter(pending).length;
  const done = sync.targets.filter((row) => row.state === 'completed');
  const failed = sync.targets.filter((row) => row.state === 'failed').length;
  if (busy > 0) return t('正在同步到 {n} 台执行机', { n: sync.targets.length });
  if (failed === 0) {
    const only = done.length === 1 ? hosts.find((host) => host.id === done[0]?.hostId) : undefined;
    return only === undefined
      ? t('已同步到 {n} 台执行机', { n: done.length })
      : t('已同步到 {host}', { host: hostShortName(only, hosts) });
  }
  return done.length === 0
    ? t('未能同步')
    : t('已同步到 {n} 台，{m} 台未能同步', { n: done.length, m: failed });
}

export function SyncTargetIcon({
  target,
  className = 'size-4',
}: {
  target: AccountSyncTarget;
  className?: string;
}) {
  if (target.state === 'copying') return <RingSpinner aria-hidden className={className} />;
  if (target.state === 'waiting')
    return <Clock aria-hidden className={cn(className, 'text-content-secondary')} />;
  if (target.state === 'completed')
    return <CircleCheck aria-hidden className={cn(className, 'text-running-text')} />;
  return <CircleAlert aria-hidden className={cn(className, 'text-destructive')} />;
}

function RunList({
  sync,
  hosts,
  sourceName,
}: {
  sync: AccountSync;
  hosts: readonly AccountHost[];
  sourceName: string;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 flex-col" role="status">
      {sync.targets.map((row) => {
        const host = hosts.find((option) => option.id === row.hostId);
        if (host === undefined) return null;
        return (
          <TargetRow
            key={row.hostId}
            host={host}
            hosts={hosts}
            lead={<SyncTargetIcon target={row} />}
            {...(row.state === 'failed'
              ? { problem: syncFailureWord(row.failure, sourceName, t) }
              : {})}
          >
            {syncTargetWord(row, t)}
          </TargetRow>
        );
      })}
    </div>
  );
}

export function AccountSyncDialog({
  dialog,
}: {
  dialog: Extract<AccountDialog, { kind: 'sync' }>;
}) {
  const { t } = useI18n();
  const { hosts } = useAccountHosts();
  const calls = useAccountCalls();
  const { vendor } = dialog;
  const identity =
    accountIdentities(vendorHosts(hosts, vendor)).find((row) => row.key === dialog.identityKey) ??
    null;
  const existing = useAccountSyncFor(vendor, dialog.identityKey);
  const candidates = identity === null ? [] : syncCandidates(identity, hosts, vendor);
  const [picked, setPicked] = useState<ReadonlySet<string>>(
    () => new Set(candidates.filter((row) => takes(row.fit)).map((row) => row.host.id)),
  );
  const [auto, setAuto] = useState(true);
  const [syncId, setSyncId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [submittedFor, setSubmittedFor] = useState<string | null>(null);
  const started = useAccountSync(syncId);
  const sync = started ?? (existing?.authorize !== undefined ? existing : null);
  if (identity === null) return null;
  const source = identity.lead;
  const sourceName = hostShortName(source.host, hosts);
  const vendorName = VENDOR_MARKS[vendor].name;
  const mode = ACCOUNT_COPY_MODE[vendor];
  const subtitle = subtitleOf(mode, vendorName, sourceName, t);
  const authorizing = sync?.authorize !== undefined ? sync : null;
  const cancelAuthorize = () => {
    if (authorizing !== null)
      calls
        .cancelSyncAuthorization(authorizing.id)
        .catch((error: unknown) => toastError(t('未能取消授权，请重试。'), error));
    close();
  };
  const shell = (title: string, step: string, footer: ReactNode, body: ReactNode) => (
    <DialogShell
      title={title}
      subtitle={subtitle}
      size="m"
      onClose={authorizing === null ? close : cancelAuthorize}
      footer={footer}
    >
      <div
        data-testid="account-sync"
        data-mode={mode}
        data-step={step}
        className="flex min-w-0 flex-col gap-3"
      >
        <AccountTitle vendor={vendor} account={identity.lead.account} />
        {body}
      </div>
    </DialogShell>
  );

  if (mode === 'sign-in')
    return shell(
      t('同步到所有执行机'),
      'sign-in',
      closeButton(t('关闭')),
      <SignInList vendor={vendor} candidates={candidates} hosts={hosts} />,
    );

  if (sync === null) {
    const ids = candidates
      .filter((row) => takes(row.fit) && picked.has(row.host.id))
      .map((row) => row.host.id);
    const count = ids.length;
    const start = () =>
      calls
        .sync(
          { hostId: source.host.id, accountId: source.account.id, identityKey: identity.key },
          vendor,
          ids,
          auto,
        )
        .then(
          ({ syncId: id }) => (count === 0 ? close() : setSyncId(id)),
          (error: unknown) => toastError(t('未能开始同步，请重试。'), error),
        );
    const verb =
      count === 0
        ? t('开启自动同步')
        : mode === 'authorize-once'
          ? count === 1
            ? t('授权并同步')
            : t('授权并同步到 {n} 台', { n: count })
          : count === 1
            ? t('同步')
            : t('同步到 {n} 台', { n: count });
    return shell(
      t('同步到所有执行机'),
      'pick',
      <>
        {closeButton(t('取消'))}
        <Button
          variant="primary"
          className={DIALOG_BUTTON}
          data-testid="account-sync-start"
          disabled={count === 0 && (!auto || existing?.auto === true)}
          onClick={start}
        >
          {verb}
        </Button>
      </>,
      <PickList
        vendor={vendor}
        candidates={candidates}
        hosts={hosts}
        picked={picked}
        onPick={(hostId, on) =>
          setPicked((prev) => {
            const next = new Set(prev);
            if (on) next.add(hostId);
            else next.delete(hostId);
            return next;
          })
        }
        auto={auto}
        onAuto={setAuto}
      />,
    );
  }

  if (sync.authorize !== undefined) {
    const url = sync.authorize.url;
    const cancelButton = (
      <Button
        variant="secondary"
        className={DIALOG_BUTTON}
        data-testid="account-sync-cancel"
        onClick={cancelAuthorize}
      >
        {t('取消授权')}
      </Button>
    );
    const submit = () => {
      if (code.trim() === '' || url === undefined) return;
      setSubmittedFor(url);
      calls.submitSyncCode(sync.id, code.trim()).catch((error: unknown) => {
        setSubmittedFor(null);
        toastError(t('代码未能提交，请重试。'), error);
      });
    };
    if (url === undefined || submittedFor === url)
      return shell(
        t('授权 {vendor}', { vendor: vendorName }),
        'authorize-wait',
        cancelButton,
        <Waiting
          text={
            url === undefined
              ? t('正在 {host} 上启动授权…', { host: sourceName })
              : t('正在 {host} 上完成授权…', { host: sourceName })
          }
        />,
      );
    return shell(
      t('授权 {vendor}', { vendor: vendorName }),
      'authorize',
      <>
        {cancelButton}
        <Button
          variant="primary"
          className={DIALOG_BUTTON}
          data-testid="account-sync-submit"
          disabled={code.trim() === ''}
          onClick={submit}
        >
          {t('继续')}
        </Button>
      </>,
      <AuthorizeStep
        url={url}
        vendor={sync.vendor}
        code={code}
        onCode={setCode}
        onSubmit={submit}
      />,
    );
  }

  const busy = sync.targets.some(pending);
  const failed = sync.targets.filter((row) => row.state === 'failed');
  const retry = () =>
    calls
      .retrySync(
        sync.id,
        failed.map((row) => row.hostId),
      )
      .catch((error: unknown) => toastError(t('未能重试，请稍后重试。'), error));
  const footer = busy ? (
    closeButton(t('关闭'))
  ) : failed.length === 0 ? (
    <Button
      variant="primary"
      className={DIALOG_BUTTON}
      data-testid="account-sync-done"
      onClick={close}
    >
      {t('完成')}
    </Button>
  ) : (
    <>
      {closeButton(t('完成'))}
      <Button
        variant="primary"
        className={DIALOG_BUTTON}
        data-testid="account-sync-retry"
        onClick={retry}
      >
        {failed.length === 1 ? t('重试') : t('重试 {n} 台', { n: failed.length })}
      </Button>
    </>
  );
  return shell(
    runTitle(sync, hosts, t),
    busy ? 'copying' : failed.length > 0 ? 'partial' : 'done',
    footer,
    <RunList sync={sync} hosts={hosts} sourceName={sourceName} />,
  );
}
