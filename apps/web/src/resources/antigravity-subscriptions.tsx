import {
  type AntigravityLocalStatus,
  type AntigravityLoginOutcome,
  type AntigravityRunnerLogin,
  type AntigravitySignInOutcome,
  type AntigravitySubscriptionListEntry,
  type DesktopSubscriptionMetadata,
  extractAntigravityAuthCode,
  validateAntigravityAuthUrl,
} from '@cairn/shared';
import { cn } from 'cn';
import { useEffect, useRef, useState } from 'react';
import type { CreateAntigravitySubscription } from '../api/antigravity-subscriptions.js';
import {
  cancelRemoteAntigravityLogin,
  defaultRunnerTarget,
  extractAntigravityToken,
  saveAntigravitySignIn,
  startRemoteAntigravityLogin,
  submitRemoteAntigravityLogin,
} from '../api/antigravity-subscriptions.js';
import { ApiError } from '../api/client.js';
import { useMachines, useTeams } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { UpdateCairnNotice } from '../board/desktop-update.js';
import { FORM_CONTROL_CLS, FormActions, FormField, FormStack } from '../components/form-layout.js';
import { InfoTip } from '../components/info-tip.js';
import { withCodeSpans } from '../components/notice-banner.js';
import { SignInView } from '../components/sign-in-view.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { Skeleton } from '../components/ui/skeleton.js';
import {
  type AntigravityBridge,
  antigravityBridge,
  antigravityCapabilityState,
} from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { CliSubscriptionDialog } from './cli-subscription-dialog.js';

export { antigravityBridge };

type LoginPhase = 'idle' | 'installing' | 'waiting' | 'failed';

function useAntigravityLogin(bridge: AntigravityBridge | null) {
  const [phase, setPhase] = useState<LoginPhase>('idle');
  const [failReason, setFailReason] = useState('');
  const activeRef = useRef(false);

  useEffect(() => {
    if (bridge?.onLoginProgress === undefined) return;
    return bridge.onLoginProgress((progress) => {
      if (!activeRef.current) return;
      setPhase(progress === 'installing' ? 'installing' : 'waiting');
    });
  }, [bridge]);

  useEffect(
    () => () => {
      if (activeRef.current) void bridge?.cancelLogin();
    },
    [bridge],
  );

  const start = async (
    save: (runnerId: string | undefined) => Promise<DesktopSubscriptionMetadata>,
  ): Promise<AntigravityLoginOutcome> => {
    if (bridge === null || activeRef.current) return { ok: false, reason: 'busy' };
    activeRef.current = true;
    setPhase('waiting');
    const signedIn = await bridge
      .signIn()
      .catch((): AntigravitySignInOutcome => ({ ok: false, reason: 'failed' }));
    let saveFailure = 'save';
    const outcome: AntigravityLoginOutcome = signedIn.ok
      ? await save(signedIn.runnerId).then(
          (subscription): AntigravityLoginOutcome => ({ ok: true, subscription }),
          (error: unknown): AntigravityLoginOutcome => {
            saveFailure = saveFailureReason(error);
            return { ok: false, reason: 'save' };
          },
        )
      : signedIn;
    activeRef.current = false;
    if (outcome.ok) {
      setPhase('idle');
      return outcome;
    }
    if (outcome.reason === 'cancelled') {
      setPhase('idle');
      return outcome;
    }
    setFailReason(outcome.reason === 'save' ? saveFailure : outcome.reason);
    setPhase('failed');
    return outcome;
  };

  return { phase, failReason, start, cancel: () => void bridge?.cancelLogin() };
}

function saveFailureReason(error: unknown): string {
  if (!(error instanceof ApiError)) return 'save';
  if ((error.data as { code?: unknown } | undefined)?.code === 'running-tasks')
    return 'save-running';
  return error.message.startsWith('Sign in with the Google account originally used')
    ? 'save-account'
    : 'save';
}

function loginFailCopy(reason: string, t: TFunc, offerPaste: boolean): string {
  switch (reason) {
    case 'save-account':
      return t('登录的 Google 账号和这个订阅原来的账号不同。请用原来的账号重试。');
    case 'save-running':
      return t('这个订阅上还有任务在运行。等任务结束或停止后再重试。');
    case 'no-binary':
      return offerPaste
        ? t('Antigravity 未能安装。请重试，或改用下方粘贴。')
        : t('Antigravity 未能安装。请检查网络后重试。');
    case 'busy':
      return t('另一个 Antigravity 登录正在进行，结束后请重试。');
    case 'timeout':
      return offerPaste
        ? t('等待 Antigravity 登录超时。请重试，或改用下方粘贴。')
        : t('等待 Antigravity 登录超时。请重试。');
    case 'save':
      return t('已完成 Google 登录，但未能保存到服务器。请重试。');
    default:
      return offerPaste
        ? t('Antigravity 登录未完成。请重试，或改用下方粘贴。')
        : t('Antigravity 登录未完成。请重试。');
  }
}

function useAntigravityLocalStatus(bridge: AntigravityBridge | null) {
  const [local, setLocal] = useState<AntigravityLocalStatus | null>(null);
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const refresh = () => {
    if (bridge === null) return;
    const seq = ++seqRef.current;
    void bridge.status().then(
      (status) => {
        if (mountedRef.current && seqRef.current === seq) setLocal(status);
      },
      () => {
        if (mountedRef.current && seqRef.current === seq) {
          setLocal({ installed: false, loggedIn: false, canLogin: false });
        }
      },
    );
  };
  useEffect(() => {
    mountedRef.current = true;
    refresh();
    if (bridge === null) {
      return () => {
        mountedRef.current = false;
      };
    }
    const onFocus = () => refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [bridge]);
  return { local, refresh };
}

export interface AntigravityReloginTarget {
  id: string;
  label: string;
  attachInPlace: boolean;
}

export function AntigravityReloginDialog({
  teamId,
  target,
  onClose,
  onSignedIn,
}: {
  teamId: string | undefined;
  target: AntigravityReloginTarget;
  onClose: () => void;
  onSignedIn: (subscription: DesktopSubscriptionMetadata) => void;
}) {
  const { t } = useI18n();
  const [capability] = useState(antigravityCapabilityState);
  const [bridge] = useState(antigravityBridge);
  const { local } = useAntigravityLocalStatus(bridge);
  const login = useAntigravityLogin(bridge);
  const autoStartedRef = useRef(false);
  const canSignIn =
    capability === 'allowed' &&
    bridge !== null &&
    teamId !== undefined &&
    local !== null &&
    (local.installed || local.canLogin);
  const loginActive = login.phase === 'waiting' || login.phase === 'installing';

  const startSignIn = async () => {
    if (!canSignIn || loginActive) return;
    const outcome = await login.start((runnerId) =>
      saveAntigravitySignIn(
        teamId,
        runnerId,
        target.attachInPlace ? { attachTo: target.id } : { label: target.label },
      ),
    );
    if (outcome.ok) onSignedIn(outcome.subscription);
  };
  const startSignInRef = useRef(startSignIn);
  startSignInRef.current = startSignIn;

  useEffect(() => {
    if (!canSignIn || autoStartedRef.current) return;
    autoStartedRef.current = true;
    void startSignInRef.current();
  }, [canSignIn]);

  if (capability === 'hidden') return null;

  const checking = capability === 'allowed' && bridge !== null && local === null;

  return (
    <CliSubscriptionDialog
      title={t('重新登录 Antigravity')}
      onClose={onClose}
      {...(canSignIn && !loginActive
        ? {
            primary: {
              label: login.phase === 'failed' ? t('重试') : t('重新登录'),
              testId: 'antigravity-relogin-start',
              onClick: () => void startSignIn(),
            },
          }
        : {})}
      topContent={
        <div data-testid="antigravity-relogin-state" className="flex min-w-0 flex-col gap-2">
          {capability === 'needs-update' ? (
            <UpdateCairnNotice message={t('更新 Cairn 后即可重新登录 Antigravity。')} />
          ) : checking ? (
            <div aria-busy="true" className="flex min-h-8 items-center gap-2">
              <RingSpinner className="size-4 flex-none" />
              <span role="status" className="text-meta text-content-secondary">
                {t('正在检查 Antigravity 登录状态')}
              </span>
            </div>
          ) : !canSignIn ? (
            <p className="m-0 text-meta text-content-secondary">
              {t('这台电脑无法安装 Antigravity。')}
            </p>
          ) : loginActive ? (
            <SignInView
              waiting={
                login.phase === 'installing'
                  ? t('正在下载安装 Antigravity，完成后会打开浏览器登录。')
                  : t('已在浏览器中打开 Antigravity 登录页，完成后会自动继续。')
              }
            />
          ) : login.phase === 'failed' ? (
            <p role="alert" className="m-0 text-meta text-content-secondary">
              {loginFailCopy(login.failReason, t, false)}
            </p>
          ) : (
            <p className="m-0 text-meta text-content-secondary">
              {t('会在浏览器中打开 Google 登录，完成后自动更新「{label}」。', {
                label: target.label,
              })}
            </p>
          )}
        </div>
      }
    />
  );
}

export function AddAntigravitySubscriptionDialog({
  teamId,
  onClose,
  onCreate,
  onLocalCreated,
  pending,
  error,
}: {
  teamId: string | undefined;
  onClose: () => void;
  onCreate: (body: CreateAntigravitySubscription) => void;
  onLocalCreated: (subscription: DesktopSubscriptionMetadata) => void;
  pending: boolean;
  error: boolean;
}) {
  const { t } = useI18n();
  const { live, teamId: liveTeamId } = useLiveData();
  const resolvedTeamId = teamId ?? liveTeamId;
  const teamsQ = useTeams(live);
  const machinesQ = useMachines(resolvedTeamId, live);
  const [label, setLabel] = useState(t('Antigravity 订阅'));
  const [token, setToken] = useState('');
  const [capability] = useState(antigravityCapabilityState);
  const [bridge] = useState(antigravityBridge);
  const { local } = useAntigravityLocalStatus(bridge);
  const login = useAntigravityLogin(bridge);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [importFailed, setImportFailed] = useState(false);
  const [importing, setImporting] = useState(false);
  const localActionRef = useRef(false);
  const submittedRef = useRef(false);
  const busy = pending || importing || login.phase === 'waiting' || login.phase === 'installing';

  useEffect(() => {
    if (!pending) submittedRef.current = false;
  }, [pending]);

  const submit = (body: CreateAntigravitySubscription) => {
    if (busy || localActionRef.current || submittedRef.current) return;
    submittedRef.current = true;
    onCreate(body);
  };

  const importLocal = async () => {
    if (bridge === null || teamId === undefined || !label.trim() || busy || localActionRef.current)
      return;
    localActionRef.current = true;
    setImporting(true);
    try {
      const outcome = await bridge.import({ teamId, label: label.trim() });
      setImportFailed(!outcome.ok);
      if (outcome.ok) onLocalCreated(outcome.subscription);
    } catch {
      setImportFailed(true);
    } finally {
      localActionRef.current = false;
      setImporting(false);
    }
  };

  const startLogin = async () => {
    if (bridge === null || teamId === undefined || !label.trim() || busy || localActionRef.current)
      return;
    localActionRef.current = true;
    setImportFailed(false);
    const name = label.trim();
    try {
      const outcome = await login.start((runnerId) =>
        saveAntigravitySignIn(teamId, runnerId, { label: name }),
      );
      if (outcome.ok) onLocalCreated(outcome.subscription);
    } finally {
      localActionRef.current = false;
    }
  };

  const defaultMachineId =
    (teamsQ.data?.find((team) => team.id === resolvedTeamId) ?? teamsQ.data?.[0])
      ?.defaultMachineId ?? null;
  const target = defaultRunnerTarget(machinesQ.data, defaultMachineId, local?.runnerId);

  const loginActive = login.phase === 'waiting' || login.phase === 'installing';
  const showLocalRow =
    capability === 'needs-update' ||
    (capability === 'allowed' && (local === null || local.loggedIn || local.canLogin));
  const loginLabel = target.isThisComputer
    ? t('在这台 Mac 上登录 Antigravity')
    : t('在 {machine} 上登录 Antigravity', { machine: target.label ?? '' });
  const installLoginLabel = target.isThisComputer
    ? t('安装并登录 Antigravity')
    : t('在 {machine} 上安装并登录 Antigravity', { machine: target.label ?? '' });
  const loggedInNote = target.isThisComputer
    ? t('这台 Mac 已登录 Antigravity。')
    : t('{machine} 已登录 Antigravity。', { machine: target.label ?? '' });

  const localAction = showLocalRow ? (
    <div data-testid="antigravity-local-row" className="flex min-w-0 flex-col">
      {capability === 'needs-update' ? (
        <UpdateCairnNotice message={t('更新 Cairn 后即可在这里直接登录。')} />
      ) : local === null ? (
        <div
          data-testid="antigravity-local-skeleton"
          aria-busy="true"
          className="flex min-w-0 flex-col"
        >
          <span role="status" className="sr-only">
            {t('正在检查 Antigravity 登录状态')}
          </span>
          <Skeleton
            aria-hidden="true"
            className="h-8 w-full animate-none rounded-md bg-border pointer-coarse:h-11"
          />
        </div>
      ) : loginActive ? (
        <SignInView
          waiting={
            login.phase === 'installing'
              ? t('正在下载安装 Antigravity，完成后会打开浏览器登录。')
              : t('已在浏览器中打开 Antigravity 登录页，完成后会自动继续。')
          }
          onCancel={login.cancel}
          cancelTestId="antigravity-local-login-cancel"
        />
      ) : local.loggedIn && !importFailed ? (
        <div className="flex h-8 min-w-0 items-center justify-between gap-2 pointer-coarse:h-11">
          <span className="min-w-0 truncate text-meta text-content-secondary" title={loggedInNote}>
            {loggedInNote}
          </span>
          <Button
            variant="outline"
            className="flex-none rounded-md text-ui pointer-coarse:h-11"
            data-testid="antigravity-local-import"
            disabled={busy || !label.trim()}
            onClick={() => void importLocal()}
          >
            {t('接入')}
          </Button>
        </div>
      ) : local.installed ? (
        <Button
          variant="outline"
          className="w-full min-w-0 justify-center rounded-md text-ui pointer-coarse:h-11"
          data-testid="antigravity-local-login"
          disabled={busy || !label.trim()}
          title={loginLabel}
          onClick={() => void startLogin()}
        >
          <span className="truncate">{loginLabel}</span>
        </Button>
      ) : (
        <Button
          variant="outline"
          className="w-full min-w-0 justify-center rounded-md text-ui pointer-coarse:h-11"
          data-testid="antigravity-local-login"
          disabled={busy || !label.trim()}
          title={installLoginLabel}
          onClick={() => void startLogin()}
        >
          <span className="truncate">{installLoginLabel}</span>
        </Button>
      )}
    </div>
  ) : null;

  const alertMessage =
    login.phase === 'failed'
      ? loginFailCopy(login.failReason, t, true)
      : importFailed
        ? t('未能导入登录凭据，请在这台 Mac 上重新登录 Antigravity。')
        : null;

  return (
    <CliSubscriptionDialog
      title={t('添加 Antigravity 订阅')}
      onClose={onClose}
      primary={{
        label: t('保存'),
        disabled: busy || !label.trim() || (pasteOpen && !token.trim()),
        onClick: () => {
          if (!pasteOpen && local?.loggedIn === true && !importFailed) {
            void importLocal();
            return;
          }
          submit({
            label: label.trim(),
            token: pasteOpen ? extractAntigravityToken(token) : null,
          });
        },
      }}
      topContent={localAction}
      alertMessage={alertMessage}
      introContent={
        !pasteOpen ? (
          <p data-testid="antigravity-local-hint" className="m-0 text-meta text-content-tertiary">
            {t('默认使用执行机上已登录的 Antigravity。')}{' '}
            <InfoTip
              info={t(
                '账号访问令牌加密保存，到期后需重新接入。个人 Google 账号仅供单人使用；多人协作或高频后台编排建议改用 API key 或其他服务商。',
              )}
            />
          </p>
        ) : undefined
      }
      labelField={{
        id: 'antigravity-subscription-label',
        testId: 'antigravity-subscription-label',
        label: t('名称'),
        value: label,
        onChange: setLabel,
      }}
      tokenField={{
        id: 'antigravity-subscription-token',
        testId: 'antigravity-subscription-token',
        fieldLabel: 'GEMINI_API_KEY',
        value: token,
        onChange: setToken,
        intro: (
          <p className="m-0 text-meta text-content-tertiary">
            {withCodeSpans(t('粘贴 `GEMINI_API_KEY` 或 `.env` 片段。保存后无法再查看。'))}{' '}
            <InfoTip info={t('Token 加密保存')} />
          </p>
        ),
        ...(!pasteOpen
          ? {
              collapsedToggle: {
                testId: 'antigravity-paste-toggle',
                label: t('改用 API key'),
                onOpen: () => setPasteOpen(true),
              },
            }
          : {}),
      }}
      error={error}
    />
  );
}

export function AntigravityRelogin({
  teamId,
  subscription,
  renewOAuth,
  runnerId,
  runnerLogin,
  runnerLogins,
  onLoggedIn,
}: {
  teamId: string;
  subscription: DesktopSubscriptionMetadata;
  renewOAuth: boolean;
  runnerId?: string | null | undefined;
  runnerLogin?: AntigravitySubscriptionListEntry['runnerLogin'];
  runnerLogins?: readonly AntigravityRunnerLogin[] | undefined;
  onLoggedIn: (bindRunnerId?: string) => void;
}) {
  const { t } = useI18n();
  const [bridge] = useState(antigravityBridge);
  const { local, refresh } = useAntigravityLocalStatus(bridge);
  const login = useAntigravityLogin(bridge);

  if (
    bridge === null ||
    local === null ||
    (!renewOAuth &&
      (runnerLogin === 'ok' ||
        (runnerId != null && local.runnerId !== runnerId) ||
        (runnerId == null &&
          runnerLogins !== undefined &&
          runnerLogins.length > 0 &&
          local.runnerId === undefined) ||
        (local.loggedIn && (runnerId != null || local.runnerId === undefined)))) ||
    (!local.loggedIn && !local.installed && !local.canLogin) ||
    (renewOAuth && !local.installed && !local.canLogin)
  ) {
    return null;
  }
  const canUseExistingLocal =
    !renewOAuth && local.loggedIn && runnerId == null && local.runnerId !== undefined;
  const loginActive = login.phase === 'waiting' || login.phase === 'installing';
  const helperCopy = renewOAuth
    ? t('会打开浏览器完成 Google 账号登录。')
    : canUseExistingLocal
      ? t('绑定这台 Mac 并立即验证。')
      : t('登录完成后会重新验证。');
  return (
    <div data-testid="antigravity-relogin" className="-mt-3 flex flex-col gap-1">
      {loginActive ? (
        <SignInView
          waiting={
            login.phase === 'installing'
              ? t('正在下载安装 Antigravity，完成后会打开浏览器登录。')
              : t('已在浏览器中打开 Antigravity 登录页，完成后会自动继续。')
          }
          onCancel={login.cancel}
          cancelTestId="antigravity-relogin-cancel"
        />
      ) : (
        <p className="m-0 flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            data-testid="antigravity-detail-login"
            onClick={() => {
              if (canUseExistingLocal) {
                onLoggedIn(local.runnerId);
                return;
              }
              void login
                .start((signedRunnerId) =>
                  saveAntigravitySignIn(teamId, signedRunnerId, { attachTo: subscription.id }),
                )
                .then((outcome) => {
                  if (!outcome.ok) return;
                  refresh();
                  onLoggedIn();
                });
            }}
          >
            {canUseExistingLocal
              ? t('使用这台 Mac 的登录')
              : local.installed
                ? t('在这台 Mac 上登录 Antigravity')
                : t('安装并登录 Antigravity')}
          </Button>
          <span className="min-w-0 flex-1 text-meta text-content-tertiary">{helperCopy}</span>
        </p>
      )}
      {login.phase === 'failed' && (
        <p role="alert" className="m-0 text-meta text-content-tertiary">
          {loginFailCopy(login.failReason, t, false)}
        </p>
      )}
    </div>
  );
}

function cancelPendingRemoteLogin(teamId: string, machineId: string, loginId: string): void {
  void cancelRemoteAntigravityLogin(teamId, machineId, loginId).catch((error: unknown) => {
    console.warn('antigravity remote login cancel failed', error);
  });
}

function remoteLoginFailureCopy(reason: string, t: TFunc): string {
  switch (reason) {
    case 'not_installed':
      return t('这台执行机尚未安装 Antigravity，请确认执行机在线后再试。');
    case 'busy':
      return t('这台执行机正在进行另一项 Antigravity 登录，请稍后重试。');
    case 'rate_limited':
      return t('请求过于频繁，请一分钟后重试。');
    case 'invalid_url':
      return t('返回了不受信任的登录链接，已安全中止。');
    case 'timeout':
      return t('执行机登录超时，请重试。');
    case 'offline':
      return t('执行机已离线或连接断开，请重试。');
    default:
      return t('授权验证未通过，请确认使用最新的授权码后重试。');
  }
}

export function AntigravityRemoteLoginBody({
  runnerName,
  phase,
  authUrl,
  codeInput,
  submitError,
  failReason,
  onCodeChange,
}: {
  runnerName: string;
  phase: 'starting' | 'awaiting_code' | 'submitting' | 'failed';
  authUrl: string | null;
  codeInput: string;
  submitError: string | null;
  failReason: string;
  onCodeChange: (value: string) => void;
}) {
  const { t } = useI18n();
  return (
    <FormStack className="max-w-none">
      {phase === 'starting' && (
        <div aria-busy="true" className="flex min-h-8 items-center gap-2">
          <RingSpinner className="size-4 flex-none" />
          <span role="status" className="text-meta text-content-secondary">
            {t('正在向 {machine} 请求 Google 登录链接…', { machine: runnerName })}
          </span>
        </div>
      )}
      {(phase === 'awaiting_code' || phase === 'submitting') && authUrl !== null && (
        <>
          <p className="m-0 text-meta leading-relaxed text-content-secondary">
            {t('在浏览器中打开 Google 授权，完成登录后将回调页面链接或授权码粘贴到下方：')}
          </p>
          <a
            href={authUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-meta font-medium text-primary underline underline-offset-4 break-all"
          >
            {t('打开 Google 登录页面')}
          </a>
          <FormField label={t('授权码或回调链接')} htmlFor="antigravity-remote-code-input">
            <Input
              id="antigravity-remote-code-input"
              data-testid="antigravity-remote-code-input"
              className={FORM_CONTROL_CLS}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={t('粘贴 Google 回调页面链接或授权码')}
              value={codeInput}
              onChange={(event) => onCodeChange(event.target.value)}
            />
          </FormField>
          {submitError !== null && (
            <p role="alert" className="m-0 text-meta text-destructive">
              {submitError}
            </p>
          )}
        </>
      )}
      {phase === 'failed' && (
        <p role="alert" className="m-0 text-meta text-content-secondary">
          {remoteLoginFailureCopy(failReason, t)}
        </p>
      )}
    </FormStack>
  );
}

export function AntigravityRemoteLoginDialog({
  teamId,
  runner,
  initialSession,
  onClose,
  onSignedIn,
}: {
  teamId: string;
  runner: { runnerId: string; name: string };
  initialSession?: { loginId: string; authUrl: string };
  onClose: () => void;
  onSignedIn: () => void;
}) {
  const { t } = useI18n();
  const validatedInitialUrl =
    initialSession !== undefined ? validateAntigravityAuthUrl(initialSession.authUrl) : null;
  const [phase, setPhase] = useState<'starting' | 'awaiting_code' | 'submitting' | 'failed'>(
    validatedInitialUrl !== null ? 'awaiting_code' : 'starting',
  );
  const [loginId, setLoginId] = useState<string | null>(
    validatedInitialUrl !== null && initialSession !== undefined ? initialSession.loginId : null,
  );
  const [authUrl, setAuthUrl] = useState<string | null>(validatedInitialUrl);
  const [codeInput, setCodeInput] = useState('');
  const [failReason, setFailReason] = useState<string>('auth_failed');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const activeLoginRef = useRef<{ loginId: string; completed: boolean } | null>(
    validatedInitialUrl !== null && initialSession !== undefined
      ? { loginId: initialSession.loginId, completed: false }
      : null,
  );
  const inflightAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const abortAndCancelPending = () => {
    inflightAbortRef.current?.abort();
    inflightAbortRef.current = null;
    const pending = activeLoginRef.current;
    if (pending !== null && !pending.completed) {
      activeLoginRef.current = null;
      cancelPendingRemoteLogin(teamId, runner.runnerId, pending.loginId);
    }
  };

  const beginStart = async () => {
    inflightAbortRef.current?.abort();
    const ctrl = new AbortController();
    inflightAbortRef.current = ctrl;
    setPhase('starting');
    setSubmitError(null);
    try {
      const res = await startRemoteAntigravityLogin(teamId, runner.runnerId, ctrl.signal);
      if (inflightAbortRef.current === ctrl) inflightAbortRef.current = null;
      if (!mountedRef.current || ctrl.signal.aborted) {
        if (res.status === 'awaiting_code') {
          cancelPendingRemoteLogin(teamId, runner.runnerId, res.loginId);
        }
        return;
      }
      if (res.status === 'awaiting_code') {
        const safeUrl = validateAntigravityAuthUrl(res.authUrl);
        if (safeUrl === null) {
          cancelPendingRemoteLogin(teamId, runner.runnerId, res.loginId);
          setFailReason('invalid_url');
          setPhase('failed');
          return;
        }
        activeLoginRef.current = { loginId: res.loginId, completed: false };
        setLoginId(res.loginId);
        setAuthUrl(safeUrl);
        setPhase('awaiting_code');
        return;
      }
      setFailReason(res.reason);
      setPhase('failed');
    } catch (error) {
      if (inflightAbortRef.current === ctrl) inflightAbortRef.current = null;
      if (!mountedRef.current || ctrl.signal.aborted) return;
      if (error instanceof ApiError && error.status === 429) {
        setFailReason('rate_limited');
      } else if (error instanceof ApiError && error.status === 409) {
        setFailReason('busy');
      } else {
        setFailReason('offline');
      }
      setPhase('failed');
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    if (initialSession === undefined) {
      void beginStart();
    }
    return () => {
      mountedRef.current = false;
      abortAndCancelPending();
    };
  }, [teamId, runner.runnerId]);

  const handleClose = () => {
    abortAndCancelPending();
    onClose();
  };

  const handleSubmit = async () => {
    if (loginId === null || phase === 'submitting') return;
    const cleanedCode = extractAntigravityAuthCode(codeInput);
    if (cleanedCode === null) {
      setSubmitError(
        t('请粘贴完整的回调页面链接（https://antigravity.google/oauth-callback?…）或有效授权码。'),
      );
      return;
    }
    inflightAbortRef.current?.abort();
    const ctrl = new AbortController();
    inflightAbortRef.current = ctrl;
    setSubmitError(null);
    setPhase('submitting');
    try {
      const outcome = await submitRemoteAntigravityLogin(
        teamId,
        runner.runnerId,
        loginId,
        codeInput,
        ctrl.signal,
      );
      if (inflightAbortRef.current === ctrl) inflightAbortRef.current = null;
      if (!mountedRef.current || ctrl.signal.aborted) return;
      if (outcome.ok) {
        if (activeLoginRef.current !== null) activeLoginRef.current.completed = true;
        onSignedIn();
        return;
      }
      setFailReason(outcome.reason);
      setPhase('failed');
    } catch (error) {
      if (inflightAbortRef.current === ctrl) inflightAbortRef.current = null;
      if (!mountedRef.current || ctrl.signal.aborted) return;
      if (error instanceof ApiError && error.status === 400) {
        setSubmitError(
          t(
            '请粘贴完整的回调页面链接（https://antigravity.google/oauth-callback?…）或有效授权码。',
          ),
        );
        setPhase('awaiting_code');
        return;
      }
      setFailReason(error instanceof ApiError && error.status === 409 ? 'offline' : 'auth_failed');
      setPhase('failed');
    }
  };

  const validCodeReady = extractAntigravityAuthCode(codeInput) !== null;
  const primaryAction =
    phase === 'awaiting_code' || phase === 'submitting'
      ? {
          label: phase === 'submitting' ? t('提交中…') : t('完成登录'),
          disabled: phase === 'submitting' || !validCodeReady,
          onClick: () => void handleSubmit(),
        }
      : phase === 'failed'
        ? {
            label: t('重试'),
            onClick: () => void beginStart(),
          }
        : undefined;

  return (
    <DialogShell
      title={t('在 {machine} 登录 Antigravity', { machine: runner.name })}
      open
      busy={phase === 'submitting'}
      onClose={handleClose}
      size="s"
      footer={
        <FormActions
          className="pt-0"
          {...(primaryAction !== undefined ? { primary: primaryAction } : {})}
          secondary={{ label: t('取消'), onClick: handleClose, disabled: phase === 'submitting' }}
        />
      }
    >
      <AntigravityRemoteLoginBody
        runnerName={runner.name}
        phase={phase}
        authUrl={authUrl}
        codeInput={codeInput}
        submitError={submitError}
        failReason={failReason}
        onCodeChange={(value) => {
          setCodeInput(value);
          setSubmitError(null);
        }}
      />
    </DialogShell>
  );
}

export function remoteLoginPresentation(targetCount: number): 'inline' | 'popover' {
  return targetCount >= 3 ? 'popover' : 'inline';
}

export function AntigravityRemoteLogin({
  teamId,
  runnerLogins,
  boundRunnerId,
  onSignedIn,
}: {
  teamId: string;
  runnerLogins?: readonly AntigravityRunnerLogin[] | undefined;
  boundRunnerId?: string | null | undefined;
  onSignedIn: (runnerId: string, runnerName: string) => void;
}) {
  const { t } = useI18n();
  const [bridge] = useState(antigravityBridge);
  const { local } = useAntigravityLocalStatus(bridge);
  const [activeRunner, setActiveRunner] = useState<AntigravityRunnerLogin | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [query, setQuery] = useState('');

  if (bridge !== null && local === null) return null;

  const targets = (runnerLogins ?? []).filter(
    (entry) =>
      entry.online &&
      entry.status === 'missing_local_login' &&
      (boundRunnerId == null || entry.runnerId === boundRunnerId) &&
      (bridge === null || local?.runnerId === undefined || entry.runnerId !== local.runnerId),
  );

  if (targets.length === 0) return null;

  const trimmed = query.trim().toLowerCase();
  const filtered =
    trimmed === ''
      ? targets
      : targets.filter((runner) => runner.name.toLowerCase().includes(trimmed));

  return (
    <div data-testid="antigravity-remote-login" className="-mt-3 flex flex-wrap items-center gap-2">
      {remoteLoginPresentation(targets.length) === 'inline' ? (
        targets.map((runner) => (
          <Button
            key={runner.runnerId}
            variant="outline"
            size="sm"
            data-testid={`antigravity-remote-login-${runner.runnerId}`}
            onClick={() => setActiveRunner(runner)}
          >
            {t('在 {machine} 登录', { machine: runner.name })}
          </Button>
        ))
      ) : (
        <div className="flex w-full items-center justify-between gap-2 rounded-(--radius-card) border border-border bg-card px-3 py-2">
          <span className="text-meta text-content-secondary tabular-nums">
            {t('{n} 台执行机未登录', { n: targets.length })}
          </span>
          <Popover
            open={listOpen}
            onOpenChange={(open) => {
              setListOpen(open);
              if (!open) setQuery('');
            }}
          >
            <PopoverTrigger
              render={
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="antigravity-remote-login-list-trigger"
                />
              }
            >
              {t('查看并登录 ({n})', { n: targets.length })}
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80 gap-0 overflow-hidden p-0">
              <div className="border-b border-border p-2.5">
                <Input
                  aria-label={t('搜索执行机…')}
                  placeholder={t('搜索执行机…')}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  className={cn(FORM_CONTROL_CLS, 'w-full')}
                />
              </div>
              <div className="max-h-60 divide-y divide-border overflow-y-auto">
                {filtered.length === 0 ? (
                  <p className="m-0 px-3 py-4 text-center text-meta text-content-tertiary">
                    {t('没有匹配的执行机')}
                  </p>
                ) : (
                  filtered.map((runner) => (
                    <div
                      key={runner.runnerId}
                      className="flex items-center justify-between gap-2 px-3 py-2"
                    >
                      <span className="min-w-0 truncate font-mono text-meta text-foreground">
                        {runner.name}
                      </span>
                      <Button
                        variant="outline"
                        size="xs"
                        data-testid={`antigravity-remote-login-${runner.runnerId}`}
                        onClick={() => {
                          setListOpen(false);
                          setActiveRunner(runner);
                        }}
                      >
                        {t('登录')}
                      </Button>
                    </div>
                  ))
                )}
              </div>
            </PopoverContent>
          </Popover>
        </div>
      )}
      {activeRunner !== null && (
        <AntigravityRemoteLoginDialog
          teamId={teamId}
          runner={{ runnerId: activeRunner.runnerId, name: activeRunner.name }}
          onClose={() => setActiveRunner(null)}
          onSignedIn={() => {
            const done = activeRunner;
            setActiveRunner(null);
            onSignedIn(done.runnerId, done.name);
          }}
        />
      )}
    </div>
  );
}
