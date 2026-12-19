import {
  PROVIDER_OAUTH_PRESET_IDS,
  type ProviderFailure,
  type ProviderRecord,
  type RoutingConnection,
} from '@cairn/shared';
import type { ProviderTone } from '../components/providers/provider-panel.js';
import type { TFunc } from '../i18n/translate.js';
import { selectRowChecks, type TeamProviderChecks } from './provider-check-state.js';
import { FAILURE_SHORT } from './provider-editors.js';

interface SubscriptionStatusView {
  tone: ProviderTone;
  label: string | null;
  attention: string | null;
}

const PROVIDER_WIDE_FAILURES: readonly (ProviderFailure | null)[] = ['auth', 'network', null];

export function teamProviderStatusView(
  record: ProviderRecord,
  connections: readonly RoutingConnection[],
  checks: TeamProviderChecks | undefined,
  t: TFunc,
): SubscriptionStatusView {
  const matching = selectRowChecks(checks, record.configurationFingerprint);
  const results = record.models.flatMap((model) => matching?.[model.id] ?? []);
  const result = results.find((result) => result.status === 'failed');
  const oauth = (PROVIDER_OAUTH_PRESET_IDS as readonly string[]).includes(record.providerId);
  if (result?.status === 'failed') {
    const label =
      result.failure === 'auth' && oauth
        ? t('未登录')
        : result.failure === null
          ? t('无法连接服务商')
          : t(FAILURE_SHORT[result.failure]);
    return {
      tone: 'fail',
      label,
      attention: PROVIDER_WIDE_FAILURES.includes(result.failure) ? label : null,
    };
  }
  if (results.some((result) => result.status === 'ok')) {
    return { tone: 'ok', label: null, attention: null };
  }
  const owned = connections.filter((connection) => connection.id === record.id);
  if (
    (record.authHeader || oauth) &&
    owned.length > 0 &&
    owned.every((connection) => !connection.available)
  ) {
    const label = oauth ? t('未登录') : t('填写 API key');
    return { tone: 'warn', label, attention: label };
  }
  return { tone: 'off', label: t('未检查'), attention: null };
}
