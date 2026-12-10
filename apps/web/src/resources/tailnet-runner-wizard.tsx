import type {
  RunnerBootstrapErrorKind,
  RunnerBootstrapJob,
  TailnetDiscovery,
  TailnetPeer,
} from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Circle, ExternalLink, Laptop, Monitor, Server, Smartphone, X } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { useTailnetBootstrap } from '../api/hooks.js';
import { relativeTime } from '../board/rel-time.js';
import { EmptyState } from '../components/empty-state.js';
import { ListCard } from '../components/list-card.js';
import { SettingsCard, SettingsRow } from '../components/settings-list.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import {
  DIALOG_PRIMARY_BUTTON,
  DIALOG_TEXT_BUTTON,
  DialogShell,
} from '../components/ui/dialog-shell.js';
import { Field, FieldLabel } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';

const ACTIVE_STATUSES = new Set(['installing', 'enrolling', 'starting']);
const ROW_CLS =
  'flex min-h-13 w-full items-center gap-3 rounded-none px-3.5 py-3 text-left whitespace-normal pointer-coarse:min-h-11 aria-pressed:bg-secondary/40 disabled:hover:bg-transparent';

function osLabel(os: string): string {
  if (os === 'linux') return 'Linux';
  if (os === 'darwin') return 'macOS';
  if (os === 'windows') return 'Windows';
  if (os === 'ios') return 'iOS';
  if (os === 'android') return 'Android';
  return os;
}

function PeerIcon({ os }: { os: string }) {
  if (os === 'linux') return <Server aria-hidden className="size-5" strokeWidth={1.75} />;
  if (os === 'darwin') return <Laptop aria-hidden className="size-5" strokeWidth={1.75} />;
  if (os === 'ios' || os === 'android') {
    return <Smartphone aria-hidden className="size-5" strokeWidth={1.75} />;
  }
  return <Monitor aria-hidden className="size-5" strokeWidth={1.75} />;
}

function peerLabel(peer: TailnetPeer, t: TFunc): string {
  if (peer.enrolledMachineId !== null) return t('已接入');
  if (peer.readiness === 'ready') return t('可直接添加');
  if (peer.readiness === 'needs-ssh') return t('需要开启 SSH');
  if (peer.readiness === 'offline') return t('离线');
  return t('需要手动安装');
}

function peerSubtitle(peer: TailnetPeer, t: TFunc) {
  if (peer.enrolledMachineId !== null) return `${osLabel(peer.os)} · ${t('已接入')}`;
  if (peer.readiness === 'offline') {
    const seen = peer.lastSeen === null ? t('较早') : relativeTime(peer.lastSeen, Date.now(), t);
    return `${osLabel(peer.os)} · ${t('离线 · 上次在线 {time}', { time: seen })}`;
  }
  if (peer.reason === 'linux-no-ssh') {
    return `${osLabel(peer.os)} · ${t('需要在这台电脑开启 Tailscale SSH：tailscale set --ssh')}`;
  }
  if (peer.reason === 'macos-no-ssh') {
    return `${osLabel(peer.os)} · ${t('macOS 版 Tailscale 不能开启 Tailscale SSH，可手动安装')}`;
  }
  if (peer.reason === 'windows') {
    return `${osLabel(peer.os)} · ${t('Windows 不能运行 Tailscale SSH，可手动安装')}`;
  }
  if (peer.reason === 'mobile') return `${osLabel(peer.os)} · ${t('手机和平板不能作为执行机')}`;
  if (peer.reason === 'unreachable')
    return `${osLabel(peer.os)} · ${t('在线，但连接不到，可手动安装')}`;
  if (peer.reason === 'key-expired')
    return `${osLabel(peer.os)} · ${t('离线 · 上次在线 {time}', { time: t('较早') })}`;
  return `${osLabel(peer.os)} · ${t('在线')} · ${t('Tailscale SSH 已开启')}`;
}

function TailnetPeerRow({
  peer,
  selected,
  onSelect,
}: {
  peer: TailnetPeer;
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const selectable = peer.readiness === 'ready' && peer.enrolledMachineId === null;
  return (
    <Button
      variant="ghost"
      className={ROW_CLS}
      aria-pressed={selectable ? selected : undefined}
      disabled={!selectable}
      data-testid={`tailnet-peer-${peer.id}`}
      onClick={onSelect}
    >
      <span className="flex-none text-content-secondary">
        <PeerIcon os={peer.os} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-foreground">{peer.name}</span>
          <Badge
            variant={
              peer.readiness === 'ready' && peer.enrolledMachineId === null
                ? 'secondary'
                : 'outline'
            }
            className="shrink-0"
          >
            {peerLabel(peer, t)}
          </Badge>
        </span>
        <span className="text-meta text-balance text-content-secondary">
          {peerSubtitle(peer, t)}
        </span>
      </span>
      {selectable && (
        <span
          aria-hidden="true"
          className="flex size-4 flex-none items-center justify-center rounded-full border border-border"
        >
          {selected && <span className="size-2 rounded-full bg-foreground" />}
        </span>
      )}
    </Button>
  );
}

function PeerChooser({
  peers,
  selectedPeerId,
  onSelect,
}: {
  peers: TailnetPeer[];
  selectedPeerId: string | null;
  onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-ui text-content-secondary">
        {t('选一台电脑，Cairn 会安装、配对并启动，通常一到两分钟。')}
      </p>
      <div className="flex items-center justify-between gap-3">
        <h3 className="m-0 text-ui font-medium text-foreground">
          {t('在 Tailscale 里找到 {count} 台电脑', { count: peers.length })}
        </h3>
        <span className="text-meta text-content-tertiary">{t('刚刚检查')}</span>
      </div>
      {peers.length === 0 ? (
        <EmptyState
          icon={Monitor}
          title={t('没有找到可添加的电脑')}
          className="py-6"
          testId="tailnet-peer-empty"
        />
      ) : (
        <fieldset data-testid="tailnet-peer-list" className="m-0 min-w-0 border-0 p-0">
          <legend className="sr-only">{t('选择执行机')}</legend>
          <ListCard outlined>
            {peers.map((peer) => (
              <TailnetPeerRow
                key={peer.id}
                peer={peer}
                selected={peer.id === selectedPeerId}
                onSelect={() => onSelect(peer.id)}
              />
            ))}
          </ListCard>
        </fieldset>
      )}
      <p className="m-0 text-meta text-content-tertiary">
        {t('只有开启了 Tailscale SSH 的 Linux 或 Mac 可以直接添加；其它电脑会说明差哪一步。')}
      </p>
    </div>
  );
}

function PeerChooserSkeleton() {
  return (
    <div className="flex flex-col gap-3" data-testid="tailnet-peer-loading">
      <Skeleton className="h-5 w-3/4" />
      <Skeleton className="h-4 w-40" />
      <ListCard outlined>
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="flex h-13 items-center gap-3 px-3.5">
            <Skeleton className="size-5" />
            <div className="flex flex-1 flex-col gap-1">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-3 w-3/4" />
            </div>
          </div>
        ))}
      </ListCard>
    </div>
  );
}

function errorCopy(kind: RunnerBootstrapErrorKind | null, step: string, t: TFunc) {
  if (kind === 'auth-refused') {
    return {
      title: t('这台电脑不允许 Cairn 登录'),
      message: t('检查 Tailscale ACL，或换一个登录用户。'),
    };
  }
  if (kind === 'host-key-unknown')
    return {
      title: t('SSH 主机密钥未知'),
      message: t('安装失败，已安装的部分会保留。重试会从这一步继续。'),
    };
  if (kind === 'host-key-changed')
    return {
      title: t('SSH 主机密钥已变化'),
      message: t('安装失败，已安装的部分会保留。重试会从这一步继续。'),
    };
  if (kind === 'no-node')
    return {
      title: t('未能安装 Node.js'),
      message: t(
        'Cairn 会在这台电脑上安装一份自己的 Node.js；下载失败时请确认它能访问 nodejs.org，然后重试。',
      ),
    };
  if (kind === 'network-unreachable')
    return {
      title: t('无法通过 Tailscale 连接'),
      message: t('安装失败，已安装的部分会保留。重试会从这一步继续。'),
    };
  if (kind === 'enrollment-expired')
    return {
      title: t('加入凭证已过期'),
      message: t('安装失败，已安装的部分会保留。重试会从这一步继续。'),
    };
  if (kind === 'interrupted' || kind === 'cancelled')
    return { title: t('安装被中断'), message: t('关闭后可以稍后重试；已安装的部分会保留。') };
  if (kind === 'remote-command') {
    return {
      title:
        step === 'enrolling'
          ? t('注册执行机时失败')
          : step === 'starting'
            ? t('启动失败')
            : t('安装失败'),
      message: t('安装失败，已安装的部分会保留。重试会从这一步继续。'),
    };
  }
  return { title: t('安装失败'), message: t('安装失败，已安装的部分会保留。重试会从这一步继续。') };
}

function LoginUserField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  return (
    <Field>
      <FieldLabel htmlFor="tailnet-login-user">{t('登录用户')}</FieldLabel>
      <Input
        id="tailnet-login-user"
        value={value}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

type StepState = 'done' | 'running' | 'failed' | 'pending';

function StepMark({ state }: { state: StepState }) {
  if (state === 'done') {
    return (
      <span className="flex size-5.5 flex-none items-center justify-center rounded-full bg-primary text-primary-foreground">
        <Check aria-hidden className="size-4" strokeWidth={1.75} />
      </span>
    );
  }
  if (state === 'failed') {
    return (
      <span className="flex size-5.5 flex-none items-center justify-center rounded-full bg-destructive/10 text-destructive">
        <X aria-hidden className="size-4" strokeWidth={1.75} />
      </span>
    );
  }
  if (state === 'running') {
    return (
      <span className="flex size-5.5 flex-none items-center justify-center rounded-full border border-border text-foreground">
        <RingSpinner className="size-3.5" />
      </span>
    );
  }
  return (
    <span className="flex size-5.5 flex-none items-center justify-center rounded-full border border-border text-content-tertiary">
      <Circle aria-hidden className="size-4" strokeWidth={1.75} />
    </span>
  );
}

function BootstrapStep({
  state,
  title,
  detail,
  children,
  testId,
}: {
  state: StepState;
  title: string;
  detail?: string;
  children?: ReactNode;
  testId?: string;
}) {
  return (
    <div className="flex gap-3" data-testid={testId}>
      <StepMark state={state} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-ui font-medium text-foreground">{title}</span>
        {detail !== undefined && <span className="text-meta text-content-secondary">{detail}</span>}
        {children}
      </div>
    </div>
  );
}

function BootstrapProgress({
  job,
  loginUser,
  onLoginUser,
  onContinue,
  continuePending,
}: {
  job: RunnerBootstrapJob;
  loginUser: string;
  onLoginUser: (value: string) => void;
  onContinue: () => void;
  continuePending: boolean;
}) {
  const { t } = useI18n();
  const failed =
    job.status === 'failed' || job.status === 'interrupted' || job.status === 'cancelled';
  const checking = job.errorKind === 'check-mode';
  const installDone =
    job.installPath !== null || job.step !== 'installing' || job.status === 'online';
  const enrollDone = job.step === 'starting' || job.status === 'online';
  const startDone = job.status === 'online';
  const installState: StepState =
    failed && job.step === 'installing' ? 'failed' : installDone ? 'done' : 'running';
  const enrollState: StepState =
    failed && job.step === 'enrolling'
      ? 'failed'
      : enrollDone
        ? 'done'
        : checking || job.step === 'enrolling'
          ? 'running'
          : 'pending';
  const startState: StepState =
    failed && job.step === 'starting'
      ? 'failed'
      : startDone
        ? 'done'
        : job.step === 'starting'
          ? 'running'
          : 'pending';
  const copy = errorCopy(job.errorKind, job.step, t);
  const statusLabel = checking
    ? t('等待确认')
    : failed
      ? t('安装失败')
      : startDone
        ? t('已接入')
        : t('安装中');
  return (
    <div className="flex flex-col gap-4" data-testid="tailnet-progress">
      <div className="flex items-center gap-3" role="status">
        <span className="flex size-10 flex-none items-center justify-center rounded-(--radius-control) bg-card text-content-secondary ring-1 ring-border">
          <PeerIcon os={job.os} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate font-medium text-foreground">{job.peerName}</span>
          <span className="text-meta text-content-secondary">
            {osLabel(job.os)} · {t('Tailscale')}
          </span>
        </div>
        <Badge variant={failed ? 'destructive' : 'secondary'}>{statusLabel}</Badge>
      </div>
      <div className="flex flex-col gap-4">
        <BootstrapStep
          state={installState}
          title={t('安装 Cairn 命令行')}
          detail={
            job.installPath === null ? undefined : t('已装到 {path}', { path: job.installPath })
          }
          testId={failed && job.step === 'installing' ? 'tailnet-failed' : undefined}
        >
          {failed && job.step === 'installing' && (
            <div className="mt-1 flex flex-col gap-3 rounded-(--radius-control) border border-border border-l-2 border-l-destructive bg-card p-3">
              <div className="flex flex-col gap-1">
                <span className="text-ui font-medium text-foreground">{copy.title}</span>
                <span className="text-meta text-balance text-content-secondary">
                  {copy.message}
                </span>
              </div>
              {job.errorKind === 'auth-refused' && (
                <LoginUserField value={loginUser} onChange={onLoginUser} />
              )}
            </div>
          )}
        </BootstrapStep>
        <BootstrapStep
          state={enrollState}
          title={t('注册为执行机')}
          detail={job.step === 'enrolling' && !checking && !failed ? t('正在验证…') : undefined}
          testId={
            checking
              ? 'tailnet-check'
              : failed && job.step === 'enrolling'
                ? 'tailnet-failed'
                : undefined
          }
        >
          {checking && (
            <div className="mt-1 flex flex-col gap-3 rounded-(--radius-control) border border-border bg-card p-3">
              <div className="flex flex-col gap-1">
                <span className="text-ui font-medium text-foreground">
                  {t('在 Tailscale 里确认这次连接')}
                </span>
                <span className="text-meta text-balance text-content-secondary">
                  {t('Tailscale 默认要求首次 SSH 连接在浏览器里确认。确认后 12 小时内不再询问。')}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {job.consentUrl !== null && (
                  <Button
                    variant="outline"
                    size="sm"
                    render={<a href={job.consentUrl} target="_blank" rel="noreferrer" />}
                  >
                    <ExternalLink aria-hidden className="size-4" strokeWidth={1.75} />
                    {t('打开确认页')}
                  </Button>
                )}
                <Button
                  size="sm"
                  className={DIALOG_PRIMARY_BUTTON}
                  disabled={continuePending}
                  onClick={onContinue}
                >
                  {t('已确认，继续')}
                </Button>
              </div>
            </div>
          )}
          {failed && job.step === 'enrolling' && (
            <div className="mt-1 flex flex-col gap-3 rounded-(--radius-control) border border-border border-l-2 border-l-destructive bg-card p-3">
              <div className="flex flex-col gap-1">
                <span className="text-ui font-medium text-foreground">{copy.title}</span>
                <span className="text-meta text-balance text-content-secondary">
                  {copy.message}
                </span>
              </div>
              {job.errorKind === 'auth-refused' && (
                <LoginUserField value={loginUser} onChange={onLoginUser} />
              )}
            </div>
          )}
        </BootstrapStep>
        <BootstrapStep
          state={startState}
          title={t('启动并上线')}
          detail={t('后台常驻，跟随登录启动')}
          testId={failed && job.step === 'starting' ? 'tailnet-failed' : undefined}
        >
          {failed && job.step === 'starting' && (
            <div className="mt-1 rounded-(--radius-control) border border-border border-l-2 border-l-destructive bg-card p-3">
              <span className="block text-ui font-medium text-foreground">{copy.title}</span>
              <span className="mt-1 block text-meta text-balance text-content-secondary">
                {copy.message}
              </span>
            </div>
          )}
        </BootstrapStep>
      </div>
      <p className="m-0 text-meta text-content-tertiary">
        {failed
          ? t('关闭后可以稍后重试；已安装的部分会保留。')
          : t('可以关闭这个窗口，安装会在后台继续；完成后会出现在执行机列表。')}
      </p>
    </div>
  );
}

function BootstrapDone({ job }: { job: RunnerBootstrapJob }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-4" data-testid="tailnet-online">
      <div className="flex flex-col items-center gap-2 py-3 text-center">
        <span className="flex size-11 items-center justify-center rounded-full bg-primary text-primary-foreground">
          <Check aria-hidden className="size-5" strokeWidth={1.75} />
        </span>
        <span className="text-heading font-title text-foreground">
          {t('{name} 已上线', { name: job.peerName })}
        </span>
        <span className="text-ui text-content-secondary">
          {t('可以接收 Coordinator 的任务了。')}
        </span>
      </div>
      <SettingsCard>
        <SettingsRow label={t('系统')}>{osLabel(job.os)}</SettingsRow>
        <SettingsRow label={t('连接方式')}>{t('Tailscale')}</SettingsRow>
        <SettingsRow label={t('运行方式')}>
          {job.service === 'detached' ? t('后台运行') : t('后台常驻，跟随登录启动')}
        </SettingsRow>
      </SettingsCard>
    </div>
  );
}

export function useTailnetRunnerWizardView({
  discovery,
  loading,
  onClose,
  onManual,
}: {
  discovery: TailnetDiscovery | undefined;
  loading: boolean;
  onClose: () => void;
  onManual: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const bootstrap = useTailnetBootstrap();
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<RunnerBootstrapJob | null>(null);
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(null);
  const [loginUser, setLoginUser] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [showSkeleton, setShowSkeleton] = useState(false);
  const peers = discovery?.peers ?? [];
  const jobs = discovery?.jobs ?? [];

  useEffect(() => {
    if (!loading) {
      setShowSkeleton(false);
      return;
    }
    const timer = window.setTimeout(() => setShowSkeleton(true), 200);
    return () => window.clearTimeout(timer);
  }, [loading]);

  useEffect(() => {
    if (activeJob === null && discovery !== undefined) {
      const now = Date.now();
      const candidate =
        jobs.find(
          (job) =>
            job.id !== dismissedJobId &&
            (ACTIVE_STATUSES.has(job.status) || job.errorKind === 'check-mode'),
        ) ??
        jobs.find(
          (job) =>
            job.id !== dismissedJobId &&
            ['failed', 'cancelled', 'interrupted', 'online'].includes(job.status) &&
            now - job.updatedAt < 10 * 60_000,
        );
      if (candidate !== undefined) {
        setActiveJob(candidate);
        setLoginUser(candidate.loginUser);
      }
    }
  }, [activeJob, discovery, dismissedJobId, jobs]);

  useEffect(() => {
    if (activeJob === null || discovery === undefined) return;
    const fresh = discovery.jobs.find((job) => job.id === activeJob.id);
    if (fresh !== undefined && fresh.updatedAt >= activeJob.updatedAt) setActiveJob(fresh);
  }, [activeJob, discovery]);

  useEffect(() => {
    if (selectedPeerId !== null || discovery === undefined) return;
    const first = discovery.peers.find(
      (peer) => peer.readiness === 'ready' && peer.enrolledMachineId === null,
    );
    setSelectedPeerId(first?.id ?? null);
  }, [discovery, selectedPeerId]);

  useEffect(() => {
    if (activeJob?.status !== 'online') return;
    void queryClient.invalidateQueries({ queryKey: ['machines'] });
  }, [activeJob?.id, activeJob?.status, queryClient]);

  const done = activeJob?.status === 'online';
  const failed =
    activeJob !== null && ['failed', 'cancelled', 'interrupted'].includes(activeJob.status);
  const checking = activeJob?.errorKind === 'check-mode';
  const selected = peers.find((peer) => peer.id === selectedPeerId) ?? null;
  const title = done
    ? t('已添加执行机')
    : activeJob === null
      ? t('添加执行机')
      : t('正在添加执行机');
  const footer = (() => {
    if (done && activeJob !== null) {
      return (
        <Button
          className={DIALOG_PRIMARY_BUTTON}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            window.setTimeout(() => {
              setDismissedJobId(activeJob.id);
              setActiveJob(null);
            }, 300);
          }}
        >
          {t('完成')}
        </Button>
      );
    }
    if (activeJob !== null) {
      return (
        <>
          <Button variant="secondary" className={DIALOG_TEXT_BUTTON} onClick={onClose}>
            {failed ? t('关闭') : t('关闭，后台继续')}
          </Button>
          {failed && (
            <Button
              className={DIALOG_PRIMARY_BUTTON}
              disabled={bootstrap.retry.isPending}
              onClick={() =>
                bootstrap.retry.mutate(
                  {
                    id: activeJob.id,
                    body: loginUser.trim() === '' ? {} : { loginUser: loginUser.trim() },
                  },
                  {
                    onSuccess: (job) => {
                      setActiveJob(job);
                      setActionError(null);
                    },
                    onError: (error) => {
                      markErrorSurfaced(error);
                      setActionError(t('操作失败，请重试。'));
                    },
                  },
                )
              }
            >
              {checking ? t('已确认，继续') : t('重试')}
            </Button>
          )}
        </>
      );
    }
    return (
      <>
        <Button variant="ghost" onClick={onManual}>
          {t('手动设置')}
        </Button>
        <Button
          className={DIALOG_PRIMARY_BUTTON}
          data-testid="tailnet-start"
          disabled={selected === null || bootstrap.start.isPending}
          onClick={() => {
            if (selected === null) return;
            setActionError(null);
            bootstrap.start.mutate(
              { peerId: selected.id },
              {
                onSuccess: (job) => {
                  setActiveJob(job);
                  setSelectedPeerId(job.peerId);
                  setLoginUser(job.loginUser);
                },
                onError: (error) => {
                  markErrorSurfaced(error);
                  setActionError(t('操作失败，请重试。'));
                },
              },
            );
          }}
        >
          {bootstrap.start.isPending ? t('正在安装…') : t('开始安装')}
        </Button>
      </>
    );
  })();

  const body = (
    <div className="flex min-h-[min(424px,calc(100dvh-220px))] min-w-0 flex-col gap-3">
      {activeJob !== null ? (
        done ? (
          <BootstrapDone job={activeJob} />
        ) : (
          <BootstrapProgress
            job={activeJob}
            loginUser={loginUser}
            onLoginUser={setLoginUser}
            continuePending={bootstrap.retry.isPending}
            onContinue={() =>
              bootstrap.retry.mutate(
                { id: activeJob.id, body: {} },
                {
                  onSuccess: setActiveJob,
                  onError: (error) => {
                    markErrorSurfaced(error);
                    setActionError(t('操作失败，请重试。'));
                  },
                },
              )
            }
          />
        )
      ) : loading ? (
        <div aria-busy="true" className={showSkeleton ? 'opacity-100' : 'opacity-0'}>
          <PeerChooserSkeleton />
        </div>
      ) : (
        <PeerChooser peers={peers} selectedPeerId={selectedPeerId} onSelect={setSelectedPeerId} />
      )}
      <div className="min-h-5">
        {actionError !== null && (
          <p role="alert" className="m-0 text-meta text-destructive">
            {actionError}
          </p>
        )}
      </div>
    </div>
  );

  return { title, footer, body };
}

export function TailnetRunnerWizard({
  open,
  discovery,
  loading,
  onClose,
  onManual,
}: {
  open: boolean | undefined;
  discovery: TailnetDiscovery | undefined;
  loading: boolean;
  onClose: () => void;
  onManual: () => void;
}) {
  const { title, footer, body } = useTailnetRunnerWizardView({
    discovery,
    loading,
    onClose,
    onManual,
  });

  return (
    <DialogShell title={title} open={open} onClose={onClose} size="l" footer={footer}>
      {body}
    </DialogShell>
  );
}
