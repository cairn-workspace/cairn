import { AGENT_BROWSER_IDLE_HANDBACK_MS, type ComputerRecord } from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import {
  ArrowLeft,
  ArrowRight,
  Globe,
  Lock,
  Maximize2,
  Minimize2,
  Plus,
  RotateCw,
  Search,
  X,
} from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  acquireComputerControl,
  releaseComputerControl,
  renewComputerControl,
  sendBrowserAction,
} from '../api/computer-screen.js';
import { useComputers } from '../api/hooks.js';
import { refreshQueries } from '../api/invalidate.js';
import { useLiveData } from '../api/provider.js';
import { ICON_BTN, IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { useFocusReturn } from '../hooks/focus-return.js';
import { useI18n } from '../i18n/provider.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import { sameSurfaceTo } from '../nav/app-nav.js';
import {
  type BrowserLiveStatus,
  BrowserLiveView,
  type BrowserTab,
  releaseBrowserStream,
} from './browser-live-view.js';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM } from './file-pane.js';
import { THREAD_PARAM, VIEW_PARAM } from './thread-copy.js';

const RENEW_MS = 15_000;
const IDLE_CHECK_MS = 5_000;
const COMPUTERS_REFRESH_MS = 3_000;
const BROWSER_PANE = 'browser';
const TAKE_OVER_STATE = 'browserTakeOver';

const heldLeases = new Map<string, { leaseId: string; expiresAt: number }>();
const leaseListeners = new Set<() => void>();

function notifyLeaseListeners(): void {
  for (const listener of leaseListeners) listener();
}

export function registerBrowserLease(
  computerId: string,
  lease: { leaseId: string; expiresAt: number },
): void {
  heldLeases.set(computerId, lease);
  notifyLeaseListeners();
}

export function getHeldLease(computerId: string | null): string | null {
  if (computerId === null) return null;
  const entry = heldLeases.get(computerId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    heldLeases.delete(computerId);
    return null;
  }
  return entry.leaseId;
}

export function releaseBrowserPaneResources(
  teamId?: string,
  computerId?: string | null,
  onReleaseLease?: (teamId: string, computerId: string, leaseId: string) => void,
): void {
  releaseBrowserStream(computerId ?? undefined);
  const targets =
    computerId !== undefined && computerId !== null
      ? (() => {
          const entry = heldLeases.get(computerId);
          return entry ? [[computerId, entry] as const] : [];
        })()
      : [...heldLeases.entries()];
  let changed = false;
  for (const [id, entry] of targets) {
    heldLeases.delete(id);
    changed = true;
    if (teamId !== undefined) {
      if (onReleaseLease !== undefined) onReleaseLease(teamId, id, entry.leaseId);
      else void releaseComputerControl(teamId, id, entry.leaseId).catch(() => undefined);
    }
  }
  if (changed) notifyLeaseListeners();
}

export const BrowserPaneActiveContext = createContext(true);

export function useAgentBrowser(options?: {
  poll?: boolean;
  enabled?: boolean;
}): ComputerRecord | null {
  const { live, teamId } = useLiveData();
  const enabled = options?.enabled ?? true;
  const poll = options?.poll ?? false;
  const computersQ = useComputers(teamId, live && enabled, poll ? COMPUTERS_REFRESH_MS : false);
  return (
    computersQ.data?.find(
      (computer) => computer.kind === 'browser' && computer.state === 'running',
    ) ?? null
  );
}

export function useCanTakeOverBrowser(): boolean {
  return true;
}

export function useOpenBrowserPane(): (takeOver: boolean) => void {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return (takeOver) => {
    const target = sameSurfaceTo({ pathname, search }, (params) => {
      for (const key of [
        THREAD_PARAM,
        VIEW_PARAM,
        ARTIFACT_PARAM,
        ARTIFACT_NAME_PARAM,
        'tab',
        'machine',
      ])
        params.delete(key);
      params.set('pane', BROWSER_PANE);
      return params;
    });
    navigate(target, { replace: true, state: takeOver ? { [TAKE_OVER_STATE]: true } : null });
  };
}

function takeOverRequested(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    (state as Record<string, unknown>)[TAKE_OVER_STATE] === true
  );
}

export function useBrowserControl(teamId: string | undefined, computer: ComputerRecord | null) {
  const qc = useQueryClient();
  const computerId = computer?.id ?? null;
  const [leaseId, setLeaseIdState] = useState<string | null>(() => getHeldLease(computerId));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [handedBack, setHandedBack] = useState(false);
  const lastInput = useRef(Date.now());

  const setLeaseId = (next: { leaseId: string; expiresAt: number } | null) => {
    if (computerId !== null) {
      if (next === null) heldLeases.delete(computerId);
      else heldLeases.set(computerId, next);
      notifyLeaseListeners();
    }
    setLeaseIdState(next?.leaseId ?? null);
  };

  useEffect(() => {
    const sync = () => setLeaseIdState(getHeldLease(computerId));
    sync();
    leaseListeners.add(sync);
    return () => {
      leaseListeners.delete(sync);
    };
  }, [computerId]);

  const holder = computer?.controlHolder ?? null;
  const previousHolder = useRef(holder);
  useEffect(() => {
    const was = previousHolder.current;
    previousHolder.current = holder;
    if (computerId === null || was !== 'user' || holder === 'user') return;
    heldLeases.delete(computerId);
    setLeaseIdState(null);
  }, [computerId, holder]);

  const refresh = () => refreshQueries(qc, { queryKey: ['computers', teamId] });

  const giveBack = () => {
    if (teamId === undefined || computerId === null || leaseId === null || busy) return;
    setBusy(true);
    void releaseComputerControl(teamId, computerId, leaseId)
      .catch(() => undefined)
      .then(() => {
        setLeaseId(null);
        setHandedBack(true);
        return refresh();
      })
      .finally(() => setBusy(false));
  };

  const take = () => {
    if (teamId === undefined || computerId === null || leaseId !== null || busy) return;
    setBusy(true);
    setFailed(false);
    setHandedBack(false);
    void acquireComputerControl(teamId, computerId)
      .then((lease) => {
        lastInput.current = Date.now();
        setLeaseId({ leaseId: lease.leaseId, expiresAt: lease.expiresAt });
        return refresh();
      })
      .catch(() => setFailed(true))
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    if (teamId === undefined || computerId === null || leaseId === null) return;
    const ping = () => {
      void renewComputerControl(teamId, computerId, leaseId)
        .then((lease) => {
          heldLeases.set(computerId, { leaseId: lease.leaseId, expiresAt: lease.expiresAt });
        })
        .catch(() => {
          heldLeases.delete(computerId);
          setLeaseIdState(null);
        });
    };
    ping();
    const renew = window.setInterval(ping, RENEW_MS);
    return () => window.clearInterval(renew);
  }, [teamId, computerId, leaseId]);

  const latestGiveBack = useRef(giveBack);
  latestGiveBack.current = giveBack;
  useEffect(() => {
    if (leaseId === null) return;
    const idle = window.setInterval(() => {
      if (Date.now() - lastInput.current >= AGENT_BROWSER_IDLE_HANDBACK_MS)
        latestGiveBack.current();
    }, IDLE_CHECK_MS);
    return () => window.clearInterval(idle);
  }, [leaseId]);

  return {
    leaseId,
    busy,
    failed,
    handedBack,
    take,
    giveBack,
    touched: () => {
      lastInput.current = Date.now();
    },
  };
}

function hostOf(url: string | null): string | null {
  if (url === null || !URL.canParse(url)) return url;
  const parsed = new URL(url);
  return parsed.protocol === 'about:'
    ? null
    : `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
}

function normalizeNavUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (
    /^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#].*)?$/i.test(trimmed) ||
    /^localhost(?::\d+)?/i.test(trimmed)
  ) {
    return `https://${trimmed}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}

// The toolbar's icon buttons are chrome icon plates (D4); hover and press come from the shared plate rules.
const TOOLBAR_ICON_BTN = cn(
  ICON_BTN,
  'pointer-coarse:size-11 disabled:cursor-default disabled:opacity-35',
);

// The Coordinator's browser and who holds it. The 电脑 tab draws its frame (`BrowserPane`) and its status and 接管
// (`BrowserControls`) in different rows, so both read this one state.
export function useBrowserPane(active?: boolean) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const contextActive = useContext(BrowserPaneActiveContext);
  const computer = useAgentBrowser({ poll: active ?? contextActive });
  const control = useBrowserControl(teamId, computer);
  const canTakeOver = useCanTakeOverBrowser();
  const [status, setStatus] = useState<BrowserLiveStatus>('connecting');
  const online = computer?.machine.online === true && computer.state !== 'failed';
  const held = control.leaseId !== null;
  const waiting = computer?.handoffReason != null && !held;
  const closed = status === 'closed' || status === 'outdated';
  const statusLine = !online
    ? t('电脑离线')
    : control.failed
      ? t('未能接管，电脑没有响应')
      : held
        ? t('你在操作，Coordinator 先等着')
        : waiting
          ? t('需要你登录')
          : status === 'closed'
            ? t('浏览器已关闭')
            : control.handedBack
              ? t('你已交还 · Coordinator 已继续')
              : t('只看画面，Coordinator 照常工作');
  return {
    teamId,
    computer,
    control,
    canTakeOver,
    setStatus,
    online,
    held,
    waiting,
    closed,
    statusLine,
  };
}

export type BrowserPaneState = ReturnType<typeof useBrowserPane>;

// The browser's one-line status, for the runner's name row. A narrow window cannot take over, so the line says
// where to do it instead.
export function BrowserStatus({ pane }: { pane: BrowserPaneState }) {
  const { t } = useI18n();
  const { control, canTakeOver, online, held, waiting, closed } = pane;
  const elsewhere = !canTakeOver && online && !held && !closed && !waiting && !control.failed;
  const line = elsewhere ? t('在桌面端或更宽的窗口里接管') : pane.statusLine;
  return (
    <span
      data-testid="browser-pane-status"
      data-held={held ? 'true' : 'false'}
      title={line}
      className="flex h-8 items-center gap-2 text-ui whitespace-nowrap text-content-secondary"
    >
      {waiting && online && (
        <span
          aria-hidden="true"
          data-slot="needs-you-dot"
          className="size-1.5 flex-none rounded-full bg-(--card-button)"
        />
      )}
      {line}
    </span>
  );
}

// 接管/交还 for the Coordinator's browser, in the runner's name row.
export function BrowserAction({ pane }: { pane: BrowserPaneState }) {
  const { t } = useI18n();
  const { control, canTakeOver, online, held, waiting, closed } = pane;
  if (!(held || (!closed && canTakeOver) || !online)) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant={held || waiting ? 'primary' : 'secondary'}
      data-testid="browser-pane-control"
      data-held={held ? 'true' : 'false'}
      disabled={!online || control.busy || (!held && !canTakeOver)}
      className="flex-none px-3 pointer-coarse:h-11 pointer-coarse:px-4"
      onClick={held ? control.giveBack : control.take}
    >
      {held ? t('交还') : t('接管')}
    </Button>
  );
}

/**
 * Coordinator's browser in the 电脑 tab's screen frame (plan S7): a 16:10 sheet inside the drawer sheet, the same box
 * as a desktop frame, holding the tab strip, the toolbar and the live page letterboxed under them.
 */
export function BrowserPane({
  pane,
  wide,
  onToggleWide,
}: {
  pane: BrowserPaneState;
  wide: boolean;
  onToggleWide: () => void;
}) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const { teamId, computer, control, canTakeOver, online, setStatus } = pane;
  const [url, setUrl] = useState<string | null>(null);
  const [tabs, setTabs] = useState<BrowserTab[]>([]);
  const [editingUrl, setEditingUrl] = useState(false);
  const [draftUrl, setDraftUrl] = useState('');
  const wantsTakeOver = takeOverRequested(location.state);
  const pageRef = useRef<HTMLDivElement>(null);
  useFocusReturn(editingUrl, () => pageRef.current);

  useEffect(() => {
    if (!wantsTakeOver || computer === null) return;
    navigate(sameSurfaceTo(location), { replace: true, state: null });
    if (canTakeOver) control.take();
  });

  const host = hostOf(url);
  const secure = url?.startsWith('https://') === true;
  const runAction = (action: Parameters<typeof sendBrowserAction>[2]) => {
    if (teamId === undefined || computer === null || !online) return;
    void sendBrowserAction(teamId, computer.id, action).catch(() => undefined);
  };

  if (computer === null) return null;
  return (
    <div
      data-testid="browser-pane-frame"
      className="flex aspect-[16/10] w-full min-w-0 flex-none flex-col overflow-hidden rounded-(--radius-sheet) bg-background p-1 shadow-(--sheet-edge) max-sm:aspect-auto max-sm:min-h-[60dvh] max-sm:flex-1"
    >
      {tabs.length > 1 && (
        <div
          role="tablist"
          aria-label={t('浏览器标签页')}
          data-testid="browser-pane-tabs"
          className="flex min-h-9 flex-none items-center gap-1 overflow-x-auto overflow-y-hidden p-1 pointer-coarse:min-h-12 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {tabs.map((tab) => (
            <div
              key={tab.id}
              role="presentation"
              className="group/btab relative flex max-w-40 min-w-24 flex-none items-center"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab.active}
                data-testid={`browser-tab-${tab.id}`}
                onClick={() => runAction({ action: 'tab_select', target: tab.id })}
                className={cn(
                  'flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-(--radius-control) border-0 px-2 pr-6 text-left text-caption pointer-coarse:h-11 pointer-coarse:pr-8',
                  tab.active
                    ? 'bg-(--select-fill) font-medium text-foreground shadow-(--select-edge)'
                    : 'bg-transparent text-content-secondary hover:text-foreground',
                )}
              >
                <Globe className="size-3.5 flex-none text-content-secondary" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{tab.title}</span>
              </button>
              <IconTooltip
                label={t('关闭标签页')}
                side="bottom"
                trigger={
                  <button
                    type="button"
                    aria-label={t('关闭标签页')}
                    data-testid={`browser-tab-close-${tab.id}`}
                    onClick={() => runAction({ action: 'tab_close', target: tab.id })}
                    className="icon-plate absolute top-1/2 right-1 grid size-4.5 -translate-y-1/2 cursor-pointer place-items-center rounded-(--radius-tile) border-0 bg-transparent p-0 text-content-secondary opacity-0 group-hover/btab:opacity-100 hover:text-foreground focus-visible:opacity-100 pointer-coarse:size-7 pointer-coarse:opacity-100 pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
                  />
                }
              >
                <X className="size-3" aria-hidden />
              </IconTooltip>
            </div>
          ))}
          <IconTooltip
            label={t('新建标签页')}
            side="bottom"
            trigger={
              <button
                type="button"
                data-testid="browser-new-tab"
                aria-label={t('新建标签页')}
                onClick={() => runAction({ action: 'tab_new' })}
                className={TOOLBAR_ICON_BTN}
              />
            }
          >
            <Plus className="size-4" aria-hidden />
          </IconTooltip>
        </div>
      )}
      <form
        data-testid="browser-pane-toolbar"
        className="flex min-h-9.5 flex-none items-center gap-1 px-1 py-1 pointer-coarse:min-h-11"
        onSubmit={(event) => {
          event.preventDefault();
          const target = normalizeNavUrl(draftUrl);
          if (target !== '') runAction({ action: 'open', url: target });
          setEditingUrl(false);
          (event.currentTarget.querySelector('input') as HTMLInputElement | null)?.blur();
        }}
      >
        <IconTooltip
          label={t('后退')}
          side="bottom"
          trigger={
            <button
              type="button"
              data-testid="browser-back"
              disabled={!online}
              aria-label={t('后退')}
              onClick={() => runAction({ action: 'back' })}
              className={TOOLBAR_ICON_BTN}
            />
          }
        >
          <ArrowLeft className="size-4" aria-hidden />
        </IconTooltip>
        <IconTooltip
          label={t('前进')}
          side="bottom"
          trigger={
            <button
              type="button"
              data-testid="browser-forward"
              disabled={!online}
              aria-label={t('前进')}
              onClick={() => runAction({ action: 'forward' })}
              className={TOOLBAR_ICON_BTN}
            />
          }
        >
          <ArrowRight className="size-4" aria-hidden />
        </IconTooltip>
        <IconTooltip
          label={t('刷新')}
          side="bottom"
          trigger={
            <button
              type="button"
              data-testid="browser-reload"
              disabled={!online}
              aria-label={t('刷新')}
              onClick={() => runAction({ action: 'reload' })}
              className={TOOLBAR_ICON_BTN}
            />
          }
        >
          <RotateCw className="size-3.5" aria-hidden />
        </IconTooltip>
        <label
          data-testid="browser-pane-url"
          data-slot="browser-omnibox"
          title={url ?? undefined}
          className="flex h-7.5 min-w-0 flex-1 cursor-text items-center gap-1.5 rounded-full bg-(--select-fill) px-2.5 shadow-(--select-edge) pointer-coarse:h-10"
        >
          {secure && !editingUrl ? (
            <Lock aria-hidden className="size-3 flex-none text-content-secondary" />
          ) : (
            <Search aria-hidden className="size-3 flex-none text-content-secondary" />
          )}
          <input
            data-testid="browser-address-input"
            aria-label={t('搜索或输入网址')}
            spellCheck={false}
            autoComplete="off"
            value={editingUrl ? draftUrl : host === null ? '' : truncateMiddle(host, 60)}
            placeholder={t('搜索或输入网址')}
            onChange={(event) => setDraftUrl(event.target.value)}
            onFocus={(event) => {
              setDraftUrl(url ?? '');
              setEditingUrl(true);
              const field = event.target;
              queueMicrotask(() => field.select());
            }}
            onBlur={() => setEditingUrl(false)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setEditingUrl(false);
                event.currentTarget.blur();
              }
            }}
            className="h-full min-w-0 flex-1 truncate border-0 bg-transparent text-ui text-foreground outline-none placeholder:text-content-secondary"
          />
        </label>
        <IconTooltip
          label={wide ? t('收起浏览器宽度') : t('展开浏览器')}
          side="bottom"
          trigger={
            <button
              type="button"
              data-testid="browser-expand-wide"
              aria-pressed={wide}
              aria-label={wide ? t('收起浏览器宽度') : t('展开浏览器')}
              onClick={onToggleWide}
              className={cn(TOOLBAR_ICON_BTN, 'max-sm:hidden')}
            />
          }
        >
          {wide ? (
            <Minimize2 className="size-3.5" aria-hidden />
          ) : (
            <Maximize2 className="size-3.5" aria-hidden />
          )}
        </IconTooltip>
      </form>
      <div
        ref={pageRef}
        tabIndex={-1}
        data-testid="browser-pane-page"
        className="flex min-h-0 w-full flex-1 overflow-hidden rounded-(--radius-tile) bg-group"
      >
        {teamId !== undefined && (
          <BrowserLiveView
            key={computer.id}
            teamId={teamId}
            computer={computer}
            leaseId={online ? control.leaseId : null}
            onStatus={setStatus}
            onUrl={setUrl}
            onTabs={setTabs}
            onInput={control.touched}
          />
        )}
      </div>
    </div>
  );
}
