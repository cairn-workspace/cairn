import {
  ACCOUNT_COPY_MODE,
  type AccountCopyFailure,
  type AccountCopyMode,
  type AccountVendor,
  OAR_HARNESS_CATALOG,
} from '@cairn/shared';
import { cn } from 'cn';
import { CircleAlert, CircleCheck } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import {
  type AccountCopyRun,
  type AccountCopyTarget,
  type AccountHost,
  isCoordinatorHost,
  useAccountCalls,
  useAccountCopy,
  useAccountHosts,
} from '../../api/runner-accounts.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { isImeComposing } from '../../lib/ime.js';
import { FORM_CONTROL_CLS } from '../form-layout.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { DIALOG_BUTTON, DialogShell } from '../ui/dialog-shell.js';
import { Input } from '../ui/input.js';
import { RingSpinner } from '../ui/ring-spinner.js';
import { toastError } from '../ui/toaster.js';
import { type AccountDialog, openAccountDialog } from './account-actions.js';
import { HostLabel } from './account-parts.js';
import { UrlBox } from './account-url-box.js';
import {
  type AccountIdentity,
  accountIdentities,
  accountName,
  hostShortName,
  needsSignIn,
  planBadgeLabel,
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

function cliName(vendor: AccountVendor): string {
  return vendor in OAR_HARNESS_CATALOG
    ? OAR_HARNESS_CATALOG[vendor as keyof typeof OAR_HARNESS_CATALOG].label
    : VENDOR_MARKS[vendor].name;
}

export function copyCandidates(
  identity: AccountIdentity,
  hosts: readonly AccountHost[],
  vendor: AccountVendor,
): Candidate[] {
  return hosts
    .filter((host) => !isCoordinatorHost(host))
    .map((host): Candidate => {
      const place = identity.places.find((row) => row.host.id === host.id);
      if (place !== undefined && !needsSignIn(place.account)) return { host, fit: 'has' };
      if (host.accounts[vendor] === undefined) return { host, fit: 'not-installed' };
      if (!host.online) return { host, fit: 'offline' };
      return { host, fit: place === undefined ? 'ready' : 'stale' };
    })
    .sort((a, b) => FIT_ORDER[a.fit] - FIT_ORDER[b.fit]);
}

export function canOfferCopy(
  identity: AccountIdentity,
  hosts: readonly AccountHost[],
  vendor: AccountVendor,
): boolean {
  const source = identity.lead;
  if (!source.host.online || needsSignIn(source.account) || isCoordinatorHost(source.host))
    return false;
  return copyCandidates(identity, hosts, vendor).some((row) => row.fit !== 'has');
}

function fitWord(fit: Fit, vendor: AccountVendor, t: TFunc): string {
  if (fit === 'has') return t('已登录');
  if (fit === 'stale') return t('需要登录');
  if (fit === 'offline') return t('离线');
  if (fit === 'not-installed') return t('未安装 {cli}', { cli: cliName(vendor) });
  return '';
}

function failureWord(failure: AccountCopyFailure | undefined, source: string, t: TFunc): string {
  if (failure === 'runner-outdated') return t('这台执行机的 Cairn 版本过旧，更新后请重试');
  if (failure === 'offline') return t('执行机离线，未能添加');
  if (failure === 'source-signed-out')
    return t('{host} 上的登录已失效，请先重新登录', { host: source });
  return t('添加后登录检查未通过');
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
      data-testid="account-copy-target"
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
          data-testid="account-copy-problem"
          className={cn('min-w-0 text-caption text-destructive', lead !== undefined && 'pl-6')}
        >
          {problem}
        </span>
      )}
    </div>
  );
}

function AccountHead({ identity, vendor }: { identity: AccountIdentity; vendor: AccountVendor }) {
  const { t } = useI18n();
  const { Mark } = VENDOR_MARKS[vendor];
  const plan = planBadgeLabel(identity.lead.account.plan);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Mark width={16} height={16} className="flex-none" />
      <span className="min-w-0 truncate text-ui font-medium text-foreground">
        {accountName(identity.lead.account, t)}
      </span>
      {plan !== '' && (
        <Badge variant="outline" className="flex-none font-normal text-content-secondary">
          {plan}
        </Badge>
      )}
    </span>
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
                data-testid="account-copy-sign-in"
                className="flex-none pointer-coarse:h-11"
                onClick={() => openAccountDialog({ kind: 'login', vendor, hostId: host.id })}
              >
                {t('登录')}
              </Button>
            ) : undefined
          }
        >
          {fitWord(fit, vendor, t)}
        </TargetRow>
      ))}
    </div>
  );
}

function PickList({
  vendor,
  candidates,
  hosts,
  picked,
  onPick,
}: {
  vendor: AccountVendor;
  candidates: readonly Candidate[];
  hosts: readonly AccountHost[];
  picked: ReadonlySet<string>;
  onPick: (hostId: string, on: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 flex-col">
      {candidates.map(({ host, fit }) => {
        const open = takes(fit);
        const word = fitWord(fit, vendor, t);
        return (
          <label
            key={host.id}
            data-testid="account-copy-option"
            data-host-id={host.id}
            data-fit={fit}
            className={cn(
              'flex min-h-10 min-w-0 items-center gap-2 rounded-(--radius-control) px-1 pointer-coarse:min-h-11',
              open && 'cursor-pointer hover:bg-(--menu-hover)',
            )}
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
  );
}

function AuthorizeStep({
  url,
  code,
  onCode,
  onSubmit,
}: {
  url: string;
  code: string;
  onCode: (code: string) => void;
  onSubmit: () => void;
}) {
  const { t } = useI18n();
  return (
    <div data-testid="account-copy-authorize" className="flex min-w-0 flex-col gap-3">
      <p className="m-0 text-ui text-foreground">{t('在这台设备上打开这个页面并授权。')}</p>
      <UrlBox url={url} />
      <p className="m-0 text-ui text-foreground">{t('授权后页面会显示一段代码，粘贴到这里。')}</p>
      <Input
        data-testid="account-copy-code"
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

function runTitle(run: AccountCopyRun, hosts: readonly AccountHost[], t: TFunc): string {
  const copying = run.targets.filter((row) => row.state === 'copying').length;
  const done = run.targets.filter((row) => row.state === 'completed');
  const failed = run.targets.filter((row) => row.state === 'failed').length;
  if (copying > 0) return t('正在添加到 {n} 台执行机', { n: run.targets.length });
  if (failed === 0) {
    const only = done.length === 1 ? hosts.find((host) => host.id === done[0]?.hostId) : undefined;
    return only === undefined
      ? t('已添加到 {n} 台执行机', { n: done.length })
      : t('已添加到 {host}', { host: hostShortName(only, hosts) });
  }
  return done.length === 0
    ? t('未能添加')
    : t('已添加到 {n} 台，{m} 台未能添加', { n: done.length, m: failed });
}

function RunList({
  run,
  hosts,
  sourceName,
}: {
  run: AccountCopyRun;
  hosts: readonly AccountHost[];
  sourceName: string;
}) {
  const { t } = useI18n();
  const icon = (row: AccountCopyTarget) =>
    row.state === 'copying' ? (
      <RingSpinner aria-hidden className="size-4" />
    ) : row.state === 'completed' ? (
      <CircleCheck aria-hidden className="size-4 text-running-text" />
    ) : (
      <CircleAlert aria-hidden className="size-4 text-destructive" />
    );
  const word = (row: AccountCopyTarget) =>
    row.state === 'copying'
      ? t('正在添加…')
      : row.state === 'completed'
        ? t('已登录')
        : t('未能添加');
  return (
    <div className="flex min-w-0 flex-col" role="status">
      {run.targets.map((row) => {
        const host = hosts.find((option) => option.id === row.hostId);
        if (host === undefined) return null;
        return (
          <TargetRow
            key={row.hostId}
            host={host}
            hosts={hosts}
            lead={icon(row)}
            {...(row.state === 'failed'
              ? { problem: failureWord(row.failure, sourceName, t) }
              : {})}
          >
            {word(row)}
          </TargetRow>
        );
      })}
    </div>
  );
}

export function AccountCopyDialog({
  dialog,
}: {
  dialog: Extract<AccountDialog, { kind: 'copy' }>;
}) {
  const { t } = useI18n();
  const { hosts } = useAccountHosts();
  const calls = useAccountCalls();
  const { vendor } = dialog;
  const identity =
    accountIdentities(vendorHosts(hosts, vendor)).find((row) => row.key === dialog.identityKey) ??
    null;
  const candidates = identity === null ? [] : copyCandidates(identity, hosts, vendor);
  const [picked, setPicked] = useState<ReadonlySet<string>>(
    () => new Set(candidates.filter((row) => takes(row.fit)).map((row) => row.host.id)),
  );
  const [copyId, setCopyId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const run = useAccountCopy(copyId);
  if (identity === null) return null;
  const source = identity.lead;
  const sourceName = hostShortName(source.host, hosts);
  const vendorName = VENDOR_MARKS[vendor].name;
  const mode = ACCOUNT_COPY_MODE[vendor];
  const subtitle = subtitleOf(mode, vendorName, sourceName, t);
  const shell = (title: string, step: string, footer: ReactNode, body: ReactNode) => (
    <DialogShell title={title} subtitle={subtitle} size="m" onClose={close} footer={footer}>
      <div
        data-testid="account-copy"
        data-mode={mode}
        data-step={step}
        className="flex min-w-0 flex-col gap-3"
      >
        <AccountHead identity={identity} vendor={vendor} />
        {body}
      </div>
    </DialogShell>
  );

  if (mode === 'sign-in')
    return shell(
      t('添加到其他执行机'),
      'sign-in',
      closeButton(t('关闭')),
      <SignInList vendor={vendor} candidates={candidates} hosts={hosts} />,
    );

  if (run === null) {
    const count = picked.size;
    const start = () => {
      const ids = candidates
        .filter((row) => takes(row.fit) && picked.has(row.host.id))
        .map((row) => row.host.id);
      calls.copy(source.host.id, vendor, source.account.id, ids).then(
        ({ copyId: id }) => setCopyId(id),
        (error: unknown) => toastError(t('未能开始添加，请重试。'), error),
      );
    };
    const verb =
      mode === 'authorize-once'
        ? count <= 1
          ? t('授权并添加')
          : t('授权并添加到 {n} 台', { n: count })
        : count <= 1
          ? t('添加')
          : t('添加到 {n} 台执行机', { n: count });
    return shell(
      t('添加到其他执行机'),
      'pick',
      <>
        {closeButton(t('取消'))}
        <Button
          variant="primary"
          className={DIALOG_BUTTON}
          data-testid="account-copy-start"
          disabled={count === 0}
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
      />,
    );
  }

  if (run.authorizeUrl !== undefined) {
    const submit = () => {
      if (code.trim() === '') return;
      calls
        .submitCopyCode(run.id, code.trim())
        .catch((error: unknown) => toastError(t('代码未能提交，请重试。'), error));
    };
    return shell(
      t('授权 {vendor}', { vendor: vendorName }),
      'authorize',
      <>
        {closeButton(t('取消'))}
        <Button
          variant="primary"
          className={DIALOG_BUTTON}
          data-testid="account-copy-submit"
          disabled={code.trim() === ''}
          onClick={submit}
        >
          {t('继续')}
        </Button>
      </>,
      <AuthorizeStep url={run.authorizeUrl} code={code} onCode={setCode} onSubmit={submit} />,
    );
  }

  const copying = run.targets.some((row) => row.state === 'copying');
  const failed = run.targets.filter((row) => row.state === 'failed');
  const retry = () =>
    calls
      .retryCopy(
        run.id,
        failed.map((row) => row.hostId),
      )
      .catch((error: unknown) => toastError(t('未能重试，请稍后重试。'), error));
  const footer = copying ? (
    closeButton(t('关闭'))
  ) : failed.length === 0 ? (
    <Button
      variant="primary"
      className={DIALOG_BUTTON}
      data-testid="account-copy-done"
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
        data-testid="account-copy-retry"
        onClick={retry}
      >
        {failed.length === 1 ? t('重试') : t('重试 {n} 台', { n: failed.length })}
      </Button>
    </>
  );
  return shell(
    runTitle(run, hosts, t),
    copying ? 'copying' : failed.length > 0 ? 'partial' : 'done',
    footer,
    <RunList run={run} hosts={hosts} sourceName={sourceName} />,
  );
}
