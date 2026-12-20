import type { RuntimeBlock } from '@cairn/shared';
import { cn } from 'cn';
import { CircleAlert, Download, LogIn, Monitor } from 'lucide-react';
import { createContext } from 'react';
import { Link } from 'react-router';
import {
  messageWaits,
  type TurnErrorCopy,
  type TurnErrorFacts,
  type TurnFailureAction,
  type TurnRole,
  turnErrorCopy,
} from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { useInstallManagedRuntime } from '../api/runner-runtimes.js';
import { canUpdateDesktop, updateDesktopNow } from '../board/desktop-update.js';
import { PANE_PARAM } from '../board/work-panel.js';
import { openAccountDialog } from '../components/accounts/account-actions.js';
import { COMPOSER_NOTICE_ACTION_CLS, ComposerNotice } from '../components/chat/composer-notice.js';
import type { NoticeDetail } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { COORDINATOR_ROUTING_HREF } from '../resources/hrefs.js';
import { settingsHref } from '../settings/settings-href.js';
import type { QueueWait } from '../types/records.js';

export const ON_MAC = typeof navigator !== 'undefined' && /Macintosh/.test(navigator.userAgent);

const ACTION_LABELS: Record<TurnFailureAction, string> = {
  'sign-in': '登录{vendor}',
  install: '安装{vendor}',
  update: '更新 Cairn',
  retry: '重试',
  continue: '继续',
  swap: '换 Coordinator 模型',
  pick: '选 Coordinator 模型',
  provider: '检查 {provider}',
  key: '重新填写 API key',
  settings: '打开模型设置',
};

const WORKER_ACTION_LABELS: Record<TurnFailureAction, string> = {
  ...ACTION_LABELS,
  swap: '换任务模型',
  pick: '选任务模型',
};

function actionHref(
  action: TurnFailureAction,
  error: TurnErrorFacts,
  role: TurnRole = 'coordinator',
): string | null {
  if (action === 'swap' || action === 'pick')
    return role === 'worker' ? settingsHref('routing') : COORDINATOR_ROUTING_HREF;
  if (action === 'provider' || action === 'key')
    return error.providerId === undefined
      ? settingsHref('routing')
      : `${settingsHref('routing')}?item=provider:${error.providerId}`;
  if (action === 'settings') return settingsHref('routing');
  return null;
}

function translatedCopy(copy: TurnErrorCopy, t: TFunc) {
  const vars = {
    ...copy.vars,
    provider: copy.vars.provider || t('该服务商'),
  };
  return { title: t(copy.title, vars), why: t(copy.why, vars), vars };
}

function detailOf(
  copy: TurnErrorCopy,
  text: ReturnType<typeof translatedCopy>,
  error: TurnErrorFacts,
  t: TFunc,
): NoticeDetail {
  const why =
    copy.kind === 'unknown' ? t('请重试；如果持续出现，请复制下方错误并联系支持。') : text.why;
  return { lines: [text.title, why], raw: error.message };
}

export function turnErrorDetail(
  error: TurnErrorFacts,
  t: TFunc,
  role: TurnRole = 'coordinator',
): NoticeDetail {
  const copy = turnErrorCopy(error, ON_MAC, role);
  return detailOf(copy, translatedCopy(copy, t), error, t);
}

export function failureCardNotice(error: TurnErrorFacts, t: TFunc, role: TurnRole = 'coordinator') {
  const copy = turnErrorCopy(error, ON_MAC, role);
  const text = translatedCopy(copy, t);
  return {
    kind: copy.kind,
    actions: copy.actions,
    vars: text.vars,
    title: text.title,
    why: text.why,
    detail: messageWaits(error) ? detailOf(copy, text, error, t) : undefined,
  };
}

function RuntimeFixButton({
  block,
  label,
  variant,
}: {
  block: RuntimeBlock;
  label: string;
  variant: 'primary' | 'secondary';
}) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const install = useInstallManagedRuntime(teamId);
  const fix = () =>
    block.reason === 'signed_out'
      ? openAccountDialog({
          kind: 'login',
          vendor: block.vendor,
          hostId: block.machineId,
          startAtOnce: true,
          ...(block.signInAgainAccountId === undefined
            ? {}
            : { reloginAccountId: block.signInAgainAccountId }),
        })
      : install.mutate(
          { runtime: block.runtime, machineId: block.machineId },
          { onError: (err) => toastError(t('触发运行环境安装失败，请检查执行机连接后重试'), err) },
        );
  return (
    <Button
      size="sm"
      variant={variant}
      className={COMPOSER_NOTICE_ACTION_CLS}
      data-testid={block.reason === 'signed_out' ? 'chief-turn-sign-in' : 'chief-turn-install'}
      aria-busy={install.isPending || undefined}
      disabled={install.isPending}
      onClick={fix}
    >
      {install.isPending ? <RingSpinner className="size-3.5" /> : null}
      {label}
    </Button>
  );
}

export const CardFailureContext = createContext<string | null>(null);
export const TurnRoleContext = createContext<TurnRole>('coordinator');

export function TurnFailureCard({
  error,
  turnRole = 'coordinator',
  onRetry,
  retrying = false,
  onDismiss,
}: {
  error: TurnErrorFacts;
  turnRole?: TurnRole;
  onRetry?: (() => void) | undefined;
  retrying?: boolean;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const notice = failureCardNotice(error, t, turnRole);
  const labels = turnRole === 'worker' ? WORKER_ACTION_LABELS : ACTION_LABELS;
  const block = error.block;
  const actions = notice.actions.filter((action) =>
    action === 'update'
      ? canUpdateDesktop()
      : action === 'sign-in' || action === 'install'
        ? block !== undefined
        : (action !== 'retry' && action !== 'continue') || onRetry !== undefined,
  );
  return (
    <ComposerNotice
      icon={block === undefined ? CircleAlert : block.reason === 'signed_out' ? LogIn : Download}
      tone={block === undefined ? 'danger' : 'waiting'}
      testId="chief-turn-error-card"
      aria-live="assertive"
      titleTestId="chief-turn-error-title"
      whyTestId="chief-turn-error-why"
      data-kind={notice.kind}
      title={notice.title}
      why={notice.why}
      detail={notice.detail}
      detailTestId="chief-turn-error-raw"
      onDismiss={block === undefined ? onDismiss : undefined}
      dismissTestId="chief-turn-error-card-dismiss"
      actions={actions
        .map((action, n) => {
          const href = actionHref(action, error, turnRole);
          const label = t(labels[action], notice.vars);
          const pending = retrying && action === 'retry';
          const variant = n === 0 ? ('primary' as const) : ('secondary' as const);
          if ((action === 'sign-in' || action === 'install') && block !== undefined) {
            return <RuntimeFixButton key={action} block={block} label={label} variant={variant} />;
          }
          return href === null ? (
            <Button
              key={action}
              size="sm"
              variant={variant}
              className={cn(COMPOSER_NOTICE_ACTION_CLS, action === 'retry' && 'sm:min-w-22')}
              data-testid={action === 'update' ? 'chief-turn-update' : 'chief-turn-retry'}
              data-pending={pending ? 'true' : undefined}
              aria-busy={pending || undefined}
              disabled={pending}
              onClick={action === 'update' ? () => void updateDesktopNow() : onRetry}
            >
              {pending ? (
                <>
                  <RingSpinner className="size-3.5" />
                  {t('重试中…')}
                </>
              ) : (
                label
              )}
            </Button>
          ) : (
            <Button
              key={action}
              size="sm"
              variant={variant}
              className={COMPOSER_NOTICE_ACTION_CLS}
              render={<Link to={href} />}
            >
              {label}
            </Button>
          );
        })
        .reverse()}
    />
  );
}

export function QueueWaitCard({
  wait,
  turnRole = 'coordinator',
  onDismiss,
}: {
  wait: QueueWait;
  turnRole?: TurnRole;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const computer = wait.kind === 'no-computer';
  const title = computer
    ? t(turnRole === 'worker' ? '任务的电脑尚未就绪' : 'Coordinator 的电脑尚未就绪')
    : wait.machine !== undefined
      ? t('执行机 {machine} 离线', { machine: wait.machine })
      : t('执行机离线');
  const why = computer
    ? t('这一步需要电脑，但暂无可用的电脑。打开执行机面板启动它，就绪后本轮会自动继续。')
    : wait.lockReason === 'local-project'
      ? t('此项目文件夹仅在该执行机本地。确认电脑已开机、Cairn 正在运行，上线后本轮会自动继续。')
      : t(
          '这一步要在执行机上运行，但它当前离线。确认电脑已开机、Cairn 正在运行，执行机上线后本轮会自动继续。',
        );
  return (
    <ComposerNotice
      icon={Monitor}
      tone="waiting"
      testId="chief-queue-wait-card"
      data-kind={wait.kind}
      title={title}
      why={why}
      onDismiss={onDismiss}
      dismissTestId="chief-queue-wait-card-dismiss"
      actions={
        <Button
          variant="secondary"
          size="sm"
          className={COMPOSER_NOTICE_ACTION_CLS}
          render={<Link to={computer ? `/app?${PANE_PARAM}=machines` : settingsHref('machines')} />}
        >
          {computer ? t('打开电脑') : t('查看执行机')}
        </Button>
      }
    />
  );
}
