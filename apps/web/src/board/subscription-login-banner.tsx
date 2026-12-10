import { KeyRound } from 'lucide-react';
import { Link } from 'react-router';
import { NoticeBanner, withCodeSpans } from '../components/notice-banner.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { settingsHref } from '../settings/settings-href.js';

export interface SubscriptionLoginWarning<Kind extends string = 'expired' | 'expiring'> {
  key: string;
  kind: Kind;
  text: string;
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
  const action = (
    <div className="flex items-center gap-2">
      {onSignInAgain !== undefined && (
        <Button
          variant="primary"
          size="sm"
          className="px-3"
          data-testid={`${testIdPrefix}-login-relogin`}
          onClick={onSignInAgain}
        >
          {t('重新登录')}
        </Button>
      )}
      <Button
        variant="secondary"
        size="sm"
        className="px-3"
        render={<Link to={settingsHref('routing')} />}
      >
        {t('查看')}
      </Button>
    </div>
  );
  if (warnings.length === 1) {
    return (
      <NoticeBanner
        data-testid={`${testIdPrefix}-login-banner`}
        tone="warning"
        icon={KeyRound}
        title={singleTitle}
        body={
          <span data-testid={`${testIdPrefix}-login-warning`} data-login={only.kind}>
            {withCodeSpans(only.text)}
          </span>
        }
        actions={action}
      />
    );
  }
  const { title, body } = summary(warnings);
  return (
    <NoticeBanner
      data-testid={`${testIdPrefix}-login-banner`}
      tone="warning"
      icon={KeyRound}
      title={title}
      body={<span data-testid={`${testIdPrefix}-login-summary`}>{body}</span>}
      actions={action}
    />
  );
}
