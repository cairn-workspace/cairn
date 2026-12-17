import { cn } from 'cn';
import { CircleAlert, Monitor } from 'lucide-react';
import { createContext } from 'react';
import { Link } from 'react-router';
import {
  type TurnErrorCopy,
  type TurnErrorFacts,
  type TurnFailureAction,
  turnErrorCopy,
} from '../api/mappers.js';
import { canUpdateDesktop, updateDesktopNow } from '../board/desktop-update.js';
import { PANE_PARAM } from '../board/work-panel.js';
import { COMPOSER_NOTICE_ACTION_CLS, ComposerNotice } from '../components/chat/composer-notice.js';
import type { NoticeDetail } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import type { QueueWait } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { COORDINATOR_ROUTING_HREF } from '../resources/hrefs.js';
import { RunTraceLink } from '../runs/run-trace-link.js';
import { settingsHref } from '../settings/settings-href.js';

export const ON_MAC = typeof navigator !== 'undefined' && /Macintosh/.test(navigator.userAgent);

const ACTION_LABELS: Record<TurnFailureAction, string> = {
  update: '更新 Cairn',
  retry: '重试',
  continue: '继续',
  swap: '换 Coordinator 模型',
  pick: '选 Coordinator 模型',
  provider: '检查 {provider}',
  key: '重新填写 API key',
  settings: '打开模型设置',
};

function actionHref(action: TurnFailureAction, error: TurnErrorFacts): string | null {
  if (action === 'swap' || action === 'pick') return COORDINATOR_ROUTING_HREF;
  if (action === 'provider' || action === 'key')
    return error.providerId === undefined
      ? settingsHref('routing')
      : `${settingsHref('routing')}?item=provider:${error.providerId}`;
  if (action === 'settings') return settingsHref('routing');
  return null;
}

function translatedCopy(copy: TurnErrorCopy, t: TFunc) {
  const vars = { ...copy.vars, provider: copy.vars.provider || t('该服务商') };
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

export function turnErrorDetail(error: TurnErrorFacts, t: TFunc): NoticeDetail {
  const copy = turnErrorCopy(error, ON_MAC);
  return detailOf(copy, translatedCopy(copy, t), error, t);
}

export function failureCardNotice(error: TurnErrorFacts, t: TFunc) {
  const copy = turnErrorCopy(error, ON_MAC);
  const text = translatedCopy(copy, t);
  return {
    kind: copy.kind,
    actions: copy.actions,
    vars: text.vars,
    title: text.title,
    why: text.why,
    detail: detailOf(copy, text, error, t),
  };
}

export const CardFailureContext = createContext<string | null>(null);

export function TurnFailureCard({
  error,
  runId,
  onRetry,
  retrying = false,
  onDismiss,
}: {
  error: TurnErrorFacts;
  runId: string | null;
  onRetry?: (() => void) | undefined;
  retrying?: boolean;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const notice = failureCardNotice(error, t);
  const actions = notice.actions.filter((action) =>
    action === 'update'
      ? canUpdateDesktop()
      : (action !== 'retry' && action !== 'continue') || onRetry !== undefined,
  );
  return (
    <ComposerNotice
      icon={CircleAlert}
      tone="danger"
      testId="chief-turn-error-card"
      aria-live="assertive"
      titleTestId="chief-turn-error-title"
      whyTestId="chief-turn-error-why"
      data-kind={notice.kind}
      title={notice.title}
      why={notice.why}
      detail={runId === null ? notice.detail : undefined}
      detailTestId="chief-turn-error-raw"
      onDismiss={onDismiss}
      dismissTestId="chief-turn-error-card-dismiss"
      actions={
        <>
          {runId !== null && <RunTraceLink runId={runId} className="h-7" />}
          {actions
            .map((action, n) => {
              const href = actionHref(action, error);
              const label = t(ACTION_LABELS[action], notice.vars);
              const pending = retrying && action === 'retry';
              const variant = n === 0 ? ('primary' as const) : ('secondary' as const);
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
        </>
      }
    />
  );
}

export function QueueWaitCard({ wait, onDismiss }: { wait: QueueWait; onDismiss: () => void }) {
  const { t } = useI18n();
  const computer = wait.kind === 'no-computer';
  const title = computer
    ? t('Coordinator 的电脑尚未就绪')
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
