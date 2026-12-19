import type { ModelSource, ProviderRecord, ThinkingLevel, TopModel } from '@cairn/shared';
import { cn } from 'cn';
import { Plus, TriangleAlert, X } from 'lucide-react';
import { toModelOptions } from '../api/mappers.js';
import { suggestAvailableModel } from '../api/model-routing.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { ModelBrowser } from '../components/model-browser.js';
import { staleRowState } from '../components/model-browser-data.js';
import { ModelIdentity, SubscriptionMark } from '../components/model-identity.js';
import { modelNameFor } from '../components/model-name.js';
import { ModelPickerPopup } from '../components/model-picker-popup.js';
import { modelGroupName } from '../components/model-select-core.js';
import {
  SortableGripButton,
  type SortableItemBind,
  SortableList,
} from '../components/providers/provider-panel.js';
import { SETTINGS_ROW_CLS, SettingsCard, SettingsSection } from '../components/settings-list.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import type { ModelOption } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { FREQUENT_MODELS_ANCHOR } from './hrefs.js';
import { hasThinkingLevelChoices, ThinkingLevelSelect } from './thinking-level-select.js';

export type FrequentModelsChangeMeta =
  | 'reorder'
  | {
      kind: 'import';
      added: TopModel[];
      providerLabel?: string;
    };

const frequentKey = (model: Pick<TopModel, 'provider' | 'modelId'>) =>
  JSON.stringify([model.provider, model.modelId]);

function isAlreadyListed(
  option: Pick<ModelOption, 'runtime' | 'provider' | 'modelId'>,
  listed: ReadonlySet<string>,
  legacyPiModelIds: ReadonlySet<string>,
): boolean {
  return (
    listed.has(frequentKey(option)) ||
    (option.runtime === 'pi' && legacyPiModelIds.has(option.modelId))
  );
}

export function isConfiguredModelSource(source: ModelSource): boolean {
  if (source.runnable === false) return false;
  if (source.runnable === true) return true;
  if (source.installed === false) return false;
  if (source.auth?.state === 'not-logged-in') return false;
  if (source.account?.state === 'signed-out' || source.account?.state === 'expired') {
    return false;
  }
  return true;
}

export function toConfiguredImportOptions(sources: readonly ModelSource[]): ModelOption[] {
  return toModelOptions(sources.filter(isConfiguredModelSource));
}

export function addableModelOptions(
  models: readonly TopModel[],
  options: readonly ModelOption[],
): ModelOption[] {
  const listed = new Set(models.map(frequentKey));
  const legacyPiModelIds = new Set(models.filter((m) => m.provider === 'pi').map((m) => m.modelId));
  return [
    ...new Map(
      options
        .filter(
          (o) =>
            o.liveness !== 'dead' &&
            o.updateRequired === undefined &&
            !isAlreadyListed(o, listed, legacyPiModelIds),
        )
        .map((o) => [frequentKey(o), o]),
    ).values(),
  ];
}

export function mergeImportedModels(
  current: readonly TopModel[],
  imported: readonly ModelOption[],
): { next: TopModel[]; added: TopModel[] } {
  const seen = new Set(current.map(frequentKey));
  const legacyPiModelIds = new Set(
    current.filter((m) => m.provider === 'pi').map((m) => m.modelId),
  );
  const added: TopModel[] = [];
  for (const option of imported) {
    if (option.liveness === 'dead' || option.updateRequired !== undefined) continue;
    if (isAlreadyListed(option, seen, legacyPiModelIds)) continue;
    seen.add(frequentKey(option));
    added.push({ provider: option.provider, modelId: option.modelId, thinkingLevel: null });
  }
  return {
    next: added.length === 0 ? [...current] : [...current, ...added],
    added,
  };
}

export function undoImportedModels(
  current: readonly TopModel[],
  added: readonly TopModel[],
): TopModel[] {
  const addedKeys = new Set(added.map(frequentKey));
  return current.filter((model) => !addedKeys.has(frequentKey(model)));
}

function optionOf(model: TopModel, options: readonly ModelOption[]): ModelOption | undefined {
  return options.find(
    (o) =>
      o.liveness !== 'dead' &&
      o.updateRequired === undefined &&
      (model.provider === 'pi'
        ? o.runtime === 'pi' && o.modelId === model.modelId
        : o.provider === model.provider && o.modelId === model.modelId),
  );
}

function resolveProviderSubtitle(
  model: TopModel,
  option: ModelOption | undefined,
  options: readonly ModelOption[],
  providers?: readonly Pick<ProviderRecord, 'providerId' | 'label'>[],
): string | null {
  if (option !== undefined) {
    const label = modelGroupName(option);
    return label !== '' && label !== 'pi' ? label : null;
  }
  const byProvider = providers?.find((p) => p.providerId === model.provider);
  if (byProvider !== undefined && byProvider.label !== '' && byProvider.label !== 'pi') {
    return byProvider.label;
  }
  if (model.provider === 'pi') {
    const fallback = options.find((o) => o.runtime === 'pi' && o.modelId === model.modelId);
    if (fallback !== undefined) {
      const label = modelGroupName(fallback);
      if (label !== '' && label !== 'pi') return label;
    }
    return null;
  }
  return model.provider !== '' ? model.provider : null;
}

function FrequentModelRow({
  model,
  option,
  reserveThinkingSlot,
  options,
  providers,
  replacement,
  bind,
  isDefault,
  onLevel,
  onReplace,
  onRemove,
}: {
  model: TopModel;
  option: ModelOption | undefined;
  reserveThinkingSlot: boolean;
  options: readonly ModelOption[];
  providers?: readonly Pick<ProviderRecord, 'providerId' | 'label'>[];
  replacement: ModelOption | null;
  bind?: SortableItemBind;
  isDefault: boolean;
  onLevel: (level: ThinkingLevel | null) => void;
  onReplace: () => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const name = modelNameFor({ ...model, catalogName: option?.modelName ?? null });
  const hasThinking =
    option !== undefined && hasThinkingLevelChoices(option.thinkingLevels, option.thinkingDefault);
  const providerSubtitle = resolveProviderSubtitle(model, option, options, providers);
  const unavailable = option === undefined;
  const statusLine = unavailable
    ? providerSubtitle !== null
      ? `${providerSubtitle} · ${t('模型不可用')}`
      : t('模型不可用')
    : providerSubtitle;
  return (
    <div
      ref={bind?.rowRef}
      style={bind?.style}
      {...bind?.rowListeners}
      data-testid="frequent-model-row"
      data-model-key={`${model.provider}/${model.modelId}`}
      data-unavailable={unavailable ? '' : undefined}
      data-dragging={bind?.dragging ? 'true' : undefined}
      className={cn(
        SETTINGS_ROW_CLS,
        'group/row relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 py-2.5 sm:flex sm:flex-row sm:items-center sm:gap-3',
        bind !== undefined && 'pl-2.5',
        unavailable && 'bg-(--tint-wait-soft)',
        bind?.dragging && 'z-10 cursor-grabbing bg-popover shadow-(--popover-edge)',
      )}
    >
      <span className="flex min-w-0 items-center gap-2 sm:flex-1">
        {bind !== undefined && (
          <SortableGripButton
            testId="frequent-model-drag-grip"
            label={t('拖动调整 {model} 优先级', { model: name })}
            dragging={bind.dragging}
            buttonRef={bind.activatorRef}
            activatorProps={bind.activatorProps}
          />
        )}
        <span data-testid="frequent-model-mark" className="flex flex-none items-center">
          <ModelIdentity mark model={model} markClassName="text-foreground" />
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                'truncate text-ui',
                unavailable ? 'text-content-secondary' : 'text-foreground',
              )}
            >
              {name}
            </span>
            {isDefault && (
              <Badge
                variant="outline"
                data-testid="frequent-model-default"
                className="flex-none font-normal"
              >
                {t('默认')}
              </Badge>
            )}
          </span>
          {statusLine !== null && (
            <span
              className={cn(
                'inline-flex min-w-0 items-center gap-1 truncate text-caption',
                unavailable ? 'text-tint-wait-ink' : 'text-content-secondary',
              )}
            >
              {unavailable && (
                <TriangleAlert aria-hidden className="size-3.5 flex-none text-(--waiting-ink)" />
              )}
              <SubscriptionMark model={model} />
              <span className="truncate">{statusLine}</span>
            </span>
          )}
        </span>
      </span>
      <IconTooltip
        label={t('删除 {model}', { model: name })}
        trigger={
          <Button
            variant="ghost"
            size="icon-sm"
            className="flex-none justify-self-end text-content-secondary max-sm:size-11 pointer-coarse:size-11 sm:order-last"
            onClick={onRemove}
          />
        }
      >
        <X aria-hidden />
      </IconTooltip>
      <span className="col-span-2 row-start-2 flex flex-wrap items-center gap-2 pl-8 empty:hidden sm:col-auto sm:row-auto sm:flex-none sm:pl-0">
        {reserveThinkingSlot && (
          <span
            data-slot="frequent-model-thinking-slot"
            className="flex w-36 flex-none items-center justify-end sm:w-40"
          >
            {hasThinking ? (
              <ThinkingLevelSelect
                levels={option.thinkingLevels}
                resolvesTo={option.thinkingDefault}
                value={model.thinkingLevel}
                onChange={onLevel}
                label={t('{model} 的思考强度', { model: name })}
                className="frequent-model-level w-full justify-between max-sm:px-2"
              />
            ) : (
              <span
                aria-hidden="true"
                data-slot="thinking-level-placeholder"
                className="flex h-8 w-full items-center pl-3 text-ui text-content-faint select-none max-sm:h-7 max-sm:pl-2"
              >
                —
              </span>
            )}
          </span>
        )}
        {unavailable && replacement !== null && (
          <Button
            variant="secondary"
            size="sm"
            data-testid="frequent-model-replace"
            className="max-sm:h-11 pointer-coarse:h-11"
            onClick={onReplace}
          >
            {t('一键替换为可用模型')}
          </Button>
        )}
      </span>
    </div>
  );
}

export function FrequentModelsCard({
  models,
  options,
  importOptions = options,
  providers,
  onChange,
}: {
  models: TopModel[];
  options: ModelOption[];
  importOptions?: ModelOption[];
  providers?: readonly Pick<ProviderRecord, 'providerId' | 'label'>[];
  onChange: (next: TopModel[], meta?: FrequentModelsChangeMeta) => void;
}) {
  const { t } = useI18n();
  const replaceAt = (index: number, replacement: ModelOption) => {
    const nextEntry: TopModel = {
      provider: replacement.provider,
      modelId: replacement.modelId,
      thinkingLevel: null,
    };
    const nextKey = frequentKey(nextEntry);
    const deduped = models.flatMap((m, i) => {
      if (i === index) return [nextEntry];
      return frequentKey(m) === nextKey ? [] : [m];
    });
    onChange(deduped);
  };
  const addable = addableModelOptions(models, importOptions);
  const byKey = new Map(models.map((m) => [frequentKey(m), m]));
  const reserveThinkingSlot = models.some((model) => {
    const opt = optionOf(model, options);
    return opt !== undefined && hasThinkingLevelChoices(opt.thinkingLevels, opt.thinkingDefault);
  });
  const importTargets = (selected: readonly ModelOption[], providerLabel?: string) => {
    const { next, added } = mergeImportedModels(models, selected);
    if (added.length === 0) return;
    onChange(next, {
      kind: 'import',
      added,
      ...(providerLabel !== undefined ? { providerLabel } : {}),
    });
  };
  return (
    <SettingsSection
      testId="frequent-models"
      anchor={FREQUENT_MODELS_ANCHOR}
      title={t('常用模型')}
      {...(models.length > 0
        ? {
            info: t('Coordinator 只从这里挑选任务模型；你在聊天里点名其他模型时，它会先加进这里。'),
          }
        : {})}
      action={
        <ModelPickerPopup
          popupTestId="frequent-models-add-picker"
          trigger={{
            label: t('添加模型'),
            content: (
              <>
                <Plus aria-hidden />
                {t('添加模型')}
              </>
            ),
            testId: 'frequent-models-add',
            disabled: addable.length === 0,
            className: 'max-sm:h-11 pointer-coarse:h-11',
            render: <Button variant="secondary" size="sm" />,
          }}
        >
          {({ nav, sheet, close }) => (
            <ModelBrowser
              catalog={{ options: addable, rowState: staleRowState(t) }}
              nav={nav}
              sheet={sheet}
              label={t('添加模型')}
              head={{
                label: t('全部添加'),
                detail: t('{count} 个模型', { count: addable.length }),
                selected: false,
                onPick: () => {
                  importTargets(addable);
                  close();
                },
                testId: 'frequent-models-import-all',
              }}
              providerAction={(provider) => {
                const all = [...provider.shown, ...provider.folded].map((row) => row.option);
                return all.length < 2
                  ? null
                  : {
                      label: t('全部添加（{count} 个）', { count: all.length }),
                      onPick: () => {
                        importTargets(all, provider.label);
                        close();
                      },
                    };
              }}
              onPick={(option) => {
                onChange([
                  ...models,
                  { provider: option.provider, modelId: option.modelId, thinkingLevel: null },
                ]);
                close();
              }}
            />
          )}
        </ModelPickerPopup>
      }
    >
      {models.length === 0 ? (
        <p
          data-testid="frequent-models-empty"
          className="px-1 text-ui text-pretty text-content-secondary"
        >
          {addable.length === 0
            ? t('暂无可添加的模型。')
            : t('暂无常用模型，任务默认使用 Coordinator 的模型。')}
        </p>
      ) : (
        <SettingsCard>
          {models.length === 1 ? (
            models.map((model, index) => {
              const opt = optionOf(model, options);
              const replacement =
                opt === undefined
                  ? suggestAvailableModel(options, {
                      provider: model.provider,
                      modelId: model.modelId,
                    })
                  : null;
              return (
                <FrequentModelRow
                  key={frequentKey(model)}
                  model={model}
                  option={opt}
                  reserveThinkingSlot={reserveThinkingSlot}
                  options={options}
                  {...(providers !== undefined ? { providers } : {})}
                  replacement={replacement}
                  isDefault={index === 0}
                  onLevel={(thinkingLevel) =>
                    onChange(models.map((m, i) => (i === index ? { ...m, thinkingLevel } : m)))
                  }
                  onReplace={() => {
                    if (replacement !== null) replaceAt(index, replacement);
                  }}
                  onRemove={() => onChange(models.filter((_, i) => i !== index))}
                />
              );
            })
          ) : (
            <SortableList
              items={models}
              getId={frequentKey}
              getName={(model) => optionOf(model, options)?.modelName ?? model.modelId}
              onReorder={(keys) => {
                const reordered = keys.flatMap((key) => {
                  const hit = byKey.get(key);
                  return hit === undefined ? [] : [hit];
                });
                onChange(reordered, 'reorder');
              }}
              className="flex flex-col"
              renderItem={(model, bind) => {
                const key = frequentKey(model);
                const index = models.findIndex((m) => frequentKey(m) === key);
                const opt = optionOf(model, options);
                const replacement =
                  opt === undefined
                    ? suggestAvailableModel(options, {
                        provider: model.provider,
                        modelId: model.modelId,
                      })
                    : null;
                return (
                  <FrequentModelRow
                    model={model}
                    option={opt}
                    reserveThinkingSlot={reserveThinkingSlot}
                    options={options}
                    {...(providers !== undefined ? { providers } : {})}
                    replacement={replacement}
                    bind={bind}
                    isDefault={index === 0}
                    onLevel={(thinkingLevel) =>
                      onChange(
                        models.map((m) => (frequentKey(m) === key ? { ...m, thinkingLevel } : m)),
                      )
                    }
                    onReplace={() => {
                      if (index >= 0 && replacement !== null) replaceAt(index, replacement);
                    }}
                    onRemove={() => onChange(models.filter((m) => frequentKey(m) !== key))}
                  />
                );
              }}
            />
          )}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
