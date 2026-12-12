import {
  isWebSocketSignalUrl,
  OWNER_PASSWORD_MIN_CHARS,
  type PairedDevice,
  type PairingCodeResponse,
  pairingLink,
  type RemoteRoute,
} from '@cairn/shared';
import { Smartphone } from 'lucide-react';
import type { FormEvent, ReactNode } from 'react';
import { useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { signOutSession } from '../api/auth.js';
import {
  useClerkAuthConfig,
  useOwnerPasswordState,
  usePairingGrants,
  useRemoteDevices,
  useRemoteMutations,
  useRemoteRoutes,
} from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { relativeTime } from '../board/rel-time.js';
import { CopyIconButton } from '../components/copy-icon-button.js';
import { EmptyState } from '../components/empty-state.js';
import { QrCode } from '../components/qr-code.js';
import { SettingsCard, SettingsRow, SettingsSection } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_PRIMARY_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { Empty } from '../components/ui/empty.js';
import { Input } from '../components/ui/input.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import { StatusChip } from '../components/ui/status-chip.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { loadClerkScript } from '../lib/clerk-loader.js';
import { copyTextWithFeedback } from '../lib/clipboard.js';
import {
  isLoopbackOrigin,
  type PairingCandidate,
  pairingCandidateLabel,
  pairingCandidates,
} from '../lib/pairing-origin.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import { PageShell } from '../pages/shell.js';
import {
  ResourceList,
  ResourceRow,
  RowDesc,
  RowLine,
  RowText,
  RowTitle,
} from '../resources/parts.js';

export const REMOTE_ACCESS_ROUTE = 'remote-access';

export function formatDeviceActivity(device: PairedDevice, now: number, t: TFunc): string {
  if (device.lastSeenAt !== null) {
    return t('最近活跃：{time}', { time: relativeTime(device.lastSeenAt, now, t) || t('刚刚') });
  }
  return t('添加于 {time}', { time: relativeTime(device.createdAt, now, t) || t('刚刚') });
}

export function RemoteRoutesSection({
  routes,
  action,
}: {
  routes: readonly RemoteRoute[];
  action?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <SettingsSection
      title={t('访问地址')}
      testId="remote-routes-section"
      action={action}
      className="mt-4"
    >
      <ResourceList className="mt-0">
        {routes.map((route) => (
          <ResourceRow key={route.url}>
            <RowText>
              <RowTitle className="font-mono">{route.url}</RowTitle>
              <RowDesc>{route.kind === 'tailnet' ? t('Tailscale') : t('局域网')}</RowDesc>
            </RowText>
            <CopyIconButton
              text={route.url}
              label={t('复制地址')}
              copiedLabel={t('已复制')}
              testId={`copy-route-${route.kind}`}
            />
          </ResourceRow>
        ))}
      </ResourceList>
    </SettingsSection>
  );
}

export function formatDeviceName(name: string, t: TFunc): string {
  return name === 'Browser' ? t('网页浏览器') : name;
}

export function PairedDevicesSection({
  devices,
  now = Date.now(),
  revokingPending,
  onRevoke,
}: {
  devices: readonly PairedDevice[];
  now?: number;
  revokingPending: boolean;
  onRevoke: (target: { id: string; name: string }) => void;
}) {
  const { t } = useI18n();
  return (
    <SettingsSection title={t('已登录设备')} testId="remote-devices-section" className="mt-6">
      <ResourceList className="mt-0">
        {devices.map((device) => {
          const displayName = formatDeviceName(device.name, t);
          return (
            <ResourceRow key={device.id}>
              <RowText>
                <RowLine>
                  <RowTitle>{displayName}</RowTitle>
                  {device.current && <StatusChip tone="done">{t('当前设备')}</StatusChip>}
                </RowLine>
                <RowDesc>{formatDeviceActivity(device, now, t)}</RowDesc>
              </RowText>
              <Button
                variant="ghost"
                className={DIALOG_PRIMARY_BUTTON}
                disabled={revokingPending}
                onClick={() => onRevoke({ id: device.id, name: displayName })}
              >
                {t('撤销设备')}
              </Button>
            </ResourceRow>
          );
        })}
      </ResourceList>
    </SettingsSection>
  );
}

function selectedCandidateLabel(
  candidates: PairingCandidate[],
  origin: string,
  t: (key: string) => string,
): string {
  const found = candidates.find((candidate) => candidate.origin === origin);
  return found === undefined ? origin : pairingCandidateLabel(candidates, found, t);
}

export function buildRemotePairingLink(input: {
  origin: string;
  code: string;
  environmentId: string;
  signalUrl?: string | null;
  signalToken?: string | null;
}): { link: string; displayTarget: string } {
  const wsSignal = isWebSocketSignalUrl(input.signalUrl);
  const link = pairingLink({
    origin: input.origin,
    code: input.code,
    environmentId: input.environmentId,
    ...(wsSignal ? { signal: input.signalUrl, sig: input.signalToken ?? null } : {}),
  });
  const displayTarget =
    wsSignal && isLoopbackOrigin(input.origin) ? (input.signalUrl ?? input.origin) : input.origin;
  return { link, displayTarget };
}

export function PairingDialog({
  pairing,
  candidates,
  environmentId,
  signalUrl,
  signalToken,
  onClose,
}: {
  pairing: PairingCodeResponse;
  candidates: PairingCandidate[];
  environmentId: string;
  signalUrl?: string | null;
  signalToken?: string | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [chosen, setChosen] = useState<string>(candidates[0]?.origin ?? '');
  const [copied, setCopied] = useState(false);
  const origin = candidates.some((candidate) => candidate.origin === chosen)
    ? chosen
    : (candidates[0]?.origin ?? '');
  const { link, displayTarget } = buildRemotePairingLink({
    origin,
    code: pairing.code,
    environmentId,
    signalUrl,
    signalToken,
  });
  return (
    <DialogShell
      title={t('配对新设备')}
      hint={t('5 分钟内有效，只能用一次。')}
      onClose={onClose}
      footer={
        <Button
          className={DIALOG_PRIMARY_BUTTON}
          onClick={() =>
            copyTextWithFeedback(
              link,
              () => {
                setCopied(true);
                toastSuccess(t('已复制链接'));
              },
              (error) => toastError(t('复制失败，请重试。'), error),
            )
          }
        >
          {copied ? t('已复制') : t('复制链接')}
        </Button>
      }
    >
      <div className="flex flex-col items-center gap-3">
        <div className="rounded-xl border border-border bg-(--qr-light) p-3">
          <QrCode text={link} label={t('配对二维码')} />
        </div>
        {candidates.length > 1 && (
          <Select
            value={origin}
            onValueChange={(next) => {
              setChosen(next ?? origin);
              setCopied(false);
            }}
          >
            <SelectTrigger className="w-full max-w-72" data-testid="pairing-route-select">
              <SelectValue>{selectedCandidateLabel(candidates, origin, t)}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {candidates.map((candidate) => (
                <SelectItem key={candidate.origin} value={candidate.origin}>
                  {pairingCandidateLabel(candidates, candidate, t)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <p
          title={displayTarget}
          className="m-0 max-w-full truncate rounded-lg border border-border bg-card px-2.5 py-1 font-mono text-caption text-content-secondary"
        >
          {t('手机将连接到 {origin}', { origin: displayTarget })}
        </p>
      </div>
    </DialogShell>
  );
}

function SignInPasswordDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const { setSignInPassword } = useRemoteMutations();
  const [password, setPassword] = useState('');
  const tooShort = password.length < OWNER_PASSWORD_MIN_CHARS;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (tooShort || setSignInPassword.isPending) return;
    setSignInPassword.mutate(password, {
      onSuccess: () => {
        toastSuccess(t('登录密码已保存'));
        onClose();
      },
      onError: (error) => toastError(t('保存登录密码失败，请重试。'), error),
    });
  };
  return (
    <DialogShell
      title={t('设置登录密码')}
      busy={setSignInPassword.isPending}
      onClose={onClose}
      footer={
        <Button
          type="submit"
          form="sign-in-password-form"
          className={DIALOG_PRIMARY_BUTTON}
          disabled={tooShort || setSignInPassword.isPending}
          data-testid="sign-in-password-save"
        >
          {setSignInPassword.isPending ? t('正在保存…') : t('保存')}
        </Button>
      }
    >
      <form id="sign-in-password-form" onSubmit={submit} className="flex flex-col gap-2">
        <Input
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          autoFocus
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder={t('至少 {count} 个字符', { count: OWNER_PASSWORD_MIN_CHARS })}
          aria-label={t('登录密码')}
          data-testid="sign-in-password-input"
        />
      </form>
    </DialogShell>
  );
}

export function resolveRemoteAccessState(input: {
  live: boolean;
  routesData: { routes: RemoteRoute[]; environmentId: string } | undefined;
  origin: string;
}) {
  const routes = input.routesData?.routes ?? [];
  const candidates = input.routesData === undefined ? [] : pairingCandidates(routes, input.origin);
  const pairingBlocked = input.live && input.routesData !== undefined && candidates.length === 0;
  return {
    routes,
    candidates,
    pairingBlocked,
  };
}

export function RemoteAccessPage() {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const { live } = useLiveData();
  const routesQ = useRemoteRoutes(live);
  const clerkConfigQ = useClerkAuthConfig(live);
  const devicesQ = useRemoteDevices(live);
  const grantsQ = usePairingGrants(live);
  const passwordQ = useOwnerPasswordState(live);
  const [settingPassword, setSettingPassword] = useState(false);
  const mutations = useRemoteMutations();
  const [pairing, setPairing] = useState<PairingCodeResponse | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const routesSnapshotRef = useRef(routesQ.data?.routes ?? []);
  routesSnapshotRef.current = routesQ.data?.routes ?? [];
  const routesFailed = live && routesQ.isError && routesQ.data === undefined;
  const { routes, candidates, pairingBlocked } = resolveRemoteAccessState({
    live,
    routesData: routesQ.data,
    origin: window.location.origin,
  });
  const devices = devicesQ.data ?? [];
  const grants = grantsQ.data ?? [];
  const [revokingDevice, setRevokingDevice] = useState<{ id: string; name: string } | null>(null);
  const startPairing = () =>
    mutations.createPairingCode.mutate(undefined, {
      onSuccess: setPairing,
      onError: (error) => toastError(t('生成配对码失败，请重试。'), error),
    });
  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    const clerkConfig = clerkConfigQ.data;
    if (
      clerkConfig?.enabled === true &&
      clerkConfig.issuer !== null &&
      clerkConfig.publishableKey !== null
    ) {
      try {
        const clerk =
          window.Clerk ?? (await loadClerkScript(clerkConfig.issuer, clerkConfig.publishableKey));
        await clerk.load();
        await clerk.signOut();
      } catch (error) {
        setSigningOut(false);
        toastError(t('退出登录失败，请重试。'), error);
        return;
      }
    }
    try {
      await signOutSession();
      window.location.reload();
    } catch (error) {
      setSigningOut(false);
      toastError(t('退出登录失败，请重试。'), error);
    }
  };

  const pairButton = live ? (
    <Button
      className={DIALOG_PRIMARY_BUTTON}
      disabled={mutations.createPairingCode.isPending || candidates.length === 0}
      onClick={startPairing}
      data-testid="pair-new-device"
    >
      {t('配对新设备')}
    </Button>
  ) : null;
  const routesLoaded = !live || routesQ.data !== undefined;
  const pairInRoutes = routesLoaded && !pairingBlocked && routes.length > 0;

  return (
    <PageShell route={REMOTE_ACCESS_ROUTE} fixture={fixture} selected="none" title={t('远程访问')}>
      {pairButton !== null && routesLoaded && !pairInRoutes && candidates.length > 0 && (
        <div className="mt-2 flex justify-end">{pairButton}</div>
      )}
      {passwordQ.data?.available === true && (
        <SettingsCard className="mt-3">
          <SettingsRow label={t('登录密码')} testId="sign-in-password-row">
            <Button
              size="sm"
              variant="outline"
              className="pointer-coarse:h-11"
              data-testid="sign-in-password-open"
              onClick={() => setSettingPassword(true)}
            >
              {passwordQ.data.set ? t('更改密码') : t('设置密码')}
            </Button>
          </SettingsRow>
        </SettingsCard>
      )}
      {live && clerkConfigQ.data?.enabled === true && (
        <SettingsCard className="mt-3" data-testid="clerk-account-card">
          <SettingsRow label={t('账号登录')}>
            <Button
              size="sm"
              variant="ghost"
              className="pointer-coarse:h-11"
              disabled={signingOut}
              data-testid="clerk-signout-btn"
              onClick={() => void handleSignOut()}
            >
              {signingOut ? t('正在退出…') : t('退出登录')}
            </Button>
          </SettingsRow>
        </SettingsCard>
      )}
      {routesFailed && (
        <SettingsCard className="mt-3">
          <div className="flex items-center justify-between gap-3 px-4 py-3 text-meta text-destructive">
            <span data-testid="remote-routes-error">{t('远程访问状态加载失败，请重试')}</span>
            <Button
              size="sm"
              variant="outline"
              className={DIALOG_PRIMARY_BUTTON}
              data-testid="remote-routes-retry"
              disabled={routesQ.isFetching}
              onClick={() => void routesQ.refetch()}
            >
              {t('重试')}
            </Button>
          </div>
        </SettingsCard>
      )}
      {pairingBlocked && (
        <p
          className="m-0 mt-3 min-h-16 sm:min-h-10 text-meta text-content-secondary"
          data-testid="pairing-blocked"
        >
          {t(
            '配对已关闭：当前页面的地址只在这台电脑上有效，手机扫码后会连到它自己。请用局域网或 Tailscale 地址打开本页。',
          )}
        </p>
      )}
      {live && routesQ.data === undefined ? null : pairingBlocked ? (
        (!live || devicesQ.data !== undefined) &&
        devices.length === 0 && (
          <Empty
            data-testid="remote-routes-empty"
            className="mt-3 flex-none items-start justify-start p-0 text-left text-meta text-content-tertiary"
          >
            {t('暂无已配对的设备')}
          </Empty>
        )
      ) : routes.length === 0 ? (
        <EmptyState
          testId="remote-routes-empty"
          className="mt-6"
          icon={Smartphone}
          title={t('手机尚无法连接这台电脑')}
        />
      ) : (
        <RemoteRoutesSection routes={routes} action={pairInRoutes ? pairButton : undefined} />
      )}
      {grants.length > 0 && (
        <ResourceList>
          {grants.map((grant) => (
            <ResourceRow key={grant.id}>
              <RowText>
                <RowTitle>{t('未使用的配对码')}</RowTitle>
                <RowDesc>
                  {t('有效期至 {time}', {
                    time: new Date(grant.expiresAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    }),
                  })}
                </RowDesc>
              </RowText>
              <Button
                variant="ghost"
                className={DIALOG_PRIMARY_BUTTON}
                disabled={mutations.revokePairingCode.isPending}
                onClick={() =>
                  mutations.revokePairingCode.mutate(grant.id, {
                    onError: (error) => toastError(t('作废配对码失败，请重试。'), error),
                  })
                }
              >
                {t('作废配对码')}
              </Button>
            </ResourceRow>
          ))}
        </ResourceList>
      )}
      {devices.length > 0 && (
        <PairedDevicesSection
          devices={devices}
          revokingPending={mutations.revokeDevice.isPending}
          onRevoke={setRevokingDevice}
        />
      )}
      {pairing !== null && routesQ.data !== undefined && candidates.length > 0 && (
        <PairingDialog
          pairing={pairing}
          candidates={candidates}
          environmentId={routesQ.data.environmentId}
          onClose={() => setPairing(null)}
        />
      )}
      {settingPassword && <SignInPasswordDialog onClose={() => setSettingPassword(false)} />}
      <DeleteConfirm
        open={revokingDevice !== null}
        busy={mutations.revokeDevice.isPending}
        title={t('撤销后，这台已配对设备需要重新扫码配对才能访问')}
        summary={revokingDevice?.name ?? ''}
        ariaLabel={t('撤销设备')}
        onClose={() => {
          if (!mutations.revokeDevice.isPending) setRevokingDevice(null);
        }}
        onConfirm={() => {
          if (revokingDevice === null || mutations.revokeDevice.isPending) return;
          mutations.revokeDevice.mutate(revokingDevice.id, {
            onSuccess: () => setRevokingDevice(null),
            onError: (error) => toastError(t('撤销设备失败，请重试。'), error),
          });
        }}
      />
    </PageShell>
  );
}
