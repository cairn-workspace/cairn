import {
  type AccountLoginMode,
  type AccountLoginPayload,
  type AccountVendor,
  accountVendorSignsInOncePerRunner,
} from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { CircleAlert, CircleCheck } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../../api/client.js';
import { useLiveData } from '../../api/provider.js';
import {
  type AccountHost,
  type AccountRunningSession,
  isCoordinatorHost,
  patchAccountSwitchSettings,
  useAccountCalls,
  useAccountHosts,
  useAccountLogin,
  useLookForHostLogins,
} from '../../api/runner-accounts.js';
import { useI18n } from '../../i18n/provider.js';
import { isImeComposing } from '../../lib/ime.js';
import { NoticeDetailToggle, RawError } from '../chat/notice-line.js';
import { FORM_CONTROL_CLS, FormField, FormStack } from '../form-layout.js';
import { DeviceCode } from '../sign-in-view.js';
import { AlertDialogActions, AlertDialogShell } from '../ui/alert-dialog-shell.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { DIALOG_BUTTON, DialogShell } from '../ui/dialog-shell.js';
import { Input } from '../ui/input.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { toastError, toastSuccess } from '../ui/toaster.js';
import {
  type AccountDialog,
  openAccountDialog,
  useAccountDialog,
  useSwitchAccount,
} from './account-actions.js';
import { HostLabel, Waiting } from './account-parts.js';
import { AccountLine } from './account-row.js';
import { AccountSyncDialog } from './account-sync-dialog.js';
import { UrlBox } from './account-url-box.js';
import {
  accountName,
  hostShortName,
  hostSignsIn,
  signInVendors,
  VENDOR_MARKS,
} from './account-vendors.js';

/** Renders whichever account dialog is open. Mounted once at the app root and once inside Settings, whichever is on top. */
export function AccountDialogsHost() {
  const dialog = useAccountDialog();
  if (dialog === null) return null;
  if (dialog.kind === 'login')
    return (
      <LoginDialog
        key={`${dialog.vendor}:${dialog.hostId}:${dialog.reloginAccountId}`}
        dialog={dialog}
      />
    );
  if (dialog.kind === 'sync')
    return <AccountSyncDialog key={`${dialog.vendor}:${dialog.identityKey}`} dialog={dialog} />;
  return <SwitchPromptDialog key={`${dialog.hostId}:${dialog.next}`} dialog={dialog} />;
}

const close = () => openAccountDialog(null);

/** The server's reasons a task cannot move (s119 listRunningVendorSessions); any other reads 无法转移. */
const REASON: Record<string, string> = {
  'Runner is offline': '执行机离线',
};

function SwitchPromptDialog({
  dialog,
}: {
  dialog: Extract<AccountDialog, { kind: 'switch-prompt' }>;
}) {
  const { t } = useI18n();
  const calls = useAccountCalls();
  const client = useQueryClient();
  const { teamId } = useLiveData();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(
    () => new Set(dialog.busy.map((session) => session.sessionId)),
  );
  const [dontAsk, setDontAsk] = useState(false);
  const vendorName = VENDOR_MARKS[dialog.vendor].name;
  const count = dialog.busy.length + dialog.stuck.length;
  const restart = () => {
    const ids = dialog.busy.map((session) => session.sessionId).filter((id) => ticked.has(id));
    close();
    if (dontAsk && teamId !== undefined)
      patchAccountSwitchSettings(client, teamId, { accountSwitchRunningSessions: 'restart' }).catch(
        (error: unknown) => toastError(t('设置未能保存，请重试。'), error),
      );
    calls.moveSessions(dialog.hostId, dialog.vendor, ids).then(
      () => toastSuccess(t('正在把 {n} 个任务转到 {next}', { n: ids.length, next: dialog.next })),
      (error: unknown) =>
        toastError(
          t('任务未能转到 {next}，仍用 {prev}', { next: dialog.next, prev: dialog.prev }),
          error,
        ),
    );
  };
  const k = ticked.size;
  return (
    <DialogShell
      title={t('已切换到 {next}', { next: dialog.next })}
      size="m"
      onClose={close}
      hint={k === 0 ? t('尚未勾选任务') : undefined}
      footer={
        <>
          <Button
            variant="secondary"
            className={DIALOG_BUTTON}
            data-testid="account-switch-keep"
            onClick={close}
          >
            {t('保持原样')}
          </Button>
          <Button
            variant="primary"
            className={DIALOG_BUTTON}
            data-testid="account-switch-restart"
            disabled={k === 0}
            onClick={restart}
          >
            {k <= 1 ? t('重启任务') : t('重启 {n} 个任务', { n: k })}
          </Button>
        </>
      }
    >
      <div data-testid="account-switch-prompt" className="flex min-w-0 flex-col gap-3">
        <p className="m-0 text-ui text-foreground">
          {t(
            '{host} 上还有 {n} 个 {vendor} 任务在用 {prev}。重启后，任务在 {next} 上接着原来的对话继续；正在工作的任务会中断当前这一步。',
            {
              host: dialog.hostName,
              n: count,
              vendor: vendorName,
              prev: dialog.prev,
              next: dialog.next,
            },
          )}
        </p>
        {dialog.idle > 0 && (
          <p data-testid="account-switch-idle" className="m-0 text-ui text-content-secondary">
            {t('{n} 个空闲任务已转到 {next}。', { n: dialog.idle, next: dialog.next })}
          </p>
        )}
        <div className="flex min-w-0 flex-col">
          {dialog.busy.map((session) => (
            <SessionRow
              key={session.sessionId}
              session={session}
              tag={t('正在工作')}
              checked={ticked.has(session.sessionId)}
              onChange={(on) =>
                setTicked((prev) => {
                  const next = new Set(prev);
                  if (on) next.add(session.sessionId);
                  else next.delete(session.sessionId);
                  return next;
                })
              }
            />
          ))}
          {dialog.stuck.map((session) => (
            <SessionRow
              key={session.sessionId}
              session={session}
              tag={t(REASON[session.reason ?? ''] ?? '无法转移')}
            />
          ))}
        </div>
        <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-ui text-foreground">
          <Checkbox
            data-testid="account-switch-dont-ask"
            checked={dontAsk}
            onCheckedChange={setDontAsk}
          />
          {t('以后不再询问，直接重启')}
        </label>
      </div>
    </DialogShell>
  );
}

function SessionRow({
  session,
  tag,
  checked,
  onChange,
}: {
  session: AccountRunningSession;
  tag: string;
  checked?: boolean;
  onChange?: (on: boolean) => void;
}) {
  const disabled = onChange === undefined;
  return (
    <label
      data-testid="account-switch-session"
      data-session-id={session.sessionId}
      data-disabled={disabled ? 'true' : undefined}
      className={cn(
        'flex min-h-9 min-w-0 items-center gap-2 rounded-(--radius-control) px-1 text-ui pointer-coarse:min-h-11',
        disabled ? 'text-content-faint' : 'cursor-pointer text-foreground hover:bg-(--menu-hover)',
      )}
    >
      <Checkbox
        checked={checked === true}
        disabled={disabled}
        onCheckedChange={(on) => onChange?.(on)}
      />
      <span className="min-w-0 flex-1 truncate" title={session.title}>
        {session.title}
      </span>
      <span className="flex-none text-caption text-content-secondary">{tag}</span>
    </label>
  );
}

type LoginStep =
  | 'form'
  | 'starting'
  | 'open-url'
  | 'scan'
  | 'enter-code'
  | 'finishing'
  | 'completed'
  | 'failed';

function stepOf(
  started: boolean,
  login: AccountLoginPayload | null | undefined,
  startFailure: unknown,
  submitting: boolean,
): LoginStep {
  if (startFailure !== null) return 'failed';
  if (!started) return 'form';
  const state = login?.state ?? 'starting';
  if (state === 'cancelled') return 'starting';
  if (state === 'enter-code' && submitting) return 'finishing';
  return state;
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

function LoginDialog({ dialog }: { dialog: Extract<AccountDialog, { kind: 'login' }> }) {
  const { t } = useI18n();
  const { hosts } = useAccountHosts();
  const calls = useAccountCalls();
  useLookForHostLogins();
  const switchAccount = useSwitchAccount();
  const relogin = dialog.reloginAccountId;
  const startsAtOnce = dialog.startAtOnce === true;
  const vendors = signInVendors(hosts);
  const [vendor, setVendor] = useState<AccountVendor>(dialog.vendor ?? vendors[0] ?? 'claude');
  const candidates = hosts.filter((host) => host.accounts[vendor] !== undefined);
  const detectedOn = (option: AccountHost) =>
    relogin === undefined ? option.accounts[vendor]?.detected : undefined;
  const heldOn = (option: AccountHost) =>
    relogin === undefined && accountVendorSignsInOncePerRunner(vendor)
      ? option.accounts[vendor]?.accounts[0]
      : undefined;
  const [chosenHost, setChosenHost] = useState<string | undefined>(dialog.hostId);
  const hostId =
    chosenHost !== undefined && candidates.some((host) => host.id === chosenHost)
      ? chosenHost
      : (
          candidates.find((host) => host.online && detectedOn(host) !== undefined) ??
          candidates.find((host) => host.online && heldOn(host) === undefined) ??
          candidates.find((host) => host.online) ??
          candidates[0]
        )?.id;
  const host = hosts.find((row) => row.id === hostId) ?? null;
  const detected = host === null ? undefined : detectedOn(host);
  const held = host === null || detected !== undefined ? undefined : heldOn(host);
  const importOnly = host !== null && detected === undefined && !hostSignsIn(host, vendor);
  const canStart = host?.online === true && !importOnly;
  const [confirmingReplace, setConfirmingReplace] = useState(false);
  const [note, setNote] = useState('');
  const [target, setTarget] = useState<{ hostId: string; loginId: string } | null>(null);
  const [started, setStarted] = useState(false);
  const [startFailure, setStartFailure] = useState<unknown>(null);
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const loginQ = useAccountLogin(target);
  const login = loginQ.data;
  const step = stepOf(started, login, startFailure, submitting);
  const vendorName = VENDOR_MARKS[vendor].name;
  const hostName = host === null ? '' : hostShortName(host, hosts);

  useEffect(() => {
    if (login?.state === 'cancelled') close();
    if (login?.state !== 'enter-code') setSubmitting(false);
  }, [login?.state]);

  const start = () => {
    if (host === null) return;
    const mode: AccountLoginMode | undefined =
      detected !== undefined ? 'import' : held !== undefined ? 'replace' : undefined;
    const body =
      relogin !== undefined ? { accountId: relogin } : mode === undefined ? {} : { mode };
    setStarted(true);
    setStartFailure(null);
    setTarget(null);
    setCode('');
    setSubmitting(false);
    calls.startLogin(host.id, vendor, body).then(
      ({ loginId }) => setTarget({ hostId: host.id, loginId }),
      (error: unknown) => setStartFailure(error),
    );
  };
  const startedAtOnce = useRef(false);
  useEffect(() => {
    if (!startsAtOnce || !canStart || startedAtOnce.current) return;
    startedAtOnce.current = true;
    start();
  });
  const live =
    target !== null &&
    (step === 'starting' ||
      step === 'open-url' ||
      step === 'scan' ||
      step === 'enter-code' ||
      step === 'finishing');
  const dismiss = () => {
    if (live && target !== null)
      calls
        .cancelLogin(target.hostId, target.loginId)
        .catch((error: unknown) => toastError(t('未能取消登录，请重试。'), error));
    close();
  };
  const submitCode = () => {
    if (target === null || code.trim() === '') return;
    setSubmitting(true);
    calls.submitCode(target.hostId, target.loginId, code.trim()).catch((error: unknown) => {
      setSubmitting(false);
      toastError(t('代码未能提交，请重试。'), error);
    });
  };

  const begin = () => {
    if (held !== undefined) setConfirmingReplace(true);
    else start();
  };
  const savedAt =
    host !== null && isCoordinatorHost(host)
      ? t('账号加密保存在 Cairn 服务器上。')
      : t('账号保存在 {host} 上。', { host: hostName });
  const title = startsAtOnce
    ? t('登录{vendor}', { vendor: vendorName })
    : relogin !== undefined
      ? t('重新登录 {vendor} 账号', { vendor: vendorName })
      : t('添加 {vendor} 账号', { vendor: vendorName });
  const cancelButton = (
    <Button
      variant="secondary"
      className={DIALOG_BUTTON}
      data-testid="account-login-cancel"
      onClick={dismiss}
    >
      {step === 'form' || step === 'failed' || step === 'completed' ? t('取消') : t('取消登录')}
    </Button>
  );

  let body: ReactNode = null;
  let footer: ReactNode = cancelButton;
  switch (step) {
    case 'form':
      body = (
        <FormStack>
          {dialog.vendor === null && (
            <FormField label={t('服务商')} htmlFor="account-login-vendor">
              <Select
                value={vendor}
                onValueChange={(next) => {
                  if (next !== null) setVendor(next as AccountVendor);
                }}
              >
                <SelectTrigger id="account-login-vendor" data-testid="account-login-vendor">
                  <SelectValue>{vendorName}</SelectValue>
                </SelectTrigger>
                <SelectContent aria-label={t('服务商')}>
                  {vendors.map((option) => (
                    <SelectItem key={option} value={option}>
                      {VENDOR_MARKS[option].name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
          )}
          {/* Where the account lives: a runner or the Coordinator; one place is named, not offered as a choice (C25). */}
          <FormField
            label={t('保存在')}
            htmlFor="account-login-host"
            help={
              candidates.length === 0
                ? hosts.some((option) => !isCoordinatorHost(option))
                  ? t('尚未在执行机上安装 {vendor}', { vendor: vendorName })
                  : t('暂无执行机')
                : importOnly
                  ? relogin !== undefined
                    ? t('在 {host} 上重新登录 {vendor} 后，这个账号会自动恢复。', {
                        host: hostName,
                        vendor: vendorName,
                      })
                    : t(
                        '{host} 上尚未登录 {vendor}。先在那台执行机上登录 {vendor}，回到这里就能直接导入。',
                        {
                          host: hostName,
                          vendor: vendorName,
                        },
                      )
                  : detected !== undefined
                    ? detected.identity === undefined
                      ? t('已在 {host} 上检测到登录，导入后直接可用。', { host: hostName })
                      : t('已在 {host} 上检测到 {name} 的登录，导入后直接可用。', {
                          host: hostName,
                          name: detected.identity,
                        })
                    : held !== undefined
                      ? t('{host} 只能登录一个 {vendor} 账号，新账号会替换 {name}。', {
                          host: hostName,
                          vendor: vendorName,
                          name: accountName(vendor, held, t),
                        })
                      : host !== null && isCoordinatorHost(host)
                        ? t('加密保存在 Cairn 服务器上。')
                        : undefined
            }
          >
            {candidates.length === 0 ? null : relogin !== undefined || candidates.length === 1 ? (
              host === null ? null : (
                <HostLabel host={host} hosts={hosts} className="text-ui text-foreground" />
              )
            ) : (
              <Select
                value={hostId ?? null}
                onValueChange={(next) => {
                  if (next !== null) setChosenHost(next);
                }}
              >
                <SelectTrigger id="account-login-host" data-testid="account-login-host">
                  <SelectValue>
                    {host === null ? (
                      ''
                    ) : (
                      <HostLabel host={host} hosts={hosts} className="text-ui text-foreground" />
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent aria-label={t('保存在')}>
                  {candidates.map((option) => (
                    <SelectItem key={option.id} value={option.id} disabled={!option.online}>
                      <HostLabel
                        host={option}
                        hosts={hosts}
                        className="min-w-0 flex-1 text-ui text-foreground"
                      />
                      {!option.online ? (
                        <span className="flex-none text-content-secondary">{t('离线')}</span>
                      ) : detectedOn(option) !== undefined ? (
                        <span className="flex-none text-content-secondary">{t('已检测到')}</span>
                      ) : (
                        heldOn(option) !== undefined && (
                          <span className="flex-none text-content-secondary">{t('已登录')}</span>
                        )
                      )}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </FormField>
        </FormStack>
      );
      footer = (
        <>
          {cancelButton}
          {!importOnly && (
            <Button
              variant="primary"
              className={DIALOG_BUTTON}
              data-testid={detected !== undefined ? 'account-login-import' : 'account-login-start'}
              disabled={!canStart}
              onClick={begin}
            >
              {detected !== undefined ? t('直接导入') : t('开始登录')}
            </Button>
          )}
        </>
      );
      break;
    case 'starting':
      body = <Waiting text={t('正在 {host} 上启动登录…', { host: hostName })} />;
      break;
    case 'finishing':
      body = <Waiting text={t('正在 {host} 上完成登录…', { host: hostName })} />;
      break;
    case 'open-url':
      body = (
        <div className="flex min-w-0 flex-col gap-3">
          <p className="m-0 text-ui text-foreground">
            {`${t('在这台设备上打开这个页面并登录。')}${savedAt}`}
          </p>
          {login?.url !== undefined && <UrlBox url={login.url} vendor={vendor} />}
          {login?.userCode !== undefined && (
            <div className="flex min-w-0 flex-col gap-1.5">
              <p className="m-0 text-ui text-foreground">{t('在那个页面输入这个代码：')}</p>
              <DeviceCode code={login.userCode} />
            </div>
          )}
          <Waiting text={t('等待你在浏览器里完成登录…')} />
        </div>
      );
      break;
    case 'scan':
      body = (
        <div className="flex min-w-0 flex-col gap-3">
          <p className="m-0 text-ui text-foreground">
            {`${t('用{vendor}手机 App 扫这个二维码，并在手机上确认。', { vendor: vendorName })}${savedAt}`}
          </p>
          {login?.qr !== undefined && (
            <img
              data-testid="account-login-qr"
              src={`data:image/png;base64,${login.qr}`}
              alt={t('{vendor} 登录二维码', { vendor: vendorName })}
              className="size-56 max-w-full self-center rounded-(--radius-control) bg-(--qr-light) p-2 [image-rendering:pixelated]"
            />
          )}
          <Waiting text={t('等待你在手机上确认…')} />
        </div>
      );
      break;
    case 'enter-code':
      body = (
        <div className="flex min-w-0 flex-col gap-3">
          {login?.url !== undefined && <UrlBox url={login.url} vendor={vendor} />}
          <p className="m-0 text-ui text-foreground">
            {t('登录后页面会显示一段代码，粘贴到这里。')}
          </p>
          <Input
            data-testid="account-login-code"
            aria-label={t('代码')}
            className={cn(FORM_CONTROL_CLS, 'font-mono')}
            placeholder={t('粘贴代码')}
            autoComplete="off"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (event.key === 'Enter') submitCode();
            }}
          />
        </div>
      );
      footer = (
        <>
          {cancelButton}
          <Button
            variant="primary"
            className={DIALOG_BUTTON}
            data-testid="account-login-submit"
            disabled={code.trim() === ''}
            onClick={submitCode}
          >
            {t('继续')}
          </Button>
        </>
      );
      break;
    case 'completed': {
      const slot = host?.accounts[vendor];
      const account = slot?.accounts.find((row) => row.id === login?.accountId);
      const loaded = account !== undefined && account.state !== 'unknown';
      const name = loaded ? accountName(vendor, account, t) : vendorName;
      const accountId = login?.accountId;
      const keepNote = () => {
        const next = note.trim();
        if (host === null || accountId === undefined || next === '' || next === account?.label)
          return;
        calls
          .patch(host.id, vendor, accountId, { label: next })
          .catch((error: unknown) => toastError(t('备注没有保存，请重试。'), error));
      };
      const finish = () => {
        keepNote();
        close();
      };
      body = (
        <Outcome
          testId="account-login-completed"
          icon={<CircleCheck aria-hidden className="size-4 text-content-secondary" />}
          title={
            startsAtOnce
              ? t('已登录 {name}', { name })
              : relogin !== undefined
                ? t('已重新登录 {name}', { name })
                : t('已添加 {name}', { name })
          }
          detail={hostName}
        >
          <span className="flex min-w-0 flex-col gap-3 pt-2">
            {loaded ? (
              <AccountLine
                vendor={vendor}
                account={account}
                current={slot?.activeAccountId === account.id}
              />
            ) : (
              <Waiting text={t('正在读取账号、套餐和额度…')} />
            )}
            {relogin === undefined && (
              <FormField label={t('备注')} htmlFor="account-login-note">
                <Input
                  id="account-login-note"
                  data-testid="account-login-note"
                  className={FORM_CONTROL_CLS}
                  placeholder={t('可选，例如 工作号')}
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  onKeyDown={(event) => {
                    if (isImeComposing(event)) return;
                    if (event.key === 'Enter') finish();
                  }}
                />
              </FormField>
            )}
          </span>
        </Outcome>
      );
      footer = (
        <>
          {host !== null &&
            accountId !== undefined &&
            slot !== undefined &&
            slot.activeAccountId !== accountId && (
              <Button
                variant="secondary"
                className={DIALOG_BUTTON}
                data-testid="account-login-activate"
                onClick={() => {
                  finish();
                  switchAccount(host, vendor, accountId);
                }}
              >
                {t('设为当前')}
              </Button>
            )}
          <Button
            variant="primary"
            className={DIALOG_BUTTON}
            data-testid="account-login-done"
            onClick={finish}
          >
            {t('完成')}
          </Button>
        </>
      );
      break;
    }
    case 'failed': {
      const raw = startFailure !== null ? errorText(startFailure) : (login?.error ?? '');
      body = (
        <FailedOutcome
          detail={
            relogin !== undefined
              ? t('{host} 上的 {vendor} 登录未完成，请重试。账号没有变化。', {
                  host: hostName,
                  vendor: vendorName,
                })
              : t('{host} 上的 {vendor} 登录未完成，请重试。账号没有添加。', {
                  host: hostName,
                  vendor: vendorName,
                })
          }
          raw={raw}
        />
      );
      footer = (
        <>
          {cancelButton}
          <Button
            variant="primary"
            className={DIALOG_BUTTON}
            data-testid="account-login-retry"
            onClick={start}
          >
            {t('重试')}
          </Button>
        </>
      );
      break;
    }
  }
  return (
    <>
      <DialogShell
        title={title}
        size="m"
        onClose={dismiss}
        hint={
          step === 'form' && host !== null && !host.online
            ? t('{host} 离线', { host: hostName })
            : undefined
        }
        footer={footer}
      >
        <div data-testid="account-login" data-step={step} className="min-w-0">
          {body}
        </div>
      </DialogShell>
      <AlertDialogShell
        title={t('替换账号？')}
        ariaLabel={t('替换账号')}
        open={confirmingReplace}
        onClose={() => setConfirmingReplace(false)}
        footer={
          <AlertDialogActions
            cancelLabel={t('取消')}
            confirmLabel={t('替换')}
            onCancel={() => setConfirmingReplace(false)}
            onConfirm={() => {
              setConfirmingReplace(false);
              start();
            }}
          />
        }
      >
        <div className="flex min-w-0 flex-col gap-1">
          <div className="delete-confirm-summary flex min-w-0 items-center gap-2 text-ui wrap-anywhere text-foreground">
            {held === undefined ? '' : accountName(vendor, held, t)}
          </div>
          <p className="m-0 text-ui text-content-secondary">
            {t(
              '{host} 上的 {vendor} 会退出登录，在 {host} 终端里使用的 {vendor} 也会一起退出，然后用新账号登录。',
              { host: hostName, vendor: vendorName },
            )}
          </p>
        </div>
      </AlertDialogShell>
    </>
  );
}

function Outcome({
  testId,
  icon,
  title,
  detail,
  children,
}: {
  testId: string;
  icon: ReactNode;
  title: string;
  detail: string;
  children?: ReactNode;
}) {
  return (
    <div data-testid={testId} className="flex min-w-0 items-start gap-2">
      <span className="flex h-5 flex-none items-center">{icon}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui font-medium text-foreground">{title}</span>
        {detail !== '' && (
          <span className="text-ui wrap-anywhere text-content-secondary">{detail}</span>
        )}
        {children}
      </div>
    </div>
  );
}

function FailedOutcome({ detail, raw }: { detail: string; raw: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <Outcome
      testId="account-login-failed"
      icon={<CircleAlert aria-hidden className="size-4 text-destructive" />}
      title={t('未能登录')}
      detail={detail}
    >
      {raw !== '' && (
        <div className="-ml-1 flex min-w-0 flex-col items-start">
          <NoticeDetailToggle open={open} controls={id} onToggle={() => setOpen((v) => !v)} />
          {open && <RawError id={id} text={raw} testId="account-login-raw-error" />}
        </div>
      )}
    </Outcome>
  );
}
