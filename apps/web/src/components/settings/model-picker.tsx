import type { ModelRef, RouteUse, RoutingRuleRecord } from '@cairn/shared';
import { cn } from 'cn';
import { ROUTE_USE_LABELS } from '../../api/model-routing.js';
import type { ModelOption } from '../../fixtures/records.js';
import { useI18n } from '../../i18n/provider.js';
import { PICKER_TRIGGER_CLS, PICKER_TRIGGER_GHOST_CLS } from '../filter-picker.js';
import { ModelBrowser } from '../model-browser.js';
import { staleRowState } from '../model-browser-data.js';
import { ModelIdentity, modelFamilyOf, SubscriptionMark } from '../model-identity.js';
import { ModelPickerPopup } from '../model-picker-popup.js';
import { DOUBAO_PROVIDER, modelGroupName } from '../model-select-core.js';

export type RuleModel = Pick<RoutingRuleRecord, 'provider' | 'modelId'>;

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
  pinned,
  onPick,
  trigger,
  triggerClassName,
  followDefault,
  pickerLabel,
  disabled = false,
  variant = 'tonal',
}: {
  use: RouteUse;
  rule: RuleModel | null;
  options: ModelOption[];
  pinned?: readonly ModelRef[];
  onPick: (option: ModelOption) => void;
  trigger?: { label: string; className: string };
  triggerClassName?: string;
  followDefault?: { label: string; detail: string | null; onPick: () => void };
  pickerLabel?: string;
  disabled?: boolean;
  variant?: 'tonal' | 'ghost';
}) {
  const { t } = useI18n();
  const picked = currentOption(rule, options);
  const shownId = picked?.modelId ?? rule?.modelId ?? '';
  const label =
    pickerLabel ??
    (trigger === undefined
      ? t('{use} 的模型', { use: t(ROUTE_USE_LABELS[use]) })
      : t('{label}（{use} 的模型）', {
          label: trigger.label,
          use: t(ROUTE_USE_LABELS[use]),
        }));
  const content =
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
        <ModelIdentity
          model={{ modelId: shownId, provider: picked?.provider ?? rule?.provider ?? null }}
          options={options}
          className="max-w-full"
        />
        {picked === undefined ? (
          <span className="min-w-0 truncate text-content-secondary">
            {unavailableModelNote(rule?.provider, t('不可用'))}
          </span>
        ) : picked.provider === DOUBAO_PROVIDER && modelFamilyOf(picked) !== 'doubao' ? (
          <span className="inline-flex min-w-0 items-center gap-1 text-ui text-content-secondary">
            <SubscriptionMark model={picked} />
            <span className="truncate">{modelGroupName(picked)}</span>
          </span>
        ) : (
          <span className="min-w-0 truncate text-ui text-content-secondary">
            {modelGroupName(picked)}
          </span>
        )}
      </>
    );
  return (
    <ModelPickerPopup
      popupTestId="routing-model-picker"
      popupClassName="routing-rule-model-menu"
      trigger={{
        label,
        content,
        disabled,
        className: cn(
          variant === 'ghost' ? PICKER_TRIGGER_GHOST_CLS : PICKER_TRIGGER_CLS,
          triggerClassName ??
            trigger?.className ??
            'routing-rule-model-select w-auto max-w-104 min-w-0 max-sm:max-w-full',
        ),
      }}
    >
      {({ nav, sheet, close }) => (
        <ModelBrowser
          catalog={{
            options,
            ...(pinned === undefined ? {} : { pinned }),
            current: picked ?? null,
            rowState: staleRowState(t),
          }}
          nav={nav}
          sheet={sheet}
          label={label}
          {...(followDefault === undefined
            ? {}
            : {
                head: {
                  label: followDefault.label,
                  detail: followDefault.detail,
                  selected: rule === null,
                  onPick: () => {
                    followDefault.onPick();
                    close();
                  },
                  testId: 'model-follow',
                },
              })}
          onPick={(option) => {
            onPick(option);
            close();
          }}
        />
      )}
    </ModelPickerPopup>
  );
}
