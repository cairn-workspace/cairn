import type { ConversationModel, ModelRef, TopModel } from '@cairn/shared';
import { formatRetryWhen } from '../board/retry-copy.js';
import { modelNameFor } from '../components/model-name.js';
import { modelGroupKey, modelGroupName } from '../components/model-select-core.js';
import { modelKey } from '../components/settings/model-picker.js';
import type { ModelOption } from '../fixtures/records.js';
import type { TFunc } from '../i18n/translate.js';

export interface PaneModel {
  key: string;
  option: ModelOption;
  label: string;
  current: boolean;
  disabled: boolean;
  note: string | null;
}

export interface PaneProvider {
  key: string;
  label: string;
  models: PaneModel[];
  holdsCurrent: boolean;
  out: boolean;
  outNote: string | null;
}

export function sameRef(a: ModelRef | null | undefined, option: ModelOption): boolean {
  return a != null && a.provider === option.provider && a.modelId === option.modelId;
}

export function optionOf(
  ref: ModelRef | null | undefined,
  options: readonly ModelOption[],
): ModelOption | undefined {
  return options.find((option) => sameRef(ref, option));
}

export function isOut(model: ConversationModel | null, option: ModelOption): boolean {
  const out = model?.out ?? null;
  if (out == null || out.provider !== option.provider) return false;
  return out.wholeProvider || out.modelId === option.modelId;
}

export function outReason(model: ConversationModel, t: TFunc, now: number): string | null {
  const out = model.out;
  if (out == null) return null;
  const when = out.resumesAt === null ? null : formatRetryWhen(out.resumesAt, now);
  if (out.reason === 'quota') {
    return when === null ? t('额度用完') : t('额度用完 · {time} 恢复', { time: when });
  }
  if (out.reason === 'rate_limit') {
    return when === null ? t('限流中') : t('限流中 · {time} 恢复', { time: when });
  }
  return t('暂时不可用');
}

export function modelNameOf(
  ref: ModelRef | null | undefined,
  options: readonly ModelOption[],
): string | null {
  if (ref == null) return null;
  const name = modelNameFor(ref, options);
  const option = optionOf(ref, options);
  if (option === undefined) return name;
  const twin = options.some(
    (other) => other.modelName === option.modelName && other.provider !== option.provider,
  );
  return twin ? `${name} · ${modelGroupName(option)}` : name;
}

export function providerPanes(input: {
  model: ConversationModel;
  options: readonly ModelOption[];
  favorites: readonly TopModel[];
  t: TFunc;
  now: number;
}): PaneProvider[] {
  const { model, t } = input;
  const unique = [...new Map(input.options.map((o) => [modelKey(o), o])).values()];
  const reason = outReason(model, t, input.now);
  const listed = input.favorites.flatMap((favorite) => {
    const option = unique.find(
      (o) => o.provider === favorite.provider && o.modelId === favorite.modelId,
    );
    return option === undefined ? [] : [option];
  });
  const choice = optionOf(model.choice, unique);
  const shown =
    choice === undefined || listed.some((o) => modelKey(o) === modelKey(choice))
      ? listed
      : [...listed, choice];
  const groups = new Map<string, PaneProvider>();
  for (const option of shown) {
    const key = modelGroupKey(option);
    const group = groups.get(key) ?? {
      key,
      label: modelGroupName(option),
      models: [],
      holdsCurrent: false,
      out: false,
      outNote: null,
    };
    const out = isOut(model, option);
    const stale = option.liveness === 'dead' || option.updateRequired !== undefined;
    const current = sameRef(model.choice, option);
    group.models.push({
      key: modelKey(option),
      option,
      label: option.modelName,
      current,
      disabled: out || stale,
      note: out ? reason : null,
    });
    group.holdsCurrent = group.holdsCurrent || current;
    if (out && model.out?.wholeProvider === true) {
      group.out = true;
      group.outNote = reason;
    }
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function chosenRef(option: ModelOption, favorites: readonly TopModel[]): TopModel {
  const favorite = favorites.find(
    (f) => f.provider === option.provider && f.modelId === option.modelId,
  );
  return {
    provider: option.provider,
    modelId: option.modelId,
    thinkingLevel: favorite?.thinkingLevel ?? null,
  };
}

export function needsModelSource(
  control: { noModel: boolean; model: ConversationModel | null },
  options: readonly ModelOption[],
  ready: boolean,
): boolean {
  return control.noModel || control.model === null || (ready && options.length === 0);
}
