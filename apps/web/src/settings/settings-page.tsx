import { QueryClientContext } from '@tanstack/react-query';
import {
  type LucideIcon,
  MessageCircle,
  Plug,
  Puzzle,
  Server,
  ShieldEllipsis,
  SlidersHorizontal,
  Smartphone,
  User,
  X,
} from 'lucide-react';
import {
  memo,
  type ReactNode,
  Suspense,
  type UIEvent,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, type To, useLocation, useNavigate, useSearchParams } from 'react-router';
import { useMachines } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useMediaQuery } from '../board/use-narrow.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { DelayedSettingsSectionSkeleton } from '../components/loading-frames.js';
import {
  SettingsNav,
  type SettingsNavGroup,
  SettingsTabStrip,
} from '../components/settings/settings-nav.js';
import { SettingsSearch } from '../components/settings/settings-search.js';
import { SettingsMatchProvider } from '../components/settings-list.js';
import { SHEET } from '../components/sheet.js';
import { retryableLazy } from '../components/subtree-error-boundary.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { prefetchSettingsSection } from '../lib/route-prefetch.js';
import { cancelDialogEscape, keepDialogOnEscape, useTypeToFocus } from '../overlay/hotkeys.js';
import {
  EmbeddedShell,
  type EmbeddedShellValue,
  type SettingsBreadcrumbTail,
} from '../pages/shell.js';
import { safeSetItem } from '../safe-storage.js';
import {
  isSettingsSectionId,
  SETTINGS_HREF,
  SETTINGS_SECTION_STORAGE_KEY,
  type SettingsSectionId,
  settingsSectionTo,
  storedSettingsSection,
} from './settings-href.js';
import { SettingsVersionFooter } from './settings-version-footer.js';

const MachinesPage = retryableLazy(() =>
  import('../resources/machines-page.js').then((m) => ({ default: m.MachinesPage })),
);
const McpServersPage = retryableLazy(() =>
  import('../resources/mcp-servers-page.js').then((m) => ({ default: m.McpServersPage })),
);
const ModelRoutingPage = retryableLazy(() =>
  import('../resources/model-routing-page.js').then((m) => ({ default: m.ModelRoutingPage })),
);
const SecretsPage = retryableLazy(() =>
  import('../resources/secrets-page.js').then((m) => ({ default: m.SecretsPage })),
);
const SkillsPage = retryableLazy(() =>
  import('../resources/skills-page.js').then((m) => ({ default: m.SkillsPage })),
);
const AccountPage = retryableLazy(() =>
  import('../routes/account-page.js').then((m) => ({ default: m.AccountPage })),
);
const ImConnectionsPage = retryableLazy(() =>
  import('../routes/im-page.js').then((m) => ({ default: m.ImConnectionsPage })),
);
const RemoteAccessPage = retryableLazy(() =>
  import('../routes/remote-access-page.js').then((m) => ({ default: m.RemoteAccessPage })),
);

function logSectionPreloadFailure(error: unknown): void {
  console.debug('cairn: settings section preload failed', error);
}

export function preloadSettingsSectionModule(section: string): void {
  switch (section) {
    case 'account':
      void AccountPage.preload().catch(logSectionPreloadFailure);
      return;
    case 'routing':
      void ModelRoutingPage.preload().catch(logSectionPreloadFailure);
      return;
    case 'machines':
      void MachinesPage.preload().catch(logSectionPreloadFailure);
      return;
    case 'skills':
      void SkillsPage.preload().catch(logSectionPreloadFailure);
      return;
    case 'mcp':
      void McpServersPage.preload().catch(logSectionPreloadFailure);
      return;
    case 'secrets':
      void SecretsPage.preload().catch(logSectionPreloadFailure);
      return;
    case 'remote':
      void RemoteAccessPage.preload().catch(logSectionPreloadFailure);
      return;
    case 'im':
      void ImConnectionsPage.preload().catch(logSectionPreloadFailure);
      return;
    default:
      return;
  }
}

function SettingsPanelFallback() {
  return (
    <DelayedSettingsSectionSkeleton className="flex flex-1 items-center justify-center py-12" />
  );
}

function storePickedSection(target: EventTarget): void {
  if (!(target instanceof Element)) return;
  const picked = target.closest('[data-settings-section]')?.getAttribute('data-settings-section');
  if (isSettingsSectionId(picked)) safeSetItem(SETTINGS_SECTION_STORAGE_KEY, picked);
}

interface Section {
  id: SettingsSectionId;
  label: string;
  Icon: LucideIcon;
  keywords?: string[];
  element: () => ReactNode;
}

interface Group {
  heading: string | null;
  sections: Section[];
}

const GROUPS: Group[] = [
  {
    heading: null,
    sections: [
      {
        id: 'account',
        label: '账号',
        Icon: User,
        element: () => <AccountPage />,
      },
    ],
  },
  {
    heading: '模型与执行',
    sections: [
      {
        id: 'routing',
        label: '模型',
        Icon: SlidersHorizontal,
        keywords: [
          'model',
          'coordinator',
          '思考强度',
          'effort',
          'routing',
          '模型路由',
          '服务商',
          'provider',
          '订阅',
          'subscription',
          '用量',
          'quota',
          'claude',
          'anthropic',
          'openai',
          'chatgpt',
          'codex',
          'gemini',
          'antigravity',
          'deepseek',
          'kimi',
          'qwen',
          'openrouter',
        ],
        element: () => <ModelRoutingPage />,
      },
      {
        id: 'machines',
        label: '执行机',
        Icon: Server,
        keywords: ['runner', 'machine', 'computer', '本机常驻', '权限'],
        element: () => <MachinesPage />,
      },
      {
        id: 'skills',
        label: '技能',
        Icon: Puzzle,
        keywords: ['skill', 'import', 'github', 'local', '技能', '导入'],
        element: () => <SkillsPage />,
      },
    ],
  },
  {
    heading: '连接',
    sections: [
      {
        id: 'mcp',
        label: '应用',
        Icon: Plug,
        keywords: [
          'mcp',
          'mail',
          'email',
          'imap',
          'qq',
          '邮件',
          '邮箱',
          '授权码',
          'gmail',
          'outlook',
        ],
        element: () => <McpServersPage />,
      },
      {
        id: 'im',
        label: '聊天应用',
        Icon: MessageCircle,
        keywords: ['slack', 'im', 'message', '聊天', '微信', 'wechat', 'bot', '机器人'],
        element: () => <ImConnectionsPage />,
      },
      {
        id: 'remote',
        label: '远程访问',
        Icon: Smartphone,
        keywords: ['remote', 'tailscale', 'pair', 'qr', '配对', '二维码', '远程'],
        element: () => <RemoteAccessPage />,
      },
    ],
  },
  {
    heading: '安全',
    sections: [
      {
        id: 'secrets',
        label: '密钥与环境变量',
        Icon: ShieldEllipsis,
        keywords: ['secret', 'env', 'environment', 'token', '密钥', '环境变量', '机密'],
        element: () => <SecretsPage />,
      },
    ],
  },
];

const SECTIONS = GROUPS.flatMap((group) => group.sections);

const SETTINGS_TABS_QUERY = '(max-width: 767px)';

function useMachineNote(): string | undefined {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const { live, teamId } = useLiveData();
  const machinesQ = useMachines(teamId, live);
  const rows = live
    ? (machinesQ.data ?? []).map((m) => m.online)
    : (resolveScenario(searchParams).resources?.machines ?? []).map((m) => m.online === true);
  if (rows.length === 0) return undefined;
  return t('{online}/{total} 台执行机在线', {
    online: rows.filter(Boolean).length,
    total: rows.length,
  });
}

const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const LAYER_ABOVE_SETTINGS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="popover-content"]',
]
  .map((selector) => `${selector}:not([data-closed])`)
  .join(', ');

function trapTab(root: HTMLElement, event: KeyboardEvent, hasLayerAbove: () => boolean): void {
  if (event.key !== 'Tab' || hasLayerAbove() || !root.contains(event.target as Node)) return;
  const tabbable = [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter(
    (el) => el.offsetParent !== null && el.tabIndex >= 0,
  );
  const first = tabbable[0];
  const last = tabbable[tabbable.length - 1];
  if (first === undefined || last === undefined) {
    event.preventDefault();
    return;
  }
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === root)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

const HIDDEN_EMBEDDED_SHELL: EmbeddedShellValue = { titleMetaSlot: null, active: false };

interface ScrollPanelContainer {
  querySelector: (selector: string) => { scrollTop: number } | null;
}

export function planVisitedSettingsPanels(
  visited: readonly SettingsSectionId[],
  current: SettingsSectionId,
): SettingsSectionId[] {
  return visited.includes(current) ? [...visited] : [...visited, current];
}

export function captureSectionScrollTop(
  offsets: Map<string, number>,
  sectionId: string,
  container: ScrollPanelContainer | null,
): void {
  const scroller = container?.querySelector('.overflow-y-auto') ?? null;
  if (scroller === null) return;
  offsets.set(sectionId, scroller.scrollTop);
}

export function restoreSectionScrollTop(
  offsets: Map<string, number>,
  sectionId: string,
  container: ScrollPanelContainer | null,
): void {
  const scroller = container?.querySelector('.overflow-y-auto') ?? null;
  if (scroller === null) return;
  const saved = offsets.get(sectionId);
  if (saved !== undefined) scroller.scrollTop = saved;
}

const SECTION_BY_ID = new Map(SECTIONS.map((entry) => [entry.id, entry]));

const SettingsSectionPane = memo(function SettingsSectionPane({
  entry,
  active,
  shell,
  onMountNode,
  onPanelScroll,
}: {
  entry: Section;
  active: boolean;
  shell: EmbeddedShellValue;
  onMountNode: (id: SettingsSectionId, node: HTMLDivElement | null) => void;
  onPanelScroll: (id: SettingsSectionId, active: boolean, event: UIEvent<HTMLDivElement>) => void;
}) {
  const refCallback = useCallback(
    (node: HTMLDivElement | null) => {
      onMountNode(entry.id, node);
    },
    [entry.id, onMountNode],
  );
  const handleScrollCapture = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      onPanelScroll(entry.id, active, event);
    },
    [entry.id, active, onPanelScroll],
  );
  return (
    <div
      data-settings-panel={entry.id}
      hidden={!active}
      aria-hidden={!active || undefined}
      ref={refCallback}
      onScrollCapture={handleScrollCapture}
      className={active ? 'flex min-h-0 min-w-0 flex-1' : 'hidden'}
    >
      <EmbeddedShell.Provider value={shell}>
        <Suspense fallback={<SettingsPanelFallback />}>{entry.element()}</Suspense>
      </EmbeddedShell.Provider>
    </div>
  );
});

export function SettingsDialog({
  section: sectionParam,
  open = true,
  onClose,
}: {
  section: string;
  open?: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { search, hash, state } = useLocation();
  const navigate = useNavigate();
  const tabs = useMediaQuery(SETTINGS_TABS_QUERY);
  const [matchLabel, setMatchLabel] = useState<string | null>(null);
  const [titleMetaSlot, setTitleMetaSlot] = useState<HTMLElement | null>(null);
  const [breadcrumbTail, setBreadcrumbTail] = useState<SettingsBreadcrumbTail | null>(null);
  const machineNote = useMachineNote();
  const [restoredSection] = useState(() => (sectionParam === '' ? storedSettingsSection() : null));
  const lastShown = useRef<SettingsSectionId | null>(null);
  const movedTo =
    sectionParam === ''
      ? (lastShown.current ?? restoredSection)
      : sectionParam === 'providers' || sectionParam === 'work-routing'
        ? 'routing'
        : sectionParam === 'appearance'
          ? 'account'
          : null;
  const section = SECTIONS.find((s) => s.id === (movedTo ?? sectionParam)) ?? null;
  const shown = section ?? SECTIONS[0];
  const qc = useContext(QueryClientContext) ?? undefined;
  const { live, teamId } = useLiveData();
  const [visitedSections, setVisitedSections] = useState<SettingsSectionId[]>(() =>
    shown === undefined ? [] : [shown.id],
  );
  const panelRefs = useRef<Map<SettingsSectionId, HTMLDivElement | null>>(new Map());
  const scrollOffsetsRef = useRef<Map<string, number>>(new Map());
  const shownId = shown?.id;
  if (shownId !== undefined && !visitedSections.includes(shownId)) {
    setVisitedSections([...visitedSections, shownId]);
  }
  const activeEmbeddedShell = useMemo<EmbeddedShellValue>(
    () => ({ titleMetaSlot, setBreadcrumbTail, active: true }),
    [titleMetaSlot],
  );
  const handleMountPanelNode = useCallback((id: SettingsSectionId, node: HTMLDivElement | null) => {
    panelRefs.current.set(id, node);
  }, []);
  const handlePanelScroll = useCallback(
    (id: SettingsSectionId, isActive: boolean, event: UIEvent<HTMLDivElement>) => {
      if (!isActive) return;
      if (event.target instanceof Element && !event.target.classList.contains('overflow-y-auto')) {
        return;
      }
      captureSectionScrollTop(scrollOffsetsRef.current, id, event.currentTarget);
    },
    [],
  );
  const captureActiveScrollTop = () => {
    if (shownId !== undefined) {
      captureSectionScrollTop(
        scrollOffsetsRef.current,
        shownId,
        panelRefs.current.get(shownId) ?? null,
      );
    }
  };
  useEffect(() => {
    lastShown.current = shownId ?? null;
  }, [shownId]);
  useLayoutEffect(() => {
    if (shownId === undefined) return;
    restoreSectionScrollTop(
      scrollOffsetsRef.current,
      shownId,
      panelRefs.current.get(shownId) ?? null,
    );
  }, [shownId]);
  const handlePrefetchSection = useCallback(
    (id: string) => {
      if (id === shownId) return;
      preloadSettingsSectionModule(id);
      prefetchSettingsSection(id, qc, live ? teamId : undefined);
    },
    [qc, live, teamId, shownId],
  );
  const [opener] = useState<HTMLElement | undefined>(() =>
    document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : undefined,
  );
  const focusRef = useRef<HTMLDivElement>(null);
  const [focusNode, setFocusNode] = useState<HTMLDivElement | null>(null);
  const setFocusRef = useCallback((node: HTMLDivElement | null) => {
    focusRef.current = node;
    setFocusNode(node);
  }, []);
  const searchRef = useRef<HTMLInputElement>(null);
  const layerAbove = useCallback(() => {
    const selfDialog = focusRef.current?.closest('[role="dialog"]') ?? null;
    return [...document.querySelectorAll(LAYER_ABOVE_SETTINGS)].some(
      (el) => el !== selfDialog && el.checkVisibility(),
    );
  }, []);
  useEffect(() => {
    if (focusNode === null) return;
    const onKeyDown = (event: KeyboardEvent) => trapTab(focusNode, event, layerAbove);
    focusNode.addEventListener('keydown', onKeyDown);
    return () => focusNode.removeEventListener('keydown', onKeyDown);
  }, [focusNode, layerAbove]);
  const searchNow = useCallback(() => {
    const input = searchRef.current;
    return input === null || input.offsetParent === null ? null : input;
  }, []);
  useTypeToFocus(searchNow, layerAbove);
  const sectionSearch = useRef(new Map<string, string>());
  useEffect(() => {
    if (shownId !== undefined) sectionSearch.current.set(shownId, search);
  }, [shownId, search]);
  const sectionRootHref = (id: string): To => settingsSectionTo(id, search, '');
  const hrefFor = (id: string): To =>
    settingsSectionTo(id, search, id === shownId ? '' : (sectionSearch.current.get(id) ?? ''));
  const hasSectionSubView = (() => {
    const params = new URLSearchParams(search);
    return params.has('item') || params.has('tab');
  })();
  const scrollActivePanelToTop = () => {
    if (shownId === undefined) return;
    const scroller = panelRefs.current.get(shownId)?.querySelector('.overflow-y-auto') ?? null;
    if (scroller !== null) scroller.scrollTop = 0;
  };
  useEffect(() => {
    if (movedTo !== null)
      navigate({ pathname: `${SETTINGS_HREF}/${movedTo}`, search, hash }, { replace: true, state });
  }, [movedTo, navigate, search, hash, state]);
  const groups: SettingsNavGroup[] = GROUPS.map((group) => ({
    heading: group.heading === null ? null : t(group.heading),
    items: group.sections.map((s) => ({
      id: s.id,
      label: t(s.label),
      Icon: s.Icon,
      ...(s.id === 'machines' && machineNote !== undefined ? { note: machineNote } : {}),
    })),
  }));
  const searchField = (
    <SettingsSearch
      inputRef={searchRef}
      sections={SECTIONS.map((s) => ({
        id: s.id,
        label: t(s.label),
        Icon: s.Icon,
        keywords: s.keywords ?? [],
      }))}
      onPick={(pick) => {
        safeSetItem(SETTINGS_SECTION_STORAGE_KEY, pick.section);
        navigate(hrefFor(pick.section), { replace: true });
        setMatchLabel(pick.row);
      }}
    />
  );
  const orderedPanelIds =
    shown === undefined ? [] : planVisitedSettingsPanels(visitedSections, shown.id);
  const closeButton = (
    <IconTooltip
      label={t('关闭设置')}
      side="bottom"
      trigger={
        <Button
          variant="ghost"
          size="icon-sm"
          className="max-sm:-mr-2 max-sm:size-11 pointer-coarse:-mr-2 pointer-coarse:size-11"
          onClick={onClose}
        />
      }
    >
      <X />
    </IconTooltip>
  );
  const panelsBody = (
    <SettingsMatchProvider value={matchLabel}>
      {orderedPanelIds.map((panelId) => {
        const entry = SECTION_BY_ID.get(panelId);
        if (entry === undefined) return null;
        const active = shown !== undefined && entry.id === shown.id;
        return (
          <SettingsSectionPane
            key={entry.id}
            entry={entry}
            active={active}
            shell={active ? activeEmbeddedShell : HIDDEN_EMBEDDED_SHELL}
            onMountNode={handleMountPanelNode}
            onPanelScroll={handlePanelScroll}
          />
        );
      })}
    </SettingsMatchProvider>
  );
  return (
    <DialogShell
      bare
      open={open}
      title={t('设置')}
      zIndex="calc(var(--z-narrow-chrome) + 2)"
      initialFocus={focusRef}
      returnFocusTo={opener}
      width={tabs ? 'auto' : 'var(--settings-w)'}
      height={tabs ? '100dvh' : 'var(--settings-h)'}
      backdropClassName="settings-sheet-backdrop"
      className={
        tabs
          ? 'settings-sheet-panel desktop-titlebar-overlay inset-0! top-0! left-0! max-h-none! translate-x-0! translate-y-0! rounded-none! bg-background! pb-[env(safe-area-inset-bottom)] text-foreground shadow-none!'
          : 'settings-sheet-panel rounded-(--radius-window)! bg-canvas! text-foreground'
      }
      onBackdropClick={onClose}
      onClose={(details) => {
        if (details?.reason === 'outside-press') return;
        if (details?.reason === 'escape-key') {
          const selfDialog = focusRef.current?.closest('[role="dialog"]') ?? null;
          const nestedOpen = [...document.querySelectorAll('[data-open]')].some(
            (el) =>
              el !== selfDialog &&
              el.getAttribute('data-slot') !== 'dialog-overlay' &&
              el.closest('[data-slot="tooltip-content"]') === null &&
              el.querySelector('[data-slot="tooltip-content"]') === null &&
              el.checkVisibility(),
          );
          if (nestedOpen || layerAbove()) {
            cancelDialogEscape(details);
            return;
          }
          if (keepDialogOnEscape(details, focusRef.current)) return;
        }
        onClose();
      }}
    >
      <div
        ref={setFocusRef}
        tabIndex={-1}
        className={
          tabs ? 'flex min-h-0 flex-1 flex-col outline-none' : 'flex min-h-0 flex-1 outline-none'
        }
      >
        {tabs && (
          <header
            data-testid="settings-title"
            data-tauri-drag-region="deep"
            className="desktop-titlebar-head flex h-11 flex-none items-center justify-between gap-2 pr-3 pl-4"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <h1 className="m-0 flex-none text-title font-title text-foreground">{t('设置')}</h1>
              {shown !== undefined && (
                <>
                  <span aria-hidden="true" className="flex-none text-ui text-content-secondary">
                    ·
                  </span>
                  <h2
                    data-testid="settings-head"
                    className="m-0 min-w-0 truncate text-title font-title text-foreground"
                  >
                    {t(shown.label)}
                  </h2>
                  <div
                    ref={setTitleMetaSlot}
                    className="flex flex-none items-center empty:hidden"
                  />
                </>
              )}
            </div>
            {closeButton}
          </header>
        )}
        {!tabs && (
          <div
            onClickCapture={(event) => {
              if (
                event.target instanceof Element &&
                event.target.closest(
                  '[data-testid="settings-search"], [data-testid="settings-search-results"]',
                ) !== null
              ) {
                return;
              }
              setMatchLabel((prev) => (prev === null ? prev : null));
              captureActiveScrollTop();
              storePickedSection(event.target);
            }}
            className="w-(--settings-nav-w) flex-none"
          >
            <SettingsNav
              groups={groups}
              current={shown?.id ?? null}
              hrefFor={hrefFor}
              search={searchField}
              onPrefetch={handlePrefetchSection}
              footer={<SettingsVersionFooter />}
            />
          </div>
        )}
        <div
          data-testid="settings-content"
          data-slot={tabs ? undefined : 'sheet'}
          onPointerDownCapture={() => setMatchLabel((prev) => (prev === null ? prev : null))}
          className={
            tabs
              ? 'flex min-h-0 min-w-0 flex-auto flex-col'
              : `${SHEET} my-(--sheet-inset) mr-(--sheet-inset) flex-auto flex-col`
          }
        >
          {tabs ? (
            <>
              <div
                onClickCapture={(event) => {
                  if (
                    event.target instanceof Element &&
                    event.target.closest(
                      '[data-testid="settings-search"], [data-testid="settings-search-results"]',
                    ) !== null
                  ) {
                    return;
                  }
                  setMatchLabel((prev) => (prev === null ? prev : null));
                  captureActiveScrollTop();
                  storePickedSection(event.target);
                }}
                className="flex flex-none flex-col gap-2 pt-3"
              >
                <div className="px-4">{searchField}</div>
                <SettingsTabStrip
                  groups={groups}
                  current={shown?.id ?? null}
                  hrefFor={hrefFor}
                  onPrefetch={handlePrefetchSection}
                />
              </div>
              {shown !== undefined && (
                <div className="flex flex-none items-center gap-3 px-4 pt-4 pb-3">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <h2
                      data-testid="settings-head"
                      className="m-0 min-w-0 truncate text-title font-title text-foreground"
                    >
                      {t(shown.label)}
                    </h2>
                    <div
                      ref={setTitleMetaSlot}
                      className="flex flex-none items-center empty:hidden"
                    />
                  </div>
                </div>
              )}
            </>
          ) : (
            <header
              data-testid="settings-title"
              className="flex h-12 flex-none items-center gap-2 pr-3 pl-4"
            >
              <nav aria-label={t('设置路径')} className="flex min-w-0 items-center gap-1.5 text-ui">
                <Link
                  to={sectionRootHref('account')}
                  data-testid="settings-breadcrumb-root"
                  onClick={() => {
                    setMatchLabel(null);
                    setBreadcrumbTail(null);
                    safeSetItem(SETTINGS_SECTION_STORAGE_KEY, 'account');
                    scrollActivePanelToTop();
                  }}
                  className="inline-flex min-h-6 flex-none items-center rounded-(--radius-tile) px-1 text-ui font-normal text-content-secondary no-underline transition-colors hover:text-foreground"
                >
                  {t('设置')}
                </Link>
                {shown !== undefined && (
                  <>
                    <span
                      aria-hidden="true"
                      className="flex-none text-ui text-content-secondary select-none"
                    >
                      /
                    </span>
                    {breadcrumbTail === null ? (
                      <h2
                        data-testid="settings-head"
                        aria-current={hasSectionSubView ? undefined : 'page'}
                        className="m-0 min-w-0 truncate text-ui font-medium text-foreground"
                      >
                        {hasSectionSubView ? (
                          <Link
                            to={sectionRootHref(shown.id)}
                            onClick={() => {
                              setMatchLabel(null);
                              safeSetItem(SETTINGS_SECTION_STORAGE_KEY, shown.id);
                              scrollActivePanelToTop();
                            }}
                            className="inline-flex min-h-6 items-center rounded-(--radius-tile) px-1 text-inherit no-underline transition-colors hover:text-foreground"
                          >
                            {t(shown.label)}
                          </Link>
                        ) : (
                          t(shown.label)
                        )}
                      </h2>
                    ) : (
                      <>
                        <Link
                          to={sectionRootHref(shown.id)}
                          data-testid="settings-breadcrumb-section"
                          onClick={() => {
                            setMatchLabel(null);
                            breadcrumbTail.onBack?.();
                            setBreadcrumbTail(null);
                            scrollActivePanelToTop();
                          }}
                          className="inline-flex min-h-6 min-w-0 items-center truncate rounded-(--radius-tile) px-1 text-ui font-normal text-content-secondary no-underline transition-colors hover:text-foreground"
                        >
                          {t(shown.label)}
                        </Link>
                        <span
                          aria-hidden="true"
                          className="flex-none text-ui text-content-secondary select-none"
                        >
                          /
                        </span>
                        <h2
                          data-testid="settings-head"
                          aria-current="page"
                          className="m-0 min-w-0 truncate text-ui font-medium text-foreground"
                        >
                          {breadcrumbTail.label}
                        </h2>
                      </>
                    )}
                  </>
                )}
              </nav>
              <div ref={setTitleMetaSlot} className="flex flex-none items-center empty:hidden" />
              <div className="ml-auto flex flex-none items-center">{closeButton}</div>
            </header>
          )}
          <div
            data-testid="settings-body"
            className={tabs ? 'flex min-h-0 flex-auto' : 'flex min-h-0 flex-auto pt-3'}
          >
            {panelsBody}
          </div>
          {tabs && shown?.id === 'account' && (
            <div data-testid="settings-version-footer" className="flex-none px-4 py-3 empty:hidden">
              <SettingsVersionFooter />
            </div>
          )}
        </div>
      </div>
    </DialogShell>
  );
}
