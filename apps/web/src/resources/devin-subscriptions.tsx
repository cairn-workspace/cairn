import {
  DEVIN_TOKEN_LIFETIME_MS,
  type DesktopSubscriptionMetadata,
  type DevinLocalStatus,
  type DevinLoginOutcome,
} from '@cairn/shared';
import { useEffect, useRef, useState } from 'react';
import type { CreateDevinSubscription } from '../api/devin-subscriptions.js';
import { extractDevinToken } from '../api/devin-subscriptions.js';
import { UpdateCairnNotice } from '../board/desktop-update.js';
import { InfoTip } from '../components/info-tip.js';
import { SignInView } from '../components/sign-in-view.js';
import { Button } from '../components/ui/button.js';
import { devinBridge, devinCapabilityState } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { CliSubscriptionDialog } from './cli-subscription-dialog.js';

function loginFailCopy(reason: string, t: TFunc): string {
  return reason === 'timeout'
    ? t('等待 Devin 登录超时。请重试，或改用下方粘贴。')
    : t('Devin 登录未完成。请重试，或改用下方粘贴。');
}

export function AddDevinSubscriptionDialog({
  teamId,
  onClose,
  onCreate,
  onLocalCreated,
  pending,
  error,
  reloginTarget,
}: {
  teamId: string | undefined;
  onClose: () => void;
  onCreate: (body: CreateDevinSubscription) => void;
  onLocalCreated: (subscription: DesktopSubscriptionMetadata) => void;
  pending: boolean;
  error: boolean;
  reloginTarget?: { id: string; label: string };
}) {
  const { t } = useI18n();
  const [label, setLabel] = useState(reloginTarget?.label ?? t('Devin 订阅'));
  const [token, setToken] = useState('');
  const [capability] = useState(devinCapabilityState);
  const [bridge] = useState(devinBridge);
  const [local, setLocal] = useState<DevinLocalStatus | null>(null);
  const [phase, setPhase] = useState<'idle' | 'waiting' | 'failed' | 'import-failed'>('idle');
  const [failReason, setFailReason] = useState('');
  const [pasteOpen, setPasteOpen] = useState(false);
  const submittedRef = useRef(false);
  const waitingRef = useRef(false);
  const importingRef = useRef(false);
  const autoStartedRef = useRef(false);
  const [importing, setImporting] = useState(false);
  const busy = pending || importing || phase === 'waiting';

  useEffect(() => {
    if (bridge === null) return;
    let mounted = true;
    void bridge.status().then(
      (status) => {
        if (mounted) setLocal(status);
      },
      () => {},
    );
    return () => {
      mounted = false;
    };
  }, [bridge]);

  useEffect(
    () => () => {
      if (waitingRef.current) void bridge?.cancelLogin();
    },
    [bridge],
  );

  useEffect(() => {
    if (!pending) submittedRef.current = false;
  }, [pending]);

  const submit = (value: string) => {
    if (busy || waitingRef.current || importingRef.current || submittedRef.current) return;
    submittedRef.current = true;
    onCreate({
      label: label.trim(),
      token: value,
      expiresAt: Date.now() + DEVIN_TOKEN_LIFETIME_MS,
    });
  };

  const importLocal = async () => {
    if (bridge === null || teamId === undefined || !label.trim() || busy || importingRef.current)
      return;
    importingRef.current = true;
    setImporting(true);
    try {
      const outcome = await bridge.import({ teamId, label: label.trim() });
      if (outcome.ok) {
        onLocalCreated(outcome.subscription);
        return;
      }
      setFailReason(outcome.reason);
      setPhase('import-failed');
    } catch {
      setFailReason('save');
      setPhase('import-failed');
    } finally {
      importingRef.current = false;
      setImporting(false);
    }
  };

  const startLogin = async () => {
    if (bridge === null || teamId === undefined || !label.trim() || busy || waitingRef.current)
      return;
    setPhase('waiting');
    waitingRef.current = true;
    const outcome = await bridge
      .login({ teamId, label: label.trim() })
      .catch((): DevinLoginOutcome => ({ ok: false, reason: 'save' }));
    waitingRef.current = false;
    if (outcome.ok) {
      onLocalCreated(outcome.subscription);
      return;
    }
    if (outcome.reason === 'cancelled') {
      setPhase('idle');
      return;
    }
    setFailReason(outcome.reason);
    setPhase('failed');
  };

  const startLoginRef = useRef(startLogin);
  startLoginRef.current = startLogin;

  useEffect(() => {
    if (
      reloginTarget === undefined ||
      autoStartedRef.current ||
      bridge === null ||
      local === null ||
      !local.canLogin
    ) {
      return;
    }
    autoStartedRef.current = true;
    void startLoginRef.current();
  }, [reloginTarget, bridge, local]);

  const localAction =
    capability === 'needs-update' ? (
      <UpdateCairnNotice message={t('更新 Cairn 后即可在这里直接登录。')} />
    ) : capability === 'allowed' && local !== null && (local.loggedIn || local.canLogin) ? (
      phase === 'waiting' ? (
        <SignInView
          waiting={t('已在浏览器中打开 Devin 登录页，完成后会自动继续。')}
          onCancel={() => void bridge?.cancelLogin()}
          cancelTestId="devin-local-login-cancel"
        />
      ) : local.loggedIn && reloginTarget === undefined ? (
        <p className="m-0 flex items-center gap-2">
          <span className="min-w-0 flex-1">{t('这台 Mac 已登录 Devin。')}</span>
          <Button
            variant="secondary"
            size="sm"
            data-testid="devin-local-import"
            disabled={busy || !label.trim()}
            onClick={() => void importLocal()}
          >
            {t('从这台 Mac 导入')}
          </Button>
        </p>
      ) : (
        <p className="m-0 flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            data-testid="devin-local-login"
            disabled={busy || !label.trim()}
            onClick={() => void startLogin()}
          >
            {t('在这台 Mac 上登录 Devin')}
          </Button>
          <span className="min-w-0 flex-1 text-ui text-content-secondary">
            {t('会打开浏览器完成登录。')}
          </span>
        </p>
      )
    ) : null;

  const alertMessage =
    phase === 'failed' || phase === 'import-failed'
      ? failReason === 'save'
        ? t('保存失败，请检查填写内容后重试。')
        : phase === 'import-failed'
          ? t('没有读到这台 Mac 上的 Devin 登录，请改用下方粘贴。')
          : loginFailCopy(failReason, t)
      : null;

  const pasteCollapsed = bridge !== null && (local === null || localAction !== null) && !pasteOpen;
  // Pasting is laid out as on the Claude dialog: the command to run, one copyable block, above the fields. With a
  // local sign-in on offer, it waits behind the 也可以粘贴 token toggle and opens above the token field instead.
  const pasteSteps = (
    <SignInView
      instruction={t('在登录过 Devin 的电脑上运行这条命令，把整段输出粘贴到下方。')}
      code={{ value: 'cat ~/.local/share/devin/credentials.toml' }}
    />
  );
  const pasteNote = (
    <p className="m-0">
      {t('保存后无法再查看。')} <InfoTip info={t('仅提取所需的访问凭据并加密保存')} />
    </p>
  );

  return (
    <CliSubscriptionDialog
      title={reloginTarget !== undefined ? t('重新登录 Devin') : t('添加 Devin 订阅')}
      onClose={onClose}
      primary={{
        label: t('保存'),
        disabled: busy || !label.trim() || !token.trim(),
        onClick: () => submit(extractDevinToken(token)),
      }}
      topContent={localAction ?? (pasteCollapsed ? null : pasteSteps)}
      introContent={localAction === null && !pasteCollapsed ? pasteNote : null}
      alertMessage={alertMessage}
      {...(reloginTarget === undefined
        ? {
            labelField: {
              id: 'devin-subscription-label',
              testId: 'devin-subscription-label',
              label: t('名称'),
              value: label,
              onChange: setLabel,
            },
          }
        : {})}
      tokenField={{
        id: 'devin-subscription-token',
        testId: 'devin-subscription-token',
        fieldLabel: 'Token',
        value: token,
        onChange: setToken,
        intro:
          localAction === null ? null : (
            <>
              {pasteSteps}
              {pasteNote}
            </>
          ),
        ...(pasteCollapsed
          ? {
              collapsedToggle: {
                testId: 'devin-paste-toggle',
                label: t('也可以粘贴 token'),
                onOpen: () => setPasteOpen(true),
              },
            }
          : {}),
      }}
      error={error}
    />
  );
}
