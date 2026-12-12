import {
  type ModelSourceModel,
  PROVIDER_OAUTH_PRESET_IDS,
  type ProviderRecord,
  type RoutingConnection,
} from '@cairn/shared';
import {
  PROVIDER_STATUS,
  type ProviderItem,
  type ProviderTone,
} from '../components/providers/provider-panel.js';
import type { TFunc } from '../i18n/translate.js';
import { selectRowChecks, type TeamProviderChecks } from './provider-check-state.js';
import { FAILURE_SHORT } from './provider-editors.js';

interface SubscriptionStatusView {
  tone: ProviderTone;
  label: string | null;
  reason: string | null;
  statusGlyph?: ProviderItem['statusGlyph'];
}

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
    return {
      tone: 'fail',
      label:
        result.failure === 'auth' && oauth
          ? t('未登录')
          : result.failure === null
            ? t('无法连接服务商')
            : t(FAILURE_SHORT[result.failure]),
      reason: null,
    };
  }
  if (results.some((result) => result.status === 'ok')) {
    return { tone: 'ok', label: null, reason: null };
  }
  const owned = connections.filter((connection) => connection.id === record.id);
  if (
    (record.authHeader || oauth) &&
    owned.length > 0 &&
    owned.every((connection) => !connection.available)
  ) {
    return { tone: 'warn', label: oauth ? t('未登录') : t('填写 API key'), reason: null };
  }
  return { tone: 'off', label: t('未检查'), reason: null };
}

export function providerRowStatus(
  view: SubscriptionStatusView,
  models: readonly ModelSourceModel[],
  t: TFunc,
): Pick<ProviderItem, 'tone' | 'statusLabel' | 'statusGlyph'> {
  const retired = models.filter((model) => model.liveness === 'dead').length;
  const outdated = models.filter((model) => model.updateRequired !== undefined).length;
  const modelLabels = [
    ...(retired === 0 ? [] : [`${t('已下架')} · ${t('{n} 个模型', { n: retired })}`]),
    ...(outdated === 0 ? [] : [t('{n} 个模型需要新版 Cairn', { n: outdated })]),
  ];
  const statusGlyph =
    view.statusGlyph ??
    (view.tone === 'fail'
      ? 'fail'
      : models.length === 0 || modelLabels.length > 0
        ? 'warn'
        : view.tone);
  const emptyWarning =
    models.length === 0 && statusGlyph === 'warn' ? t(PROVIDER_STATUS.warn.label) : null;
  const labels = new Set([view.label, emptyWarning, ...modelLabels].filter(Boolean));
  return {
    tone: PROVIDER_STATUS[statusGlyph].tone,
    statusLabel: [...labels].join(' · ') || t(PROVIDER_STATUS[statusGlyph].label),
    statusGlyph,
  };
}
