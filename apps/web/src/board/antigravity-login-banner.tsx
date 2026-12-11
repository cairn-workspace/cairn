import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  antigravitySubscriptionLoginWarning,
  antigravitySubscriptionSignedOutWarning,
} from '../antigravity-login-warning.js';
import { useAntigravitySubscriptions } from '../api/antigravity-subscriptions.js';
import { MODEL_ROUTING_KEY } from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettings } from '../api/routing-settings.js';
import { coordinatorProviderOf, routedProviders } from '../coordinator-provider.js';
import { isDesktopShell } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { AntigravityReloginDialog } from '../resources/antigravity-subscriptions.js';
import {
  blockedRoutedWarnings,
  expiryWarningKind,
  SubscriptionLoginBanner,
  type SubscriptionLoginWarning,
} from './subscription-login-banner.js';

export type AntigravityLoginWarning = SubscriptionLoginWarning<
  'expired' | 'expiring' | 'signed-out'
> & {
  subscriptionId: string;
  label: string;
  attachInPlace: boolean;
};

export function useAntigravityLoginWarnings(now: number): AntigravityLoginWarning[] {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const subscriptions = useAntigravitySubscriptions(teamId, live);
  const routing = useRoutingSettings(teamId, live).data;
  const coordinatorUsesIt = coordinatorProviderOf(routing) === 'antigravity';
  const listed = subscriptions.data ?? [];
  const warnings = listed.flatMap((subscription): AntigravityLoginWarning[] => {
    const target = {
      subscriptionId: subscription.id,
      label: subscription.label,
      attachInPlace: subscription.hasToken === false,
    };
    const expiringText = antigravitySubscriptionLoginWarning(
      subscription,
      now,
      t,
      coordinatorUsesIt,
    );
    if (expiringText !== null) {
      return [
        {
          key: subscription.id,
          kind: expiryWarningKind(subscription.expiresAt, now),
          text: expiringText,
          ...target,
        },
      ];
    }
    const signedOutText = antigravitySubscriptionSignedOutWarning(
      subscription,
      t,
      coordinatorUsesIt,
    );
    return signedOutText === null
      ? []
      : [{ key: subscription.id, kind: 'signed-out' as const, text: signedOutText, ...target }];
  });
  return blockedRoutedWarnings(warnings, listed, routedProviders(routing).has('antigravity'));
}

export function AntigravityLoginBanner({
  warnings,
}: {
  warnings: readonly AntigravityLoginWarning[];
}) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const client = useQueryClient();
  const [reloginOpen, setReloginOpen] = useState(false);

  const primary =
    warnings.find((warning) => warning.kind === 'expired' || warning.kind === 'signed-out') ??
    warnings[0];

  const finishRelogin = () => {
    setReloginOpen(false);
    void client.invalidateQueries({ queryKey: ['antigravity-subscriptions', teamId] });
    void client.invalidateQueries({ queryKey: ['model-sources', teamId] });
    void client.invalidateQueries({ queryKey: [MODEL_ROUTING_KEY, teamId] });
  };

  const canOpenRelogin =
    (typeof window === 'undefined' || isDesktopShell()) && primary !== undefined;

  return (
    <>
      <SubscriptionLoginBanner
        testIdPrefix="antigravity"
        warnings={warnings}
        singleTitle={t('Antigravity 登录需要处理')}
        onSignInAgain={canOpenRelogin ? () => setReloginOpen(true) : undefined}
        summary={(items) => {
          const expired = items.filter((warning) => warning.kind === 'expired').length;
          const signedOut = items.filter((warning) => warning.kind === 'signed-out').length;
          const expiring = items.length - expired - signedOut;
          return {
            title:
              expiring === 0 && signedOut === 0
                ? t('{count} 处 Antigravity 登录已过期', { count: expired })
                : expired === 0 && signedOut === 0
                  ? t('{count} 处 Antigravity 登录即将过期', { count: expiring })
                  : [
                      expired === 0 ? null : t('{count} 处已过期', { count: expired }),
                      signedOut === 0 ? null : t('{count} 处登录失效', { count: signedOut }),
                      expiring === 0 ? null : t('{count} 处即将过期', { count: expiring }),
                    ]
                      .filter((part): part is string => part !== null)
                      .join('，'),
            body:
              expired === 0 && signedOut === 0
                ? t('到期前更新登录或 API key，任务才不会中断。')
                : t('更新登录或 API key 之前，这些订阅不会接收新任务。'),
          };
        }}
      />
      {reloginOpen && primary !== undefined && (
        <AntigravityReloginDialog
          teamId={teamId}
          target={{
            id: primary.subscriptionId,
            label: primary.label,
            attachInPlace: primary.attachInPlace,
          }}
          onSignedIn={() => finishRelogin()}
          onClose={() => setReloginOpen(false)}
        />
      )}
    </>
  );
}
