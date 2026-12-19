import {
  type DirectoryCategory,
  type HarnessRuntime,
  type LocalMcpEntry,
  type McpCatalogEntry,
  type McpConnectorRecord,
  OAR_HARNESS_CATALOG,
} from '@cairn/shared';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover.js';
import { RingSpinner } from '../../components/ui/ring-spinner.js';
import { SearchField, SearchInput } from '../../components/ui/search-field.js';
import { useI18n } from '../../i18n/provider.js';
import { isImeComposing } from '../../lib/ime.js';
import { connectorProblem, type RunnerNames } from '../mcp-connector-dialog.js';
import { AppTile } from './app-tile.js';
import {
  CATEGORY_LABELS,
  type DirectoryAppItem,
  type DirectoryFilterCategory,
  filterDirectoryApps,
  INLINE_CATEGORIES,
  MORE_CATEGORIES,
} from './directory-merge.js';

const PAGE_SIZE = 40;
const SCROLL_BATCH_SIZE = 60;

// A category filter is a ghost capsule: ink-2 text at rest, the shared plate on hover and press, and the toggled-on
// plate while it is the chosen one (aria-pressed); styles/app.css paints all of them (V38).
const CATEGORY_CHIP_CLS = 'px-3 text-content-secondary aria-pressed:text-foreground';

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);

function connectorStatusBadge(
  t: (text: string) => string,
  status: McpConnectorRecord['status'],
): { label: string; variant: 'destructive' | 'outline' } | null {
  if (status === 'needs_auth') return { label: t('需要重新授权'), variant: 'outline' };
  if (status === 'error') return { label: t('无法连接'), variant: 'destructive' };
  return null;
}

function findConnectedRecord(
  item: DirectoryAppItem,
  connectors: readonly McpConnectorRecord[],
): McpConnectorRecord | undefined {
  if (item.source === 'composio' && item.composioSlug !== undefined) {
    return connectors.find(
      (c) =>
        (c.catalogId === 'composio' && c.slug === item.composioSlug) ||
        c.slug === `composio-${item.composioSlug}`,
    );
  }
  return connectors.find((c) => c.catalogId === item.id);
}

function harnessLabel(harness: string): string {
  return OAR_HARNESS_CATALOG[harness as HarnessRuntime]?.label ?? harness;
}

function ConnectorRow({
  card,
  tile,
  title,
  badge = null,
  detail,
  detailTitle,
  action,
}: {
  card: string;
  tile: ReactNode;
  title: string;
  badge?: { label: string; variant: 'destructive' | 'outline' } | null;
  detail: string;
  detailTitle?: string;
  action?: ReactNode;
}) {
  return (
    <div
      data-connector-card={card}
      className="flex h-16 items-center gap-3 rounded-(--radius-control) px-2 hover:bg-menu-hover"
    >
      {tile}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-ui font-medium text-foreground">{title}</span>
          {badge !== null && (
            <Badge variant={badge.variant} className="shrink-0">
              {badge.label}
            </Badge>
          )}
        </div>
        <p
          className="m-0 truncate text-ui text-content-secondary"
          {...(detailTitle !== undefined ? { title: detailTitle } : {})}
        >
          {detail}
        </p>
      </div>
      {action}
    </div>
  );
}

/** Layer 1: Connect Apps directory view with search, categories, connected list, and 2-col grid. */
export function ConnectAppsView({
  items,
  connectors,
  local = [],
  runnerNames,
  authorizing,
  importingKey = null,
  onImportLocal,
  onConnectCatalog,
  onConnectComposio,
  onManageConnector,
  onOpenPlugins,
  catalogError = false,
  onRetryCatalog,
}: {
  items: readonly DirectoryAppItem[];
  connectors: readonly McpConnectorRecord[];
  local?: readonly LocalMcpEntry[];
  runnerNames?: RunnerNames;
  authorizing: string | null;
  importingKey?: string | null;
  onImportLocal?: (entry: LocalMcpEntry) => void;
  onConnectCatalog: (entry: McpCatalogEntry) => void;
  onConnectComposio: (item: DirectoryAppItem) => void;
  onManageConnector: (connector: McpConnectorRecord) => void;
  onOpenPlugins: () => void;
  catalogError?: boolean;
  onRetryCatalog?: () => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<DirectoryFilterCategory>('all');
  const [moreOpen, setMoreOpen] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const filtered = useMemo(
    () =>
      filterDirectoryApps(items, query, category).filter(
        (item) => findConnectedRecord(item, connectors) === undefined,
      ),
    [items, query, category, connectors],
  );
  const visibleItems = useMemo(() => filtered.slice(0, visibleLimit), [filtered, visibleLimit]);
  const hasMore = filtered.length > visibleLimit;
  const isMoreActive = (MORE_CATEGORIES as readonly string[]).includes(category);

  useEffect(() => {
    if (!hasMore || typeof IntersectionObserver === 'undefined') return;
    const node = sentinelRef.current;
    if (node === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleLimit((prev) => Math.min(filtered.length, prev + SCROLL_BATCH_SIZE));
        }
      },
      { rootMargin: '400px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, filtered.length]);

  const handleSelectCategory = (next: DirectoryFilterCategory) => {
    setCategory(next);
    setVisibleLimit(PAGE_SIZE);
    setMoreOpen(false);
  };

  return (
    <div className="mt-2 flex flex-col gap-4" data-testid="connect-apps-view">
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 font-heading text-title font-semibold text-foreground">
          {t('连接应用')}
        </h2>
        <Button
          variant="ghost"
          size="sm"
          data-testid="connect-apps-view-plugins"
          onClick={onOpenPlugins}
          className="text-content-secondary tabular-nums"
        >
          <span>{t('{count} 个已连接', { count: String(connectors.length) })}</span>
          <ChevronRight aria-hidden className="size-3.5" />
        </Button>
      </div>

      <SearchField
        className="relative"
        trailing={
          query !== '' ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('清空搜索')}
              onClick={() => {
                setQuery('');
                setVisibleLimit(PAGE_SIZE);
                searchInputRef.current?.focus();
              }}
              className="flex-none text-content-secondary hover:text-foreground"
            >
              <X aria-hidden className="size-3.5" />
            </Button>
          ) : undefined
        }
      >
        <SearchInput
          ref={searchInputRef}
          type="text"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setVisibleLimit(PAGE_SIZE);
          }}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === 'Escape' && query !== '') {
              event.preventDefault();
              event.stopPropagation();
              setQuery('');
              setVisibleLimit(PAGE_SIZE);
            }
          }}
          placeholder={t('搜索应用…')}
          aria-label={t('搜索应用…')}
          data-testid="connect-apps-search"
        />
      </SearchField>

      <div className="flex flex-wrap items-center gap-1.5" data-testid="connect-apps-categories">
        {INLINE_CATEGORIES.map((cat) => {
          const active = category === cat;
          return (
            <Button
              key={cat}
              variant="ghost"
              size="sm"
              aria-pressed={active}
              onClick={() => handleSelectCategory(cat)}
              className={CATEGORY_CHIP_CLS}
            >
              {t(CATEGORY_LABELS[cat])}
            </Button>
          );
        })}

        <Popover open={moreOpen} onOpenChange={setMoreOpen}>
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                aria-pressed={isMoreActive}
                data-testid="connect-apps-category-more"
                className={CATEGORY_CHIP_CLS}
              >
                <span>
                  {isMoreActive ? t(CATEGORY_LABELS[category as DirectoryCategory]) : t('更多')}
                </span>
                <ChevronDown aria-hidden className="size-3.5" />
              </Button>
            }
          />
          <PopoverContent align="start" className="w-56 p-2">
            <div className="grid grid-cols-2 gap-1">
              {MORE_CATEGORIES.map((cat) => {
                const active = category === cat;
                return (
                  <Button
                    key={cat}
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-pressed={active}
                    onClick={() => handleSelectCategory(cat)}
                    className="h-8 justify-start rounded-(--radius-control) px-2.5 text-ui font-normal text-foreground"
                  >
                    {t(CATEGORY_LABELS[cat])}
                  </Button>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>
      </div>

      {connectors.length > 0 && (
        <section
          aria-label={t('已接入')}
          data-testid="mcp-connected"
          className="flex flex-col gap-2"
        >
          <h3 className="m-0 text-ui font-medium text-content-secondary">{t('已接入')}</h3>
          <div className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
            {connectors.map((record) => {
              const matched = items.find(
                (i) =>
                  i.id === record.catalogId ||
                  (record.catalogId === 'composio' && i.composioSlug === record.slug),
              );
              const failures =
                record.transport === 'stdio' ? connectorProblem(t, record, runnerNames) : null;
              return (
                <ConnectorRow
                  key={record.id}
                  card={record.label}
                  tile={
                    <AppTile
                      name={record.label}
                      catalogId={record.catalogId}
                      logoUrl={matched?.logoUrl ?? record.iconUrl ?? null}
                      isNative={matched?.source === 'native'}
                      eager
                    />
                  }
                  title={record.label}
                  badge={connectorStatusBadge(t, record.status)}
                  detail={
                    matched !== undefined
                      ? matched.source === 'native'
                        ? t(matched.description)
                        : matched.description
                      : (failures ?? hostOf(record.url ?? ''))
                  }
                  {...(failures !== null ? { detailTitle: failures } : {})}
                  action={
                    <Button
                      variant="secondary"
                      size="sm"
                      className="px-3"
                      onClick={() => onManageConnector(record)}
                      aria-label={t('管理 {name}', { name: record.label })}
                    >
                      {t('管理')}
                    </Button>
                  }
                />
              );
            })}
          </div>
        </section>
      )}

      {local.length > 0 && (
        <section aria-label={t('本机配置')} data-testid="mcp-local" className="flex flex-col gap-2">
          <h3 className="m-0 text-ui font-medium text-content-secondary">{t('本机配置')}</h3>
          <div className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
            {local.map((entry) => {
              const where = entry.sources
                .map(
                  (source) =>
                    `${runnerNames?.get(source.machineId) ?? source.machineId} · ${harnessLabel(source.harness)}`,
                )
                .join(t('、'));
              const hostOnly = t(
                '只在这台执行机上能用：Cairn 只用 npx、uvx、bunx、node、python、docker、pnpm 或自带的 cua-driver 启动 MCP。',
              );
              const busy = importingKey === entry.key;
              return (
                <ConnectorRow
                  key={entry.key}
                  card={entry.name}
                  tile={<AppTile name={entry.name} catalogId={null} logoUrl={null} eager />}
                  title={entry.name}
                  detail={entry.importable ? where : hostOnly}
                  detailTitle={
                    entry.importable
                      ? where
                      : t('{use}：{problem}', { use: where, problem: hostOnly })
                  }
                  action={
                    entry.importable ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="px-3"
                        disabled={importingKey !== null}
                        aria-busy={busy ? 'true' : undefined}
                        onClick={() => onImportLocal?.(entry)}
                        aria-label={t('导入 {name}', { name: entry.name })}
                      >
                        {busy ? (
                          <span className="relative inline-flex items-center justify-center">
                            <span className="invisible">{t('导入')}</span>
                            <RingSpinner className="absolute size-3.5" aria-hidden />
                            <span className="sr-only">{t('导入中…')}</span>
                          </span>
                        ) : (
                          t('导入')
                        )}
                      </Button>
                    ) : null
                  }
                />
              );
            })}
          </div>
        </section>
      )}

      <section aria-label={t('可接入')} className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2 pt-1">
          <h3 className="m-0 text-ui font-semibold text-foreground">{t('应用')}</h3>
          {catalogError && onRetryCatalog !== undefined && (
            <button
              type="button"
              data-testid="connect-apps-catalog-retry"
              onClick={onRetryCatalog}
              className="inline-flex h-7 items-center rounded-(--radius-control) px-2 text-caption font-medium text-content-secondary select-none pointer-coarse:h-11 hover:bg-menu-hover hover:text-foreground"
            >
              {t('未能加载，重试')}
            </button>
          )}
        </div>
        <div data-testid="mcp-catalog" className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
          {visibleItems.map((item, index) => {
            const connected = findConnectedRecord(item, connectors);
            const isBusy = authorizing === item.id;
            return (
              <div
                key={`${item.source}:${item.id}`}
                data-connector-card={item.name}
                className="flex h-16 items-center gap-3 rounded-(--radius-control) px-2 hover:bg-menu-hover"
              >
                <AppTile
                  name={item.name}
                  catalogId={item.source === 'native' ? item.id : null}
                  logoUrl={item.logoUrl}
                  isNative={item.source === 'native'}
                  eager={index < PAGE_SIZE}
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-ui font-medium text-foreground">{item.name}</div>
                  <p className="m-0 truncate text-ui text-content-secondary">
                    {item.source === 'native' ? t(item.description) : item.description}
                  </p>
                </div>
                {connected !== undefined ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="px-3"
                    onClick={() => onManageConnector(connected)}
                    aria-label={t('管理 {name}', { name: connected.label })}
                  >
                    {t('管理')}
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="px-3"
                    disabled={isBusy}
                    aria-busy={isBusy ? 'true' : undefined}
                    onClick={() => {
                      if (item.catalogEntry !== undefined) {
                        onConnectCatalog(item.catalogEntry);
                      } else {
                        onConnectComposio(item);
                      }
                    }}
                    aria-label={t('接入 {name}', { name: item.name })}
                  >
                    {isBusy ? (
                      <span className="relative inline-flex items-center justify-center">
                        <span className="invisible">{t('接入')}</span>
                        <RingSpinner className="absolute size-3.5" aria-hidden />
                        <span className="sr-only">{t('正在准备…')}</span>
                      </span>
                    ) : (
                      t('接入')
                    )}
                  </Button>
                )}
              </div>
            );
          })}
        </div>

        {filtered.length === 0 && (
          <p
            className="py-8 text-center text-ui text-content-secondary"
            data-testid="connect-apps-empty"
          >
            {t('没有找到匹配的应用')}
          </p>
        )}

        {hasMore && (
          <div
            ref={sentinelRef}
            data-testid="connect-apps-scroll-sentinel"
            aria-hidden
            className="h-2 w-full"
          />
        )}
      </section>
    </div>
  );
}
