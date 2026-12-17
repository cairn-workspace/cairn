import {
  type ClerkAuthConfigResponse,
  PAIR_FRAGMENT_ENVIRONMENT_KEY,
  PAIR_FRAGMENT_KEY,
  parsePairFragment,
} from '@cairn/shared';
import { cn } from 'cn';
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  consumePairFragment,
  fetchClerkAuthConfig,
  redeemPairingCode,
  signInWithClerkToken,
  signInWithPassword,
  useAuth,
} from '../api/auth.js';
import { BrandGlyph } from '../components/brand-glyph.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { Separator } from '../components/ui/separator.js';
import { useSonnerTheme } from '../components/ui/toaster.js';
import { type DesktopHostStatus, desktopHost } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { type ClerkBrowserGlobal, loadClerkScript } from '../lib/clerk-loader.js';
import { HostChangeDialog } from '../resources/host-change-dialog.js';

const stayOpen = () => undefined;

function cssToken(name: string): string {
  return typeof document === 'undefined'
    ? ''
    : getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function clerkAppearance() {
  return {
    variables: {
      colorBackground: cssToken('--card'),
      colorText: cssToken('--foreground'),
      colorTextSecondary: cssToken('--text-secondary'),
      colorPrimary: cssToken('--primary'),
      colorPrimaryForeground: cssToken('--primary-foreground'),
      colorInputBackground: cssToken('--field-fill'),
      colorInputText: cssToken('--foreground'),
      colorNeutral: cssToken('--foreground'),
      colorDanger: cssToken('--destructive'),
      borderRadius: cssToken('--radius-control'),
    },
    elements: {
      rootBox: { width: '100%' },
      cardBox: { width: '100%', boxShadow: 'none' },
      card: {
        width: '100%',
        boxShadow: 'none',
        border: 'none',
        background: 'transparent',
        padding: '0',
      },
      headerTitle: { color: 'var(--foreground)' },
      headerSubtitle: { color: 'var(--text-secondary)' },
      formFieldLabel: { color: 'var(--foreground)' },
      formFieldInput: {
        backgroundColor: 'var(--field-fill)',
        color: 'var(--foreground)',
        borderColor: 'var(--border-strong)',
      },
      socialButtonsBlockButton: {
        backgroundColor: 'var(--secondary)',
        color: 'var(--foreground)',
        borderColor: 'var(--border)',
      },
      footerActionText: { color: 'var(--text-secondary)' },
      dividerText: { color: 'var(--text-secondary)' },
      dividerLine: { backgroundColor: 'var(--border)' },
    },
  };
}

type ClerkPhase = 'loading' | 'ready' | 'exchanging' | 'not-allowed' | 'invalid' | 'unavailable';

function ClerkSignInCard({
  config,
  onUsePassword,
  switchLocal,
}: {
  config: ClerkAuthConfigResponse;
  onUsePassword: (() => void) | null;
  switchLocal: ReactNode;
}) {
  const { t } = useI18n();
  const theme = useSonnerTheme();
  const mountRef = useRef<HTMLDivElement | null>(null);
  const exchangingRef = useRef(false);
  const [phase, setPhase] = useState<ClerkPhase>('loading');
  const [attempt, setAttempt] = useState(0);

  const exchangeSession = useCallback(async (clerk: ClerkBrowserGlobal) => {
    if (exchangingRef.current || clerk.session === null) return;
    exchangingRef.current = true;
    setPhase('exchanging');
    try {
      const token = await clerk.session.getToken();
      if (token === null || token === '') {
        setPhase('invalid');
        return;
      }
      const outcome = await signInWithClerkToken(token);
      if (outcome !== 'ok') setPhase(outcome);
    } catch {
      setPhase('unavailable');
    } finally {
      exchangingRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!config.enabled || config.issuer === null || config.publishableKey === null) return;
    let active = true;
    let unsubscribe: (() => void) | null = null;
    const node = mountRef.current;

    setPhase('loading');
    void (async () => {
      try {
        const clerk = await loadClerkScript(
          config.issuer as string,
          config.publishableKey as string,
        );
        await clerk.load();
        if (!active) return;
        if (clerk.user !== null && clerk.session !== null) {
          await exchangeSession(clerk);
          return;
        }
        setPhase('ready');
        if (node !== null) {
          clerk.mountSignIn(node, {
            appearance: clerkAppearance(),
          });
        }
        unsubscribe = clerk.addListener(() => {
          if (active && clerk.user !== null && clerk.session !== null) {
            void exchangeSession(clerk);
          }
        });
      } catch {
        if (active) setPhase('unavailable');
      }
    })();

    return () => {
      active = false;
      unsubscribe?.();
      if (node !== null && window.Clerk !== undefined) {
        try {
          window.Clerk.unmountSignIn(node);
        } catch (error) {
          console.debug('cairn: recoverable operation failed', error);
        }
      }
    };
  }, [config.enabled, config.issuer, config.publishableKey, attempt, exchangeSession, theme]);

  const switchAccount = async () => {
    try {
      await window.Clerk?.signOut();
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
    }
    setAttempt((n) => n + 1);
  };

  return (
    <div
      className="token-gate flex w-104 max-w-[calc(100vw-48px)] flex-col gap-3 rounded-(--radius-card) bg-card p-6 shadow-(--e1)"
      data-testid="clerk-sign-in-gate"
    >
      <div className="flex items-center gap-2">
        <BrandGlyph aria-hidden="true" className="size-6 flex-none text-foreground" />
        <h1 className="m-0 text-title font-semibold text-foreground">{t('登录 Cairn')}</h1>
      </div>
      <p className="m-0 text-ui leading-normal text-content-secondary">
        {t('使用已授权的账号登录，即可同步访问此实例。')}
      </p>

      {(phase === 'loading' || phase === 'exchanging') && (
        <p
          className="m-0 flex items-center justify-center gap-2 py-4 text-ui text-content-secondary"
          role="status"
          data-testid="clerk-auth-status"
        >
          <RingSpinner aria-hidden="true" className="size-4" />
          {phase === 'exchanging' ? t('正在验证登录状态…') : t('正在加载登录界面…')}
        </p>
      )}

      {phase === 'not-allowed' && (
        <div className="flex flex-col gap-2" role="alert" data-testid="clerk-auth-not-allowed">
          <p className="m-0 text-ui text-destructive">
            {t('这个账号没有权限访问此实例，请切换账号后重试。')}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="w-full pointer-coarse:h-11"
            onClick={() => void switchAccount()}
          >
            {t('切换账号')}
          </Button>
        </div>
      )}

      {(phase === 'unavailable' || phase === 'invalid') && (
        <div className="flex flex-col gap-2" role="alert" data-testid="clerk-auth-error">
          <p className="m-0 text-ui text-destructive">
            {phase === 'unavailable'
              ? t('身份认证服务暂时不可用，请稍后重试。')
              : t('登录状态已失效，请重新登录。')}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="w-full pointer-coarse:h-11"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t('重试')}
          </Button>
        </div>
      )}

      <div
        ref={mountRef}
        className={cn('flex min-h-0 justify-center overflow-x-auto', phase !== 'ready' && 'hidden')}
      />

      {onUsePassword !== null && <Separator />}
      {onUsePassword !== null && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="w-full text-ui font-normal text-content-secondary pointer-coarse:h-11"
          data-testid="clerk-password-toggle"
          onClick={onUsePassword}
        >
          {t('用密码登录')}
        </Button>
      )}
      <div className="flex flex-col items-center gap-1">
        <p className="m-0 text-center text-caption leading-normal text-content-secondary">
          {t('服务器地址 {host}', { host: window.location.host })}
        </p>
        {switchLocal}
      </div>
    </div>
  );
}

type PasswordError = 'wrong-password' | 'rate-limited' | 'unavailable';
type PairingError = 'invalid' | 'rejected';

export interface ParsedPairingInput {
  code: string;
  environmentId?: string;
}

export function parsePairingInput(raw: string): ParsedPairingInput | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;

  const extractFragment = (fragment: string): ParsedPairingInput | null => {
    const parsed = parsePairFragment(fragment);
    if (parsed !== null) {
      return { code: parsed.code, environmentId: parsed.environmentId };
    }
    const params = new URLSearchParams(fragment.startsWith('#') ? fragment.slice(1) : fragment);
    const code = params.get(PAIR_FRAGMENT_KEY)?.trim() ?? '';
    if (code === '') return null;
    const env = params.get(PAIR_FRAGMENT_ENVIRONMENT_KEY)?.trim() ?? '';
    return env !== '' ? { code, environmentId: env } : { code };
  };

  if (trimmed.includes('://')) {
    try {
      const url = new URL(trimmed);
      if (url.hash !== '') return extractFragment(url.hash);
      if (url.search !== '') return extractFragment(url.search.slice(1));
      return null;
    } catch {
      return null;
    }
  }

  const hashIdx = trimmed.indexOf('#');
  if (hashIdx !== -1) {
    return extractFragment(trimmed.slice(hashIdx));
  }

  if (trimmed.includes(`${PAIR_FRAGMENT_KEY}=`)) {
    return extractFragment(trimmed);
  }

  return { code: trimmed };
}

export function PasswordSignInCard({
  passwordSet,
  onUseAccount,
  switchLocal,
}: {
  passwordSet: boolean;
  onUseAccount: (() => void) | null;
  switchLocal: ReactNode;
}) {
  const { t } = useI18n();
  const auth = useAuth();
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<PasswordError | null>(null);
  const [missing, setMissing] = useState(!passwordSet);
  const [showPairing, setShowPairing] = useState(false);
  const [pairingInput, setPairingInput] = useState('');
  const [pairingSubmitting, setPairingSubmitting] = useState(false);
  const [pairingError, setPairingError] = useState<PairingError | null>(null);

  const pairingMode = missing || showPairing;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting || password === '') return;
    setSubmitting(true);
    setError(null);
    const outcome = await signInWithPassword(password);
    setSubmitting(false);
    if (outcome === 'ok') {
      setPassword('');
      return;
    }
    if (outcome === 'not-set') {
      setMissing(true);
      return;
    }
    setError(outcome);
  };

  const submitPairing = async (event: FormEvent) => {
    event.preventDefault();
    if (pairingSubmitting || auth.pairing) return;
    const parsed = parsePairingInput(pairingInput);
    if (parsed === null) {
      setPairingError('invalid');
      return;
    }
    setPairingSubmitting(true);
    setPairingError(null);
    const ok = await redeemPairingCode(parsed.code, parsed.environmentId);
    setPairingSubmitting(false);
    if (ok) {
      setPairingInput('');
      return;
    }
    setPairingError('rejected');
  };

  return (
    <div
      className="token-gate flex w-90 max-w-[calc(100vw-48px)] flex-col gap-3 rounded-(--radius-card) bg-card p-6 shadow-(--e1)"
      data-testid="password-sign-in-gate"
    >
      <div className="flex items-center gap-2">
        <BrandGlyph aria-hidden="true" className="size-6 flex-none text-foreground" />
        <h1 className="m-0 text-title font-semibold text-foreground">{t('登录 Cairn')}</h1>
      </div>
      {missing && (
        <p
          className="m-0 text-ui leading-normal text-content-secondary"
          data-testid="password-not-set"
        >
          {t(
            '这台服务器尚未设置登录密码。在已登录的 Cairn 里打开「设置 → 远程访问」设置，或在服务器上运行 {command}。',
            { command: 'cairn password' },
          )}
        </p>
      )}
      {pairingMode ? (
        <form
          onSubmit={(e) => void submitPairing(e)}
          className="flex flex-col gap-2"
          data-testid="pairing-sign-in-form"
        >
          <Input
            type="text"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={pairingInput}
            onChange={(e) => {
              setPairingInput(e.target.value);
              setPairingError(null);
            }}
            placeholder={t('配对码或配对链接')}
            aria-label={t('配对码或配对链接')}
            data-testid="pairing-input"
            className="h-9 pointer-coarse:h-11"
            disabled={pairingSubmitting || auth.pairing}
          />
          <p
            className="m-0 min-h-4 text-caption text-destructive"
            role="alert"
            data-testid="pairing-error"
          >
            {pairingError === 'invalid'
              ? t('配对码或配对链接无效，请重试。')
              : pairingError === 'rejected' || auth.rejected
                ? t('配对码或配对链接无效或已过期。')
                : null}
          </p>
          <Button
            variant="primary"
            type="submit"
            className="w-full pointer-coarse:h-11"
            data-testid="pairing-submit"
            disabled={pairingSubmitting || auth.pairing || pairingInput.trim() === ''}
          >
            {pairingSubmitting || auth.pairing ? t('正在配对…') : t('使用配对码登录')}
          </Button>
          {!missing && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-full text-ui font-normal text-content-secondary pointer-coarse:h-11"
              data-testid="toggle-password-sign-in"
              onClick={() => {
                setShowPairing(false);
                setPairingError(null);
              }}
            >
              {t('使用密码登录')}
            </Button>
          )}
        </form>
      ) : (
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-2">
          <Input
            type="password"
            autoComplete="current-password"
            spellCheck={false}
            autoFocus
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setError(null);
            }}
            placeholder={t('服务器登录密码')}
            aria-label={t('服务器登录密码')}
            data-testid="password-input"
            className="h-9 pointer-coarse:h-11"
            disabled={submitting}
          />
          <p
            className="m-0 min-h-4 text-caption text-destructive"
            role="alert"
            data-testid="password-error"
          >
            {error === 'wrong-password'
              ? t('密码有误，请重试。')
              : error === 'rate-limited'
                ? t('尝试次数太多，请稍后重试。')
                : error === 'unavailable'
                  ? t('连接失败，请重试。')
                  : null}
          </p>
          <Button
            variant="primary"
            type="submit"
            className="w-full pointer-coarse:h-11"
            data-testid="password-submit"
            disabled={submitting || password === ''}
          >
            {submitting ? t('正在登录…') : t('登录')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full text-ui font-normal text-content-secondary pointer-coarse:h-11"
            data-testid="toggle-pairing-sign-in"
            onClick={() => {
              setShowPairing(true);
              setError(null);
            }}
          >
            {t('使用配对链接登录')}
          </Button>
        </form>
      )}
      {auth.pairing && !pairingMode && (
        <p
          className="m-0 flex items-center justify-center gap-2 text-ui text-content-secondary"
          role="status"
        >
          <RingSpinner aria-hidden="true" className="size-4" />
          {t('正在配对…')}
        </p>
      )}
      {auth.rejected && !pairingMode && (
        <p className="m-0 text-caption text-destructive" role="alert">
          {t('配对链接无效或已过期。')}
        </p>
      )}
      {onUseAccount !== null && <Separator />}
      {onUseAccount !== null && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="w-full text-ui font-normal text-content-secondary pointer-coarse:h-11"
          onClick={onUseAccount}
        >
          {t('返回账号登录')}
        </Button>
      )}
      <div className="flex flex-col items-center gap-1">
        <p className="m-0 text-center text-caption leading-normal text-content-secondary">
          <span className="block" role="status">
            {auth.retrying ? t('正在连接…') : null}
          </span>
          {t('服务器地址 {host}', { host: window.location.host })}
        </p>
        {switchLocal}
      </div>
    </div>
  );
}

export function TokenGate() {
  const { t } = useI18n();
  const auth = useAuth();
  const hostBridge = desktopHost();
  const [remoteStatus, setRemoteStatus] = useState<DesktopHostStatus | null>(null);
  const [changingHost, setChangingHost] = useState(false);
  const [clerkConfig, setClerkConfig] = useState<ClerkAuthConfigResponse | null>(null);
  const [usePassword, setUsePassword] = useState(false);

  useEffect(() => {
    void consumePairFragment();
  }, []);

  useEffect(() => {
    if (!auth.gateOpen) {
      setClerkConfig(null);
      return;
    }
    let active = true;
    void fetchClerkAuthConfig({ gate: true }).then((cfg) => {
      if (active) setClerkConfig(cfg);
    });
    return () => {
      active = false;
    };
  }, [auth.gateOpen]);

  useEffect(() => {
    if (!auth.gateOpen || hostBridge === null) return;
    let active = true;
    void hostBridge.status().then((status) => {
      if (active && status !== null && status.activeId !== 'local') setRemoteStatus(status);
    });
    return () => {
      active = false;
    };
  }, [auth.gateOpen, hostBridge]);

  if (!auth.gateOpen) return null;
  const passwordSet = clerkConfig?.passwordSet !== false;
  const showClerk = clerkConfig?.enabled === true && !usePassword;

  // The way out when this host will not let you in: a quiet link at the foot of the card, away from the password and
  // 登录. It opens the 更换主机 confirm; only that dialog's 更换 restarts the app on this computer.
  const switchLocal =
    remoteStatus !== null ? (
      <Button
        type="button"
        variant="link"
        className="h-auto min-h-6 px-1 py-0 text-caption text-content-secondary hover:text-foreground pointer-coarse:min-h-11"
        data-testid="desktop-host-switch-local"
        onClick={() => setChangingHost(true)}
      >
        {t('切回本机')}
      </Button>
    ) : null;

  return (
    <DialogShell
      bare
      open
      dismissible={false}
      onClose={stayOpen}
      onBackdropClick={stayOpen}
      zIndex="var(--z-gate)"
      title={t('登录 Cairn')}
      width="auto"
      height="100dvh"
      className="desktop-titlebar-overlay inset-0! top-0! left-0! max-h-none! translate-x-0! translate-y-0! animate-none! items-center overflow-y-auto rounded-none! bg-background! px-4 py-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-none! duration-0!"
    >
      <div className="my-auto flex w-full flex-col items-center">
        {showClerk ? (
          <ClerkSignInCard
            config={clerkConfig}
            onUsePassword={passwordSet ? () => setUsePassword(true) : null}
            switchLocal={switchLocal}
          />
        ) : (
          <PasswordSignInCard
            key={String(passwordSet)}
            passwordSet={passwordSet}
            onUseAccount={clerkConfig?.enabled === true ? () => setUsePassword(false) : null}
            switchLocal={switchLocal}
          />
        )}
      </div>
      {hostBridge !== null && remoteStatus !== null && (
        <HostChangeDialog
          open={changingHost}
          status={remoteStatus}
          bridge={hostBridge}
          onClose={() => setChangingHost(false)}
          onStatus={setRemoteStatus}
          overGate
        />
      )}
    </DialogShell>
  );
}
