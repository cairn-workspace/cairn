import { Clock, WifiOff } from 'lucide-react';
import { useNavigate } from 'react-router';
import { ModelChoices } from '../board/model-choice-chips.js';
import { formatRetryWhen } from '../board/retry-copy.js';
import { COMPOSER_NOTICE_ACTION_CLS, ComposerNotice } from '../components/chat/composer-notice.js';
import { Button } from '../components/ui/button.js';
import type { ChiefContent } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { settingsHref } from '../settings/settings-href.js';

function outageWhy(
  outage: NonNullable<ChiefContent['outage']>,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const model = outage.model;
  switch (outage.reason) {
    case 'quota':
      return model == null
        ? t('Coordinator 用的模型额度已用完')
        : t('Coordinator 用的模型 {model} 额度已用完', { model });
    case 'paused':
      return model == null
        ? t('Coordinator 当前账号额度已用完，其余账号已暂停自动切换')
        : t('Coordinator 用的模型 {model} 在当前账号上额度已用完，其余账号已暂停自动切换', {
            model,
          });
    case 'capacity':
      return model == null
        ? t('Coordinator 用的模型暂时过载')
        : t('Coordinator 用的模型 {model} 暂时过载', { model });
    case 'subscription':
      return model == null
        ? t('Coordinator 使用的订阅已过期或未授权')
        : t('Coordinator 用的模型 {model} 订阅已过期或未授权', { model });
    case 'runner-offline':
      return t('运行 Coordinator 的执行机当前离线');
  }
}

function AccountsSettingsButton() {
  const { t } = useI18n();
  const navigate = useNavigate();
  return (
    <Button
      variant="secondary"
      size="sm"
      aria-label={t('去账号设置恢复自动切换')}
      className={COMPOSER_NOTICE_ACTION_CLS}
      data-testid="chief-outage-accounts"
      onClick={() => navigate(settingsHref('machines'))}
    >
      {t('去账号设置')}
    </Button>
  );
}

export function ChiefOutageBanner({
  outage,
  thread = null,
  onSettings,
  className,
}: {
  outage: NonNullable<ChiefContent['outage']>;
  thread?: { teamId: string; threadId: string } | null;
  onSettings?: (() => void) | undefined;
  className?: string | undefined;
}) {
  const { t } = useI18n();
  const waitsForRecovery = outage.reason === 'subscription' || outage.reason === 'runner-offline';
  const time = outage.retryAt != null ? formatRetryWhen(outage.retryAt) : null;
  const when = waitsForRecovery
    ? t('恢复后自动继续')
    : time !== null
      ? t('{time} 自动再试', { time })
      : t('恢复时间还不确定');
  const whenLong = waitsForRecovery
    ? t('恢复后会自动继续')
    : time !== null
      ? t('{time} 会自动再试', { time })
      : t('恢复时间还不确定');
  const settings = onSettings != null && (
    <Button
      variant="secondary"
      size="sm"
      aria-label={t('给 Coordinator 换模型')}
      className={COMPOSER_NOTICE_ACTION_CLS}
      onClick={onSettings}
    >
      {t('换模型')}
    </Button>
  );
  return (
    <ComposerNotice
      icon={Clock}
      tone="waiting"
      testId="chief-outage"
      className={className}
      title={`${t('Coordinator 暂时不可用')} · ${when}`}
      why={t('{why}，{when}。任务照常运行；你的消息已保存，恢复后按顺序处理。', {
        why: outageWhy(outage, t),
        when: whenLong,
      })}
      actions={
        outage.reason === 'paused' ? (
          <AccountsSettingsButton />
        ) : thread !== null && outage.reason !== 'runner-offline' ? (
          <ModelChoices
            scope={{ kind: 'chief', ...thread }}
            stopKey={`${outage.reason}|${outage.retryAt ?? ''}`}
            variant="secondary"
            className={COMPOSER_NOTICE_ACTION_CLS}
            fallback={settings}
          />
        ) : (
          settings
        )
      }
    />
  );
}

export function ChiefConnectionBanner({ onRetry }: { onRetry?: (() => void) | undefined } = {}) {
  const { t } = useI18n();
  return (
    <ComposerNotice
      icon={WifiOff}
      tone="waiting"
      testId="connection-lost"
      title={t('无法连接服务器')}
      why={t('正在自动重试，恢复连接后会发出未发送的消息。')}
      actions={
        onRetry !== undefined ? (
          <Button
            variant="secondary"
            size="sm"
            className={COMPOSER_NOTICE_ACTION_CLS}
            data-testid="connection-retry"
            onClick={onRetry}
          >
            {t('立即重试')}
          </Button>
        ) : undefined
      }
    />
  );
}
