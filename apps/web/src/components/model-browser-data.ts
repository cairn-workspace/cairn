import type { ModelRef } from '@cairn/shared';
import type { ModelOption } from '../fixtures/records.js';
import { matchesQuery, type PickOption } from './filter-picker.js';
import { modelGroupKey, modelGroupName, modelKey } from './model-select-core.js';

export interface BrowserRow {
  key: string;
  option: ModelOption;
  label: string;
  current: boolean;
  disabled: boolean;
  note: string | null;
}

export interface BrowserProvider {
  key: string;
  label: string;
  firstModel: ModelOption;
  shown: BrowserRow[];
  folded: BrowserRow[];
  foldStartsOpen: boolean;
  holdsCurrent: boolean;
  outNote: string | null;
}

export interface RowState {
  disabled: boolean;
  note: string | null;
  wholeProviderOut?: string | null;
}

export type RowStateOf = (option: ModelOption) => RowState;

export const staleRowState =
  (t: (source: string) => string): RowStateOf =>
  (option) =>
    option.liveness === 'dead'
      ? { disabled: true, note: t('已下架') }
      : option.updateRequired !== undefined
        ? { disabled: true, note: t('需要更新 Cairn') }
        : { disabled: false, note: null };

const sameModel = (ref: ModelRef | null | undefined, option: ModelOption) =>
  ref != null && ref.provider === option.provider && ref.modelId === option.modelId;

export function browserProviders({
  options,
  pinned,
  current = null,
  rowState,
}: {
  options: readonly ModelOption[];
  pinned?: readonly ModelRef[];
  current?: ModelRef | null;
  rowState: RowStateOf;
}): BrowserProvider[] {
  const unique = [...new Map(options.map((option) => [modelKey(option), option])).values()];
  const pinRank = new Map<string, number>();
  for (const [i, ref] of (pinned ?? []).entries()) {
    const key = modelKey({ provider: ref.provider ?? '', modelId: ref.modelId });
    if (!pinRank.has(key)) pinRank.set(key, i);
  }
  const groups = new Map<
    string,
    { firstModel: ModelOption; rows: BrowserRow[]; outNote: string | null }
  >();
  for (const option of unique) {
    const key = modelGroupKey(option);
    const group = groups.get(key) ?? { firstModel: option, rows: [], outNote: null };
    const state = rowState(option);
    group.rows.push({
      key: modelKey(option),
      option,
      label: option.modelName,
      current: sameModel(current, option),
      disabled: state.disabled,
      note: state.note,
    });
    if (state.wholeProviderOut != null) group.outNote = state.wholeProviderOut;
    groups.set(key, group);
  }
  const firstPin = (rows: readonly BrowserRow[]) =>
    Math.min(...rows.map((row) => pinRank.get(row.key) ?? Number.POSITIVE_INFINITY));
  const ordered = [...groups.entries()]
    .map(([key, group], index) => ({ key, group, index, pin: firstPin(group.rows) }))
    .sort((a, b) => a.pin - b.pin || a.index - b.index);
  return ordered.map(({ key, group }) => {
    const pins = group.rows
      .filter((row) => pinRank.has(row.key))
      .sort((a, b) => (pinRank.get(a.key) ?? 0) - (pinRank.get(b.key) ?? 0));
    const shown = pins.length > 0 ? pins : group.rows;
    const folded = pins.length > 0 ? group.rows.filter((row) => !pinRank.has(row.key)) : [];
    return {
      key,
      label: modelGroupName(group.firstModel),
      firstModel: group.firstModel,
      shown,
      folded,
      foldStartsOpen: folded.some((row) => row.current),
      holdsCurrent: group.rows.some((row) => row.current),
      outNote: group.outNote,
    };
  });
}

function searchable(row: BrowserRow, provider: BrowserProvider): PickOption {
  return {
    value: row.key,
    label: row.label,
    detail: provider.label,
    keywords: `${row.option.modelId} ${row.option.runtime} ${row.option.provider}`,
  };
}

export interface SearchHit {
  row: BrowserRow;
  provider: BrowserProvider;
}

export function searchModels(providers: readonly BrowserProvider[], query: string): SearchHit[] {
  return providers.flatMap((provider) =>
    [...provider.shown, ...provider.folded]
      .filter((row) => matchesQuery(searchable(row, provider), query))
      .map((row) => ({ row, provider })),
  );
}

export const modelCount = (providers: readonly BrowserProvider[]) =>
  providers.reduce((sum, provider) => sum + provider.shown.length + provider.folded.length, 0);
