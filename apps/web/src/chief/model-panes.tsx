import type { ConversationModel, TopModel } from '@cairn/shared';
import { cn } from 'cn';
import { Check, ChevronRight } from 'lucide-react';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { modelMarkFor } from '../components/model-identity.js';
import { Button } from '../components/ui/button.js';
import { Skeleton } from '../components/ui/skeleton.js';
import type { ModelOption } from '../fixtures/records.js';
import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import { FREQUENT_MODELS_HREF } from '../resources/hrefs.js';
import {
  chosenRef,
  modelNameOf,
  optionOf,
  type PaneModel,
  type PaneProvider,
  providerPanes,
  sameRef,
} from './model-pane-data.js';

export type PaneColumn = 'provider' | 'model';

const ROW_CLS =
  'h-8 pointer-coarse:h-11 w-full min-w-0 justify-start gap-2 rounded-(--radius-control) px-2.5 text-ui font-normal text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-(--focus-ring) aria-disabled:text-content-secondary';

const LINK_CLS =
  'flex flex-none items-center text-(--text-secondary) hover:text-foreground focus-visible:rounded-(--radius-tile) focus-visible:ring-2 focus-visible:ring-(--focus-ring) outline-none';

function ModelRow({
  row,
  highlighted,
  onPick,
  rowRef,
  projectDefault,
  tall,
}: {
  row: PaneModel;
  highlighted: boolean;
  onPick: () => void;
  rowRef: (node: HTMLButtonElement | null) => void;
  projectDefault: boolean;
  tall: boolean;
}) {
  const { t } = useI18n();
  const Mark = modelMarkFor(row.option);
  const note = row.note ?? (projectDefault ? t('项目默认') : null);
  return (
    <Button
      ref={rowRef}
      variant="ghost"
      role="option"
      aria-selected={row.current}
      aria-disabled={row.disabled || undefined}
      tabIndex={highlighted ? 0 : -1}
      data-testid="composer-model-option"
      data-current={row.current || undefined}
      className={cn(ROW_CLS, tall && 'h-11')}
      onClick={() => {
        if (!row.disabled) onPick();
      }}
    >
      <Mark aria-hidden className="size-4 flex-none" />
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
  provider: PaneProvider;
  shown: boolean;
  highlighted: boolean;
  tab: boolean;
  onShow: () => void;
  rowRef: (node: HTMLButtonElement | null) => void;
}) {
  const { t } = useI18n();
  const first = provider.models[0];
  const Mark = modelMarkFor(first?.option ?? { runtime: '', modelId: '' });
  return (
    <Button
      ref={rowRef}
      variant="ghost"
      role={tab ? 'tab' : 'option'}
      aria-selected={shown}
      tabIndex={highlighted ? 0 : -1}
      data-testid="composer-model-provider"
      data-out={provider.out || undefined}
      className={cn(
        ROW_CLS,
        tab && 'h-11 w-auto flex-none rounded-full',
        shown && 'bg-(--menu-hover)',
        provider.out && 'text-content-secondary',
      )}
      onClick={onShow}
    >
      <Mark aria-hidden className="size-4 flex-none" />
      <span className="min-w-0 truncate text-left">{provider.label}</span>
      {provider.holdsCurrent && (
        <span
          data-testid="composer-model-current-dot"
          className="size-1.5 flex-none rounded-full bg-(--text-secondary)"
        >
          <span className="sr-only">{t('正在使用')}</span>
        </span>
      )}
      {!tab && (
        <span className="ml-auto flex-none text-ui text-content-secondary">
          {provider.models.length}
        </span>
      )}
    </Button>
  );
}

function EmptyFavorites({ onLeave }: { onLeave: () => void }) {
  const { t } = useI18n();
  return (
    <div
      data-testid="composer-model-empty"
      className="flex flex-col items-center gap-2 px-4 py-5 text-center text-ui text-content-secondary"
    >
      <p className="m-0">{t('暂无常用模型。在设置里加几个，之后在这里按服务商切换。')}</p>
      <Button
        variant="secondary"
        size="sm"
        render={
          <Link
            to={FREQUENT_MODELS_HREF}
            data-testid="composer-model-add-favorites"
            onClick={onLeave}
          />
        }
      >
        {t('添加常用模型')}
        <ChevronRight aria-hidden />
      </Button>
    </div>
  );
}

function PanesLoading({ sheet }: { sheet: boolean }) {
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
      data-testid="composer-model-loading"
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

export function ModelPanes({
  model,
  options,
  favorites,
  loading,
  column,
  onColumnChange,
  onChoose,
  onLeave,
  sheet,
}: {
  model: ConversationModel;
  options: readonly ModelOption[];
  favorites: readonly TopModel[];
  loading: boolean;
  column: PaneColumn;
  onColumnChange: (column: PaneColumn) => void;
  onChoose: (choice: TopModel | null) => void;
  /** Following a link out of the picker (to Settings) closes it. */
  onLeave: () => void;
  sheet: boolean;
}) {
  const { t } = useI18n();
  const [now] = useState(() => Date.now());
  const providers = providerPanes({ model, options, favorites, t, now });
  const initial = Math.max(
    0,
    providers.findIndex((provider) => provider.holdsCurrent),
  );
  const [shownIndex, setShownIndex] = useState(initial);
  const [providerHi, setProviderHi] = useState(model.choice === null ? 0 : initial + 1);
  const [modelHi, setModelHi] = useState(0);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const shown = providers[shownIndex] ?? providers[0];
  const projectDefault = optionOf(model.projectDefault, options);
  const defaultName = modelNameOf(model.projectDefault, options);

  const focusKey = column === 'provider' ? `p${providerHi}` : `m${modelHi}`;
  useEffect(() => {
    rows.current.get(focusKey)?.focus();
  }, [focusKey]);

  const bind = (key: string) => (node: HTMLButtonElement | null) => {
    if (node === null) rows.current.delete(key);
    else rows.current.set(key, node);
  };

  const showProvider = (index: number) => {
    setShownIndex(index);
    setProviderHi(index + 1);
    onColumnChange('provider');
  };

  const enterModels = (index: number) => {
    const target = providers[index];
    if (target === undefined) return;
    setShownIndex(index);
    const at = target.models.findIndex((row) => row.current);
    setModelHi(Math.max(0, at));
    onColumnChange('model');
  };

  const move = (delta: number) => {
    if (column === 'model') {
      const count = shown?.models.length ?? 0;
      setModelHi((hi) => Math.max(0, Math.min(count - 1, hi + delta)));
      return;
    }
    const next = Math.max(0, Math.min(providers.length, providerHi + delta));
    setProviderHi(next);
    if (next > 0) setShownIndex(next - 1);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const key = event.key;
    if (providers.length === 0) return;
    const down = key === 'ArrowDown';
    const up = key === 'ArrowUp';
    const forward = key === 'ArrowRight';
    const back = key === 'ArrowLeft';
    if (!down && !up && !forward && !back && key !== 'Enter') return;
    event.preventDefault();
    if (column === 'provider' && sheet && providerHi > 0) {
      if (forward || back) {
        const next = Math.max(1, Math.min(providers.length, providerHi + (forward ? 1 : -1)));
        setProviderHi(next);
        setShownIndex(next - 1);
      } else if (down || key === 'Enter') enterModels(providerHi - 1);
      else if (up) setProviderHi(0);
      return;
    }
    if (column === 'provider') {
      if (down || up) move(down ? 1 : -1);
      else if (key === 'Enter' && providerHi === 0) onChoose(null);
      else if (providerHi > 0 && (forward || key === 'Enter')) enterModels(providerHi - 1);
      return;
    }
    if (sheet && up && modelHi === 0) showProvider(shownIndex);
    else if (down || up) move(down ? 1 : -1);
    else if (back && !sheet) showProvider(shownIndex);
    else if (key === 'Enter') {
      const row = shown?.models[modelHi];
      if (row !== undefined && !row.disabled) onChoose(chosenRef(row.option, favorites));
    }
  };

  const follow = (
    <Button
      ref={bind('p0')}
      variant="ghost"
      role="option"
      aria-selected={model.choice === null}
      tabIndex={column === 'provider' && providerHi === 0 ? 0 : -1}
      data-testid="composer-model-follow"
      className={cn(ROW_CLS, sheet && 'h-11')}
      onClick={() => onChoose(null)}
    >
      <span className="flex-none text-left">{t('跟随项目默认')}</span>
      {defaultName !== null && (
        <span
          title={defaultName}
          className="ml-auto min-w-0 truncate text-right text-ui text-content-secondary"
        >
          {defaultName}
        </span>
      )}
      {model.choice === null && <Check aria-hidden className="size-4 flex-none" />}
    </Button>
  );

  const modelList = (
    <div
      role="listbox"
      aria-label={shown?.label}
      data-testid="composer-model-models"
      className="flex min-h-0 flex-col gap-0.5 overflow-y-auto overscroll-contain p-1"
    >
      {shown?.outNote != null && (
        <p
          data-testid="composer-model-out-note"
          className="m-0 px-2.5 pt-1 pb-1.5 text-caption text-content-secondary"
        >
          {shown.outNote}
        </p>
      )}
      {shown?.models.map((row, j) => (
        <ModelRow
          key={row.key}
          row={row}
          highlighted={column === 'model' && modelHi === j}
          rowRef={bind(`m${j}`)}
          projectDefault={projectDefault !== undefined && sameRef(model.projectDefault, row.option)}
          tall={sheet}
          onPick={() => onChoose(chosenRef(row.option, favorites))}
        />
      ))}
    </div>
  );

  const providerRows = providers.map((provider, i) => (
    <ProviderRow
      key={provider.key}
      provider={provider}
      shown={i === shownIndex}
      highlighted={column === 'provider' && providerHi === i + 1}
      tab={sheet}
      rowRef={bind(`p${i + 1}`)}
      onShow={() => showProvider(i)}
    />
  ));
  const providerList = sheet ? (
    <div
      role="tablist"
      aria-label={t('服务商')}
      data-testid="composer-model-providers"
      className="flex flex-none gap-1.5 overflow-x-auto overscroll-contain border-b border-border px-2 py-2"
    >
      {providerRows}
    </div>
  ) : (
    <div
      role="listbox"
      aria-label={t('服务商')}
      data-testid="composer-model-providers"
      className="flex min-h-0 flex-col gap-0.5 overflow-y-auto overscroll-contain border-r border-border p-1"
    >
      {providerRows}
    </div>
  );

  return (
    <div
      role="application"
      aria-label={t('模型')}
      data-testid="composer-model-panes"
      data-column={column}
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={onKeyDown}
    >
      <div
        role="listbox"
        aria-label={t('默认模型')}
        className="flex-none border-b border-border p-1"
      >
        {follow}
      </div>
      {providers.length === 0 ? (
        loading ? (
          <PanesLoading sheet={sheet} />
        ) : (
          <EmptyFavorites onLeave={onLeave} />
        )
      ) : sheet ? (
        <>
          {providerList}
          {modelList}
        </>
      ) : (
        <div className="grid min-h-44 min-w-0 flex-1 grid-cols-[12rem_1fr]">
          {providerList}
          {modelList}
        </div>
      )}
    </div>
  );
}

/** The picker's foot: what a choice changes, and the way to Settings (which closes the picker). */
export function PaneFooter({ onLeave }: { onLeave: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-none items-center justify-between gap-2 border-t border-border px-3 py-2 text-caption text-content-secondary">
      <span data-testid="composer-model-footnote">{t('只改这个对话，下一轮起生效')}</span>
      <Link
        to={FREQUENT_MODELS_HREF}
        data-testid="composer-model-edit-favorites"
        className={LINK_CLS}
        onClick={onLeave}
      >
        {t('编辑常用模型')}
        <ChevronRight aria-hidden className="size-4" />
      </Link>
    </div>
  );
}
