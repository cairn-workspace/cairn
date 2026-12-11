import { KeyRound } from 'lucide-react';
import { Link } from 'react-router';
import { COMPOSER_NOTICE_ACTION_CLS, ComposerNotice } from '../components/chat/composer-notice.js';
import { withCodeSpans } from '../components/notice-banner.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { settingsHref } from '../settings/settings-href.js';

export interface SubscriptionLoginWarning<Kind extends string = 'expired' | 'expiring'> {
  key: string;
  kind: Kind;
  text: string;
}

// A sign-in reaches the conversation only when work routed to its provider cannot run: the provider takes some work and
// none of its subscriptions can. An expiring or unrouted subscription shows its state on its row in settings instead.
export function blockedRoutedWarnings<W extends SubscriptionLoginWarning<string>>(
  warnings: readonly W[],
  subscriptions: readonly { id: string; enabled?: boolean | undefined }[],
  routed: boolean,
): W[] {
  if (!routed) return [];
  const blocked = warnings.filter((warning) => warning.kind !== 'expiring');
  const blockedIds = new Set(blocked.map((warning) => warning.key));
  const usable = subscriptions.some(
    (subscription) => subscription.enabled !== false && !blockedIds.has(subscription.id),
  );
  return usable ? [] : blocked;
}

export function expiryWarningKind(expiresAt: number | null, now: number): 'expired' | 'expiring' {
  return expiresAt !== null && expiresAt <= now ? 'expired' : 'expiring';
}

export function expiryLoginBannerSummary(
  warnings: readonly SubscriptionLoginWarning<'expired' | 'expiring'>[],
  provider: 'Claude' | 'Devin',
  t: TFunc,
): { title: string; body: string } {
  const expired = warnings.filter((warning) => warning.kind === 'expired').length;
  const expiring = warnings.length - expired;
  const title =
    expiring === 0
      ? provider === 'Claude'
        ? t('{count} 处 Claude 登录已过期', { count: expired })
        : t('{count} 处 Devin 登录已过期', { count: expired })
      : expired === 0
        ? provider === 'Claude'
          ? t('{count} 处 Claude 登录即将过期', { count: expiring })
          : t('{count} 处 Devin 登录即将过期', { count: expiring })
        : t('{expired} 处已过期，{expiring} 处即将过期', { expired, expiring });
  return {
    title,
    body:
      expired === 0
        ? t('到期前换上新的 token，任务才不会中断。')
        : t('换上新的 token 之前，这些订阅不会接新任务。'),
  };
}

export function SubscriptionLoginBanner<Kind extends string>({
  testIdPrefix,
  warnings,
  singleTitle,
  summary,
  onSignInAgain,
}: {
  testIdPrefix: string;
  warnings: readonly SubscriptionLoginWarning<Kind>[];
  singleTitle: string;
  summary: (warnings: readonly SubscriptionLoginWarning<Kind>[]) => { title: string; body: string };
  onSignInAgain?: () => void;
}) {
  const { t } = useI18n();
  const [only] = warnings;
  if (only === undefined) return null;
  const actions = (
    <>
      {onSignInAgain !== undefined && (
        <Button
          variant="primary"
          size="sm"
          className={COMPOSER_NOTICE_ACTION_CLS}
          data-testid={`${testIdPrefix}-login-relogin`}
          onClick={onSignInAgain}
        >
          {t('重新登录')}
        </Button>
      )}
      <Button
        variant="secondary"
        size="sm"
        className={COMPOSER_NOTICE_ACTION_CLS}
        render={<Link to={settingsHref('routing')} />}
      >
        {t('查看')}
      </Button>
    </>
  );
  const single = warnings.length === 1;
  const { title, body } = single ? { title: singleTitle, body: only.text } : summary(warnings);
  return (
    <ComposerNotice
      testId={`${testIdPrefix}-login-banner`}
      tone="waiting"
      icon={KeyRound}
      title={title}
      why={
        <span
          data-testid={single ? `${testIdPrefix}-login-warning` : `${testIdPrefix}-login-summary`}
          data-login={single ? only.kind : undefined}
        >
          {single ? withCodeSpans(body) : body}
        </span>
      }
      actions={actions}
    />
  );
}
