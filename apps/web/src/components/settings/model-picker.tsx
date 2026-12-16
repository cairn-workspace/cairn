import type { RouteUse, RoutingRuleRecord } from '@cairn/shared';
import { ROUTE_USE_LABELS } from '../../api/model-routing.js';
import type { ModelOption } from '../../fixtures/records.js';
import { useI18n } from '../../i18n/provider.js';
import { FilterPicker } from '../filter-picker.js';
import { modelMarkFor } from '../model-identity.js';
import { modelGroupKey, modelGroupName } from '../model-select-core.js';

export type RuleModel = Pick<RoutingRuleRecord, 'provider' | 'modelId'>;

export const modelKey = (option: Pick<ModelOption, 'provider' | 'modelId'>) =>
  JSON.stringify([option.provider, option.modelId]);

export const FOLLOW_DEFAULT = 'follow-default';

export function unavailableModelNote(
  provider: string | null | undefined,
  unavailable: string,
): string {
  return provider == null || provider === '' ? unavailable : `${provider} · ${unavailable}`;
}

export function currentOption(rule: RuleModel | null, options: readonly ModelOption[]) {
  if (rule === null) return undefined;
  if (rule.provider === 'pi') {
    return options.find((o) => o.runtime === 'pi' && o.modelId === rule.modelId);
  }
  return options.find((o) => o.provider === rule.provider && o.modelId === rule.modelId);
}

export function ModelPicker({
  use,
  rule,
  options,
  onPick,
  trigger,
  triggerClassName,
  followDefault,
  pickerLabel,
  disabled = false,
}: {
  use: RouteUse;
  rule: RuleModel | null;
  options: ModelOption[];
  onPick: (option: ModelOption) => void;
  trigger?: { label: string; className: string };
  triggerClassName?: string;
  followDefault?: { label: string; detail: string | null; onPick: () => void };
  pickerLabel?: string;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const picked = currentOption(rule, options);
  const shownId = picked?.modelId ?? rule?.modelId ?? '';
  const Vendor = modelMarkFor({
    runtime: picked?.runtime ?? rule?.provider ?? '',
    modelId: shownId,
  });
  const byKey = new Map(options.map((o) => [modelKey(o), o]));
  const rows = [...byKey.values()];
  return (
    <FilterPicker
      disabled={disabled}
      options={[
        ...(followDefault === undefined
          ? []
          : [
              {
                value: FOLLOW_DEFAULT,
                label: followDefault.label,
                group: FOLLOW_DEFAULT,
                uncounted: true,
                groupLabel: '',
              },
            ]),
        ...rows.map((o) => {
          const OptionMark = modelMarkFor(o);
          return {
            value: modelKey(o),
            label:
              o.liveness === 'dead'
                ? t('{model}（已下架）', { model: o.modelName })
                : o.updateRequired !== undefined
                  ? t('{model}（需要更新 Cairn）', { model: o.modelName })
                  : o.modelName,
            icon: <OptionMark aria-hidden="true" className="size-4" />,
            detail: modelGroupName(o),
            group: modelGroupKey(o),
            groupLabel: modelGroupName(o),
            disabled: o.liveness === 'dead' || o.updateRequired !== undefined,
            keywords: `${o.modelId} ${o.runtime}`,
          };
        }),
      ]}
      value={
        picked !== undefined
          ? modelKey(picked)
          : followDefault !== undefined && rule === null
            ? FOLLOW_DEFAULT
            : null
      }
      onPick={(key) => {
        if (key === FOLLOW_DEFAULT) {
          followDefault?.onPick();
          return;
        }
        const option = byKey.get(key);
        if (option !== undefined) onPick(option);
      }}
      label={
        pickerLabel ??
        (trigger === undefined
          ? t('{use} 的模型', { use: t(ROUTE_USE_LABELS[use]) })
          : t('{label}（{use} 的模型）', {
              label: trigger.label,
              use: t(ROUTE_USE_LABELS[use]),
            }))
      }
      placeholder={t('搜索模型或服务商')}
      noun={t('模型')}
      countLabel={(count) => t('{count} 个模型', { count })}
      align="end"
      triggerClassName={
        triggerClassName ??
        trigger?.className ??
        'routing-rule-model-select w-auto max-w-104 min-w-0 border-transparent bg-transparent shadow-none hover:bg-muted dark:bg-transparent dark:hover:bg-muted max-sm:h-7 max-sm:max-w-full max-sm:text-ui'
      }
      triggerContent={
        trigger !== undefined ? (
          trigger.label
        ) : followDefault !== undefined && rule === null ? (
          <>
            <span className="min-w-0 truncate">{followDefault.label}</span>
            {followDefault.detail !== null && (
              <span className="min-w-0 truncate text-ui text-content-secondary">
                {followDefault.detail}
              </span>
            )}
          </>
        ) : shownId === '' ? (
          t('未设置模型')
        ) : (
          <>
            <Vendor aria-hidden className="size-4 flex-none" />
            <span className="max-w-full min-w-0 truncate">
              {picked?.modelName ??
                options.find((o) => o.modelId === shownId)?.modelName ??
                shownId}
            </span>
            {picked === undefined ? (
              <span className="min-w-0 truncate text-content-secondary">
                {unavailableModelNote(rule?.provider, t('不可用'))}
              </span>
            ) : (
              <span className="min-w-0 truncate text-ui text-content-secondary">
                {modelGroupName(picked)}
              </span>
            )}
          </>
        )
      }
      popupClassName="routing-rule-model-menu"
      rowClassName="routing-rule-model-row"
    />
  );
}
