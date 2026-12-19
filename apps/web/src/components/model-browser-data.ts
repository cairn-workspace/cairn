import type { ModelRef } from '@cairn/shared';
import type { ModelOption } from '../fixtures/records.js';
import { type ListedProvider, listedKeyOf } from '../resources/listed-providers.js';
import { matchesQuery, type PickOption } from './filter-picker.js';
import { modelNameFor } from './model-name.js';
import { DOUBAO_PROVIDER, modelKey } from './model-select-core.js';
import type { ProviderMark } from './providers/provider-panel.js';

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
  Mark: ProviderMark;
  shown: BrowserRow[];
  folded: BrowserRow[];
  foldStartsOpen: boolean;
  holdsCurrent: boolean;
  holdsInUse: boolean;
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

export interface BrowserCatalog {
  options: readonly ModelOption[];
  pinned?: readonly ModelRef[];
  current?: ModelRef | null;
  inUse?: ModelRef | null;
  rowState: RowStateOf;
}

export function browserProviders({
  options,
  pinned,
  current = null,
  inUse = null,
  rowState,
  listed,
}: BrowserCatalog & { listed: readonly ListedProvider[] }): BrowserProvider[] {
  const unique = [...new Map(options.map((option) => [modelKey(option), option])).values()];
  const pinRank = new Map<string, number>();
  for (const [i, ref] of (pinned ?? []).entries()) {
    const key = modelKey({ provider: ref.provider ?? '', modelId: ref.modelId });
    if (!pinRank.has(key)) pinRank.set(key, i);
  }
  const groups = new Map<string, { rows: BrowserRow[]; outNote: string | null }>();
  for (const option of unique) {
    const key = listedKeyOf(option, listed);
    if (key === null) continue;
    const group = groups.get(key) ?? { rows: [], outNote: null };
    const state = rowState(option);
    group.rows.push({
      key: modelKey(option),
      option,
      label: modelNameFor({
        modelId: option.modelId,
        provider: option.provider,
        catalogName: option.modelName,
      }),
      current: sameModel(current, option),
      disabled: state.disabled,
      note: state.note,
    });
    if (state.wholeProviderOut != null) group.outNote = state.wholeProviderOut;
    groups.set(key, group);
  }
  return listed.map(({ key, name, Mark }) => {
    const { rows, outNote } = groups.get(key) ?? { rows: [], outNote: null };
    const pins = rows
      .filter((row) => pinRank.has(row.key))
      .sort((a, b) => (pinRank.get(a.key) ?? 0) - (pinRank.get(b.key) ?? 0));
    const rest = rows.filter((row) => !pinRank.has(row.key));
    const fold = pins.length > 0 && key !== DOUBAO_PROVIDER;
    const shown = fold ? pins : [...pins, ...rest];
    const folded = fold ? rest : [];
    return {
      key,
      label: name,
      Mark,
      shown,
      folded,
      foldStartsOpen: folded.some((row) => row.current),
      holdsCurrent: rows.some((row) => row.current),
      holdsInUse: rows.some((row) => sameModel(inUse, row.option)),
      outNote,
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
