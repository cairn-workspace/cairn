import type { ModelSource, ThinkingLevel, TopModel } from '@cairn/shared';
import { cn } from 'cn';
import { Download, Plus, X } from 'lucide-react';
import type { ComponentType, SVGProps } from 'react';
import { toModelOptions } from '../api/mappers.js';
import { FilterPicker } from '../components/filter-picker.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { modelMarkFor } from '../components/model-identity.js';
import { modelGroupKey, modelGroupName } from '../components/model-select-core.js';
import {
  SortableGripButton,
  type SortableItemBind,
  SortableList,
} from '../components/providers/provider-panel.js';
import { SETTINGS_ROW_CLS, SettingsCard, SettingsSection } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import type { ModelOption } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { FREQUENT_MODELS_ANCHOR } from './hrefs.js';
import { hasThinkingLevelChoices, ThinkingLevelSelect } from './thinking-level-select.js';

export interface ImportableProviderGroup {
  key: string;
  label: string;
  runtime: string;
  provider: string;
  models: ModelOption[];
}

export type FrequentModelsChangeMeta =
  | 'reorder'
  | {
      kind: 'import';
      added: TopModel[];
      providerLabel?: string;
    };

const IMPORT_ALL_VALUE = '__import_all__';

export function vendorMark({
  runtime,
  modelId,
  provider,
}: {
  runtime: string;
  modelId: string;
  provider?: string;
}): ComponentType<SVGProps<SVGSVGElement>> {
  return modelMarkFor({ runtime, modelId, provider });
}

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

export function importableProviderGroups(
  addable: readonly ModelOption[],
): ImportableProviderGroup[] {
  const groups = new Map<string, ImportableProviderGroup>();
  for (const option of addable) {
    const key = modelGroupKey(option);
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.models.push(option);
    } else {
      groups.set(key, {
        key,
        label: modelGroupName(option),
        runtime: option.runtime,
        provider: option.provider,
        models: [option],
      });
    }
  }
  return [...groups.values()].filter((group) => group.models.length > 0);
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

function FrequentModelRow({
  model,
  option,
  reserveThinkingSlot,
  bind,
  onLevel,
  onRemove,
}: {
  model: TopModel;
  option: ModelOption | undefined;
  reserveThinkingSlot: boolean;
  bind?: SortableItemBind;
  onLevel: (level: ThinkingLevel | null) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const name = option?.modelName ?? model.modelId;
  const Vendor = vendorMark({ runtime: option?.runtime ?? model.provider, modelId: model.modelId });
  const hasThinking =
    option !== undefined && hasThinkingLevelChoices(option.thinkingLevels, option.thinkingDefault);
  return (
    <div
      ref={bind?.rowRef}
      style={bind?.style}
      {...bind?.rowListeners}
      data-testid="frequent-model-row"
      data-model-key={`${model.provider}/${model.modelId}`}
      data-unavailable={option === undefined ? '' : undefined}
      data-dragging={bind?.dragging ? 'true' : undefined}
      className={cn(
        SETTINGS_ROW_CLS,
        'group/row relative flex-nowrap py-2 max-sm:gap-2',
        bind !== undefined && 'pl-2.5',
        bind?.dragging && 'z-10 cursor-grabbing bg-popover shadow-(--popover-edge)',
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3 max-sm:gap-2">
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
          <Vendor aria-hidden className="size-4 flex-none text-foreground" />
        </span>
        <span className="flex min-w-0 flex-col">
          <span
            className={cn(
              'truncate text-ui',
              option === undefined ? 'text-content-secondary' : 'text-foreground',
            )}
          >
            {name}
          </span>
          <span className="truncate text-ui text-content-secondary">
            {option === undefined ? t('不可用') : modelGroupName(option)}
          </span>
        </span>
      </span>
      <span className="flex flex-none items-center gap-1">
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
        <IconTooltip
          label={t('删除 {model}', { model: name })}
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              className="flex-none text-content-secondary pointer-coarse:size-11"
              onClick={onRemove}
            />
          }
        >
          <X aria-hidden />
        </IconTooltip>
      </span>
    </div>
  );
}

export function FrequentModelsCard({
  models,
  options,
  importOptions = options,
  onChange,
}: {
  models: TopModel[];
  options: ModelOption[];
  importOptions?: ModelOption[];
  onChange: (next: TopModel[], meta?: FrequentModelsChangeMeta) => void;
}) {
  const { t } = useI18n();
  const addable = addableModelOptions(models, importOptions);
  const providerGroups = importableProviderGroups(addable);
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
        <div className="flex flex-wrap items-center justify-end gap-2">
          {providerGroups.length > 0 && (
            <FilterPicker
              options={[
                {
                  value: IMPORT_ALL_VALUE,
                  label: t('导入全部可用模型'),
                  icon: <Download aria-hidden="true" className="size-4" />,
                  note: t('{count} 个模型', { count: addable.length }),
                  group: IMPORT_ALL_VALUE,
                  groupLabel: '',
                  uncounted: true,
                },
                ...providerGroups.map((group) => {
                  const ProviderMark = modelMarkFor({
                    runtime: group.runtime,
                    provider: group.provider,
                  });
                  return {
                    value: group.key,
                    label: group.label,
                    icon: <ProviderMark aria-hidden="true" className="size-4" />,
                    note: t('{count} 个模型', { count: group.models.length }),
                    group: 'providers',
                    groupLabel: t('服务商'),
                    keywords: `${group.provider} ${group.runtime} ${group.models
                      .map((m) => `${m.modelName} ${m.modelId}`)
                      .join(' ')}`,
                  };
                }),
              ]}
              value={null}
              onPick={(key) => {
                if (key === IMPORT_ALL_VALUE) {
                  importTargets(addable);
                  return;
                }
                const group = providerGroups.find((item) => item.key === key);
                if (group !== undefined) {
                  importTargets(group.models, group.label);
                }
              }}
              label={t('按服务商导入')}
              placeholder={t('搜索服务商…')}
              noun={t('服务商')}
              countLabel={(count) => t('{count} 个服务商', { count })}
              align="end"
              trigger={<Button variant="ghost" size="sm" />}
              triggerTestId="frequent-models-import"
              popupTestId="frequent-models-import-menu"
              triggerContent={
                <>
                  <Download aria-hidden />
                  {t('按服务商导入')}
                </>
              }
              rowClassName="frequent-models-import-row"
            />
          )}
          <FilterPicker
            options={addable.map((o) => {
              const OptionVendor = vendorMark(o);
              return {
                value: frequentKey(o),
                label: o.modelName,
                icon: <OptionVendor aria-hidden="true" className="size-4" />,
                detail: modelGroupName(o),
                group: modelGroupKey(o),
                groupLabel: modelGroupName(o),
                keywords: `${o.modelId} ${o.runtime}`,
              };
            })}
            value={null}
            onPick={(key) => {
              const o = addable.find((row) => frequentKey(row) === key);
              if (o !== undefined) {
                onChange([
                  ...models,
                  { provider: o.provider, modelId: o.modelId, thinkingLevel: null },
                ]);
              }
            }}
            disabled={addable.length === 0}
            label={t('添加模型')}
            placeholder={t('搜索模型或服务商')}
            noun={t('模型')}
            countLabel={(count) => t('{count} 个模型', { count })}
            align="end"
            trigger={<Button variant="secondary" size="sm" />}
            triggerTestId="frequent-models-add"
            triggerContent={
              <>
                <Plus aria-hidden />
                {t('添加模型')}
              </>
            }
            rowClassName="frequent-models-add-row"
          />
        </div>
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
            models.map((model, index) => (
              <FrequentModelRow
                key={frequentKey(model)}
                model={model}
                option={optionOf(model, options)}
                reserveThinkingSlot={reserveThinkingSlot}
                onLevel={(thinkingLevel) =>
                  onChange(models.map((m, i) => (i === index ? { ...m, thinkingLevel } : m)))
                }
                onRemove={() => onChange(models.filter((_, i) => i !== index))}
              />
            ))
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
                return (
                  <FrequentModelRow
                    model={model}
                    option={optionOf(model, options)}
                    reserveThinkingSlot={reserveThinkingSlot}
                    bind={bind}
                    onLevel={(thinkingLevel) =>
                      onChange(
                        models.map((m) => (frequentKey(m) === key ? { ...m, thinkingLevel } : m)),
                      )
                    }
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
