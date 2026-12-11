import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  useClaudeSubscriptions,
  useCreateClaudeSubscription,
} from '../api/claude-subscriptions.js';
import { MODEL_ROUTING_KEY } from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettings } from '../api/routing-settings.js';
import { subscriptionLoginWarning } from '../claude-login-warning.js';
import { coordinatorProviderOf, routedProviders } from '../coordinator-provider.js';
import { useI18n } from '../i18n/provider.js';
import { AddClaudeSubscriptionDialog } from '../resources/claude-subscriptions.js';
import {
  blockedRoutedWarnings,
  expiryLoginBannerSummary,
  expiryWarningKind,
  SubscriptionLoginBanner,
  type SubscriptionLoginWarning,
} from './subscription-login-banner.js';

export type ClaudeLoginWarning = SubscriptionLoginWarning<'expired' | 'expiring'> & {
  subscriptionId: string;
  label: string;
};

export function useClaudeLoginWarnings(now: number): ClaudeLoginWarning[] {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const subscriptions = useClaudeSubscriptions(teamId, live);
  const routing = useRoutingSettings(teamId, live).data;
  const coordinatorUsesIt = coordinatorProviderOf(routing) === 'claude-code';
  const listed = subscriptions.data ?? [];
  const warnings = listed.flatMap((connection) => {
    const text = subscriptionLoginWarning(connection, now, t, coordinatorUsesIt);
    return text === null
      ? []
      : [
          {
            key: connection.id,
            kind: expiryWarningKind(connection.expiresAt, now),
            text,
            subscriptionId: connection.id,
            label: connection.label,
          },
        ];
  });
  return blockedRoutedWarnings(warnings, listed, routedProviders(routing).has('claude-code'));
}

export function ClaudeLoginBanner({ warnings }: { warnings: readonly ClaudeLoginWarning[] }) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const client = useQueryClient();
  const createSubscription = useCreateClaudeSubscription(teamId);
  const [reloginOpen, setReloginOpen] = useState(false);

  const primary = warnings.find((warning) => warning.kind === 'expired') ?? warnings[0];

  return (
    <>
      <SubscriptionLoginBanner
        testIdPrefix="claude"
        warnings={warnings}
        singleTitle={t('Claude 登录需要处理')}
        onSignInAgain={primary === undefined ? undefined : () => setReloginOpen(true)}
        summary={(items) => expiryLoginBannerSummary(items, 'Claude', t)}
      />
      {reloginOpen && primary !== undefined && (
        <AddClaudeSubscriptionDialog
          reloginTarget={{ id: primary.subscriptionId, label: primary.label }}
          onClose={() => {
            createSubscription.reset();
            setReloginOpen(false);
          }}
          onCreate={(body) =>
            createSubscription.mutate(body, {
              onSuccess: () => {
                createSubscription.reset();
                setReloginOpen(false);
                void client.invalidateQueries({ queryKey: ['model-sources', teamId] });
                void client.invalidateQueries({ queryKey: [MODEL_ROUTING_KEY, teamId] });
              },
            })
          }
          pending={createSubscription.isPending}
          error={createSubscription.isError}
        />
      )}
    </>
  );
}
