import type { ConversationModel, ModelRef, TopModel } from '@cairn/shared';
import { formatRetryWhen } from '../board/retry-copy.js';
import {
  type BrowserProvider,
  browserProviders,
  staleRowState,
} from '../components/model-browser-data.js';
import { modelNameFor } from '../components/model-name.js';
import { modelGroupName } from '../components/model-select-core.js';
import type { ModelOption } from '../fixtures/records.js';
import type { TFunc } from '../i18n/translate.js';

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

export function conversationProviders(input: {
  model: ConversationModel;
  options: readonly ModelOption[];
  favorites: readonly TopModel[];
  t: TFunc;
  now: number;
}): BrowserProvider[] {
  const { model, t } = input;
  const reason = outReason(model, t, input.now);
  const stale = staleRowState(t);
  return browserProviders({
    options: input.options,
    pinned: input.favorites,
    current: model.choice,
    rowState: (option) => {
      if (isOut(model, option))
        return {
          disabled: true,
          note: reason,
          wholeProviderOut: model.out?.wholeProvider === true ? reason : null,
        };
      const state = stale(option);
      if (state.note !== null) return state;
      return {
        disabled: false,
        note: sameRef(model.projectDefault, option) ? t('项目默认') : null,
      };
    },
  });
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
