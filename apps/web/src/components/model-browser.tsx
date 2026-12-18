import { cn } from 'cn';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import type { ModelOption } from '../fixtures/records.js';
import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import { isImeComposing } from '../lib/ime.js';
import { useListedProviders } from '../resources/listed-providers.js';
import { FILTER_THRESHOLD } from './filter-picker.js';
import {
  type BrowserCatalog,
  type BrowserProvider,
  type BrowserRow,
  browserProviders,
  modelCount,
  type SearchHit,
  searchModels,
} from './model-browser-data.js';
import { ModelIdentity } from './model-identity.js';
import { Button } from './ui/button.js';
import { SearchField, SearchInput } from './ui/search-field.js';
import { Skeleton } from './ui/skeleton.js';

export type BrowserColumn = 'provider' | 'model';

export interface BrowserNav {
  column: BrowserColumn;
  setColumn: (column: BrowserColumn) => void;
  query: string;
  setQuery: (query: string) => void;
  escape: () => boolean;
  reset: () => void;
}

export function useBrowserNav(): BrowserNav {
  const [column, setColumn] = useState<BrowserColumn>('provider');
  const [query, setQuery] = useState('');
  return {
    column,
    setColumn,
    query,
    setQuery,
    escape: () => {
      if (query !== '') {
        setQuery('');
        return true;
      }
      if (column === 'model') {
        setColumn('provider');
        return true;
      }
      return false;
    },
    reset: () => {
      setColumn('provider');
      setQuery('');
    },
  };
}

export interface BrowserHead {
  label: string;
  detail: string | null;
  selected: boolean;
  onPick: () => void;
  testId: string;
}

export type ProviderAction = (
  provider: BrowserProvider,
) => { label: string; onPick: () => void } | null;

const ROW_CLS =
  'h-8 pointer-coarse:h-11 w-full min-w-0 justify-start gap-2 rounded-(--radius-control) px-2.5 text-ui font-normal text-foreground focus-visible:border-transparent aria-disabled:text-content-secondary';

const ROW_REM = 2.125;
const MAX_PANE_REM = 24;
const MIN_PANE_REM = 11;

type ListItem =
  | { kind: 'model'; row: BrowserRow; provider: BrowserProvider }
  | { kind: 'fold'; provider: BrowserProvider; count: number; open: boolean }
  | { kind: 'action'; label: string; onPick: () => void };

function ModelRow({
  row,
  note,
  highlighted,
  onPick,
  rowRef,
  tall,
}: {
  row: BrowserRow;
  note: string | null;
  highlighted: boolean;
  onPick: () => void;
  rowRef: (node: HTMLButtonElement | null) => void;
  tall: boolean;
}) {
  return (
    <Button
      ref={rowRef}
      variant="ghost"
      role="option"
      aria-selected={row.current}
      aria-disabled={row.disabled || undefined}
      tabIndex={highlighted ? 0 : -1}
      data-testid="model-option"
      data-model={`${row.option.provider}/${row.option.modelId}`}
      data-current={row.current || undefined}
      className={cn(ROW_CLS, tall && 'h-11')}
      onClick={() => {
        if (!row.disabled) onPick();
      }}
    >
      <ModelIdentity mark model={row.option} />
      <span title={row.label} className="min-w-0 flex-1 truncate text-left">
        {row.label}
      </span>
      {note !== null && (
        <span className="max-w-40 flex-none truncate text-ui text-content-secondary">{note}</span>
      )}
      {row.current && <Check aria-hidden className="size-4 flex-none" />}
    </Button>
  );
}

function ProviderRow({
  provider,
  shown,
  highlighted,
  tab,
  onShow,
  rowRef,
}: {
  provider: BrowserProvider;
  shown: boolean;
  highlighted: boolean;
  tab: boolean;
  onShow: () => void;
  rowRef: (node: HTMLButtonElement | null) => void;
}) {
  const { t } = useI18n();
  const count = provider.shown.length + provider.folded.length;
  return (
    <Button
      ref={rowRef}
      variant="ghost"
      role={tab ? 'tab' : 'option'}
      aria-selected={shown}
      tabIndex={highlighted ? 0 : -1}
      data-testid="model-provider"
      data-provider-key={provider.key}
      data-out={provider.outNote !== null || undefined}
      className={cn(
        ROW_CLS,
        tab && 'h-11 w-auto flex-none rounded-full',
        shown && 'bg-(--menu-hover)',
        (provider.outNote !== null || count === 0) && 'text-content-secondary',
      )}
      onClick={onShow}
    >
      <provider.Mark aria-hidden className="size-4 flex-none text-content-secondary" />
      <span className="min-w-0 truncate text-left">{provider.label}</span>
      {provider.holdsCurrent && (
        <span
          data-testid="model-current-dot"
          className="size-1.5 flex-none rounded-full bg-(--text-secondary)"
        >
          <span className="sr-only">{t('正在使用')}</span>
        </span>
      )}
      {!tab && count > 0 && (
        <span className="ml-auto flex-none text-ui text-content-secondary">{count}</span>
      )}
    </Button>
  );
}

function BrowserLoading({ sheet }: { sheet: boolean }) {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  const bars = (count: number) =>
    Array.from({ length: count }, (_, i) => (
      <div key={i} className={cn('flex items-center px-2.5', sheet ? 'h-11' : 'h-8')}>
        <Skeleton className="h-3 w-3/5 animate-none rounded-(--radius-tile) bg-border" />
      </div>
    ));
  return (
    <div
      data-testid="model-loading"
      aria-busy="true"
      className={cn(
        'min-w-0 flex-1',
        sheet ? 'flex flex-col' : 'grid min-h-44 grid-cols-[12rem_1fr]',
      )}
    >
      <span role="status" className="sr-only">
        {t('正在加载模型')}
      </span>
      {shown && (
        <>
          <div
            className={cn(
              'flex flex-col gap-0.5',
              sheet ? 'border-b border-border px-2 py-2' : 'border-r border-border p-1',
            )}
          >
            {bars(sheet ? 1 : 2)}
          </div>
          <div className="flex flex-col gap-0.5 p-1">{bars(sheet ? 1 : 2)}</div>
        </>
      )}
    </div>
  );
}

function paneRem(providers: readonly BrowserProvider[], action: boolean) {
  const tallest = Math.max(
    providers.length,
    ...providers.map(
      (provider) =>
        provider.shown.length +
        provider.folded.length +
        (provider.folded.length > 0 ? 1 : 0) +
        (action ? 1 : 0) +
        (provider.outNote !== null ? 1 : 0),
    ),
  );
  return Math.min(MAX_PANE_REM, Math.max(MIN_PANE_REM, tallest * ROW_REM + 0.5));
}

type BrowserProps = {
  nav: BrowserNav;
  onPick: (option: ModelOption) => void;
  sheet: boolean;
  label: string;
  head?: BrowserHead;
  providerAction?: ProviderAction;
  loading?: boolean;
  empty?: ReactNode;
};

export function ModelBrowser({
  catalog,
  loading = false,
  ...props
}: BrowserProps & { catalog: BrowserCatalog }) {
  const listed = useListedProviders();
  return (
    <BrowserBody
      key={listed.loading ? 'listing' : 'listed'}
      providers={browserProviders({ ...catalog, listed: listed.providers })}
      loading={loading || listed.loading}
      {...props}
    />
  );
}

function BrowserBody({
  providers,
  nav,
  onPick,
  sheet,
  label,
  head,
  providerAction,
  loading = false,
  empty,
}: BrowserProps & { providers: readonly BrowserProvider[] }) {
  const { t } = useI18n();
  const { column, setColumn, query, setQuery } = nav;
  const initial = Math.max(
    0,
    [
      (provider: BrowserProvider) => provider.holdsCurrent,
      (provider: BrowserProvider) => provider.holdsInUse,
      (provider: BrowserProvider) => modelCount([provider]) > 0,
    ]
      .map((opensOn) => providers.findIndex(opensOn))
      .find((index) => index >= 0) ?? 0,
  );
  const headCount = head === undefined ? 0 : 1;
  const [shownIndex, setShownIndex] = useState(initial);
  const [providerHi, setProviderHi] = useState(
    head === undefined || !head.selected ? initial + headCount : 0,
  );
  const [modelHi, setModelHi] = useState(0);
  const [folds, setFolds] = useState<Readonly<Record<string, boolean>>>({});
  const searchable = modelCount(providers) > FILTER_THRESHOLD;
  const [searchFocused, setSearchFocused] = useState(!sheet && searchable);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const search = useRef<HTMLInputElement>(null);
  const shown = providers[shownIndex] ?? providers[0];
  const searching = query.trim() !== '';
  const hits: SearchHit[] = searching ? searchModels(providers, query) : [];

  const items: ListItem[] = searching
    ? hits.map((hit) => ({ kind: 'model', row: hit.row, provider: hit.provider }))
    : shown === undefined
      ? []
      : (() => {
          const action = providerAction?.(shown) ?? null;
          const open = folds[shown.key] ?? shown.foldStartsOpen;
          return [
            ...(action === null ? [] : [{ kind: 'action' as const, ...action }]),
            ...shown.shown.map((row) => ({ kind: 'model' as const, row, provider: shown })),
            ...(shown.folded.length === 0
              ? []
              : [{ kind: 'fold' as const, provider: shown, count: shown.folded.length, open }]),
            ...(open
              ? shown.folded.map((row) => ({ kind: 'model' as const, row, provider: shown }))
              : []),
          ];
        })();

  const focusKey = searchFocused
    ? null
    : searching || column === 'model'
      ? `m${modelHi}`
      : `p${providerHi}`;
  useEffect(() => {
    if (focusKey === null) search.current?.focus();
    else rows.current.get(focusKey)?.focus();
  }, [focusKey]);
  const shownTab = sheet ? `p${shownIndex + headCount}` : null;
  useEffect(() => {
    if (shownTab !== null)
      rows.current.get(shownTab)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [shownTab]);

  const bind = (key: string) => (node: HTMLButtonElement | null) => {
    if (node === null) rows.current.delete(key);
    else rows.current.set(key, node);
  };

  const showProvider = (index: number) => {
    setShownIndex(index);
    setProviderHi(index + headCount);
    setSearchFocused(false);
    setColumn('provider');
  };

  const enterModels = (index: number) => {
    const target = providers[index];
    if (target === undefined) return;
    setShownIndex(index);
    const at = target.shown.findIndex((row) => row.current);
    setModelHi(Math.max(0, at));
    setSearchFocused(false);
    setColumn('model');
  };

  const activate = (item: ListItem) => {
    if (item.kind === 'action') item.onPick();
    else if (item.kind === 'fold')
      setFolds((prior) => ({ ...prior, [item.provider.key]: !item.open }));
    else if (!item.row.disabled) onPick(item.row.option);
  };

  const providerAt = (hi: number) => providers[hi - headCount];

  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      setSearchFocused(false);
      if (searching) {
        setModelHi(0);
        setColumn('model');
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const first = items.find((item) => item.kind === 'model' && !item.row.disabled);
      if (searching && first !== undefined) activate(first);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFieldSetElement>) => {
    if (searchFocused) return;
    const key = event.key;
    const down = key === 'ArrowDown';
    const up = key === 'ArrowUp';
    const forward = key === 'ArrowRight';
    const back = key === 'ArrowLeft';
    if (!down && !up && !forward && !back && key !== 'Enter') return;
    event.preventDefault();
    if (searching || column === 'model') {
      if (up && modelHi === 0) {
        if (searching) setSearchFocused(true);
        else if (sheet) showProvider(shownIndex);
        else setModelHi(0);
      } else if (down || up) {
        setModelHi((hi) => Math.max(0, Math.min(items.length - 1, hi + (down ? 1 : -1))));
      } else if (back && !sheet && !searching) showProvider(shownIndex);
      else if (key === 'Enter') {
        const item = items[modelHi];
        if (item !== undefined) activate(item);
      }
      return;
    }
    const last = providers.length - 1 + headCount;
    if (sheet && providerAt(providerHi) !== undefined && (forward || back)) {
      const next = Math.max(headCount, Math.min(last, providerHi + (forward ? 1 : -1)));
      setProviderHi(next);
      setShownIndex(next - headCount);
      return;
    }
    if (down || up) {
      if (up && providerHi === 0 && searchable) {
        setSearchFocused(true);
        return;
      }
      const next = Math.max(0, Math.min(last, providerHi + (down ? 1 : -1)));
      setProviderHi(next);
      if (providerAt(next) !== undefined) setShownIndex(next - headCount);
    } else if (key === 'Enter' && providerAt(providerHi) === undefined) head?.onPick();
    else if (providerAt(providerHi) !== undefined && (forward || key === 'Enter'))
      enterModels(providerHi - headCount);
  };

  const headRow =
    head === undefined ? null : (
      <div className="flex-none border-b border-border p-1">
        <Button
          ref={bind('p0')}
          variant="ghost"
          role="option"
          aria-selected={head.selected}
          tabIndex={!searchFocused && column === 'provider' && providerHi === 0 ? 0 : -1}
          data-testid={head.testId}
          className={cn(ROW_CLS, sheet && 'h-11')}
          onClick={head.onPick}
        >
          <span className="flex-none text-left">{head.label}</span>
          {head.detail !== null && (
            <span
              title={head.detail}
              className="ml-auto min-w-0 truncate text-right text-ui text-content-secondary"
            >
              {head.detail}
            </span>
          )}
          {head.selected && (
            <Check
              aria-hidden
              className={cn('size-4 flex-none', head.detail === null && 'ml-auto')}
            />
          )}
        </Button>
      </div>
    );

  const itemRow = (item: ListItem, j: number) => {
    const highlighted = !searchFocused && (searching || column === 'model') && modelHi === j;
    if (item.kind === 'model')
      return (
        <ModelRow
          key={item.row.key}
          row={item.row}
          note={searching ? (item.row.note ?? item.provider.label) : item.row.note}
          highlighted={highlighted}
          rowRef={bind(`m${j}`)}
          tall={sheet}
          onPick={() => onPick(item.row.option)}
        />
      );
    if (item.kind === 'fold')
      return (
        <Button
          key={`fold:${item.provider.key}`}
          ref={bind(`m${j}`)}
          variant="ghost"
          aria-expanded={item.open}
          tabIndex={highlighted ? 0 : -1}
          data-testid="model-fold"
          className={cn(ROW_CLS, 'text-content-secondary', sheet && 'h-11')}
          onClick={() => activate(item)}
        >
          {item.open ? (
            <ChevronDown aria-hidden className="size-4 flex-none" />
          ) : (
            <ChevronRight aria-hidden className="size-4 flex-none" />
          )}
          <span className="min-w-0 flex-1 truncate text-left">
            {t('其他 {count} 个模型', { count: item.count })}
          </span>
        </Button>
      );
    return (
      <Button
        key="action"
        ref={bind(`m${j}`)}
        variant="ghost"
        tabIndex={highlighted ? 0 : -1}
        data-testid="model-provider-action"
        className={cn(ROW_CLS, sheet && 'h-11')}
        onClick={() => activate(item)}
      >
        <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
      </Button>
    );
  };

  const modelList = (
    <div
      role="listbox"
      aria-label={searching ? t('搜索结果') : shown?.label}
      data-testid="model-list"
      className="flex min-h-0 flex-col gap-0.5 overflow-y-auto overscroll-contain p-1"
    >
      {!searching && shown?.outNote != null && (
        <p
          data-testid="model-out-note"
          className="m-0 px-2.5 pt-1 pb-1.5 text-caption text-content-secondary"
        >
          {shown.outNote}
        </p>
      )}
      {!searching && shown !== undefined && shown.outNote === null && items.length === 0 && (
        <p
          data-testid="model-provider-empty"
          className="m-0 px-3 py-5 text-center text-ui text-content-secondary"
        >
          {t('暂无可选的{noun}', { noun: t('模型') })}
        </p>
      )}
      {searching && items.length === 0 && (
        <p
          data-testid="model-no-match"
          className="m-0 px-3 py-5 text-center text-ui text-content-secondary"
        >
          {t('没有匹配「{query}」的{noun}', { query: query.trim(), noun: t('模型') })}
        </p>
      )}
      {items.map(itemRow)}
    </div>
  );

  const providerList = (
    <div
      role={sheet ? 'tablist' : 'listbox'}
      data-testid="model-providers"
      className={cn(
        sheet
          ? 'flex flex-none gap-1.5 overflow-x-auto overscroll-contain border-b border-border px-2 py-2'
          : 'flex min-h-0 flex-col gap-0.5 overflow-y-auto overscroll-contain border-r border-border p-1',
      )}
    >
      {providers.map((provider, i) => (
        <ProviderRow
          key={provider.key}
          provider={provider}
          shown={i === shownIndex}
          highlighted={!searchFocused && column === 'provider' && providerHi === i + headCount}
          tab={sheet}
          rowRef={bind(`p${i + headCount}`)}
          onShow={() => showProvider(i)}
        />
      ))}
    </div>
  );

  const height = `${paneRem(providers, providerAction !== undefined)}rem`;

  return (
    <fieldset
      aria-label={label}
      data-testid="model-browser"
      data-column={searching ? 'search' : column}
      className="m-0 flex min-h-0 min-w-0 flex-1 flex-col border-0 p-0"
      onKeyDown={onKeyDown}
    >
      {searchable && (
        <div className="flex-none border-b border-border p-1">
          <SearchField head>
            <SearchInput
              ref={search}
              value={query}
              placeholder={t('搜索模型或服务商')}
              aria-label={t('搜索模型或服务商')}
              data-testid="model-search"
              onFocus={() => setSearchFocused(true)}
              onChange={(event) => {
                setQuery(event.target.value);
                setModelHi(0);
              }}
              onKeyDown={onSearchKey}
            />
          </SearchField>
        </div>
      )}
      {headRow}
      {modelCount(providers) === 0 ? (
        loading ? (
          <BrowserLoading sheet={sheet} />
        ) : (
          (empty ?? (
            <p
              data-testid="model-empty"
              className="m-0 px-3 py-5 text-center text-ui text-content-secondary"
            >
              {t('暂无可选的{noun}', { noun: t('模型') })}
            </p>
          ))
        )
      ) : searching ? (
        <div
          className={cn('flex min-h-0 flex-col', sheet ? 'flex-1' : 'flex-[0_1_auto]')}
          style={sheet ? undefined : { height }}
        >
          {modelList}
        </div>
      ) : sheet ? (
        <>
          {providerList}
          {modelList}
        </>
      ) : (
        <div
          className="grid min-h-0 min-w-0 flex-[0_1_auto] grid-cols-[12rem_1fr]"
          style={{ height }}
        >
          {providerList}
          {modelList}
        </div>
      )}
    </fieldset>
  );
}
