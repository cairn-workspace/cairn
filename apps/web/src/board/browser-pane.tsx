import { AGENT_BROWSER_IDLE_HANDBACK_MS, type ComputerRecord } from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { ArrowLeft, ArrowRight, Globe, Lock, Plus, RotateCw, Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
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
import { isDesktopShell } from '../desktop-shell.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import { safeLocalStorage, safeSetItem } from '../safe-storage.js';
import {
  type BrowserLiveStatus,
  BrowserLiveView,
  type BrowserTab,
  releaseBrowserStream,
} from './browser-live-view.js';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM } from './file-pane.js';
import { THREAD_PARAM, VIEW_PARAM } from './thread-copy.js';
import { useMediaQuery } from './use-narrow.js';

const RENEW_MS = 15_000;
const IDLE_CHECK_MS = 5_000;
const COMPUTERS_REFRESH_MS = 3_000;
const TAKE_OVER_QUERY = '(min-width: 768px)';
const BROWSER_PANE = 'browser';
const TAKE_OVER_STATE = 'browserTakeOver';

const SEEN_KEY = 'cairn.browser-entry-seen';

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

export function useBrowserDot(
  stream: readonly ChiefStreamItem[],
  browser: ComputerRecord | null,
  open: boolean,
): 'none' | 'new' | 'needs-you' {
  const latest = stream.findLast((item) => item.kind === 'browser-entry');
  const latestKey = latest?.kind === 'browser-entry' ? `${latest.id}:${latest.url}` : null;
  const [seen, setSeen] = useState(() => safeLocalStorage()?.getItem(SEEN_KEY) ?? null);
  useEffect(() => {
    if (!open || latestKey === null || latestKey === seen) return;
    safeSetItem(SEEN_KEY, latestKey);
    setSeen(latestKey);
  }, [open, latestKey, seen]);
  if (browser === null) return 'none';
  if (browser.handoffReason !== null && browser.controlHolder !== 'user') return 'needs-you';
  return !open && latestKey !== null && latestKey !== seen ? 'new' : 'none';
}

export function useAgentBrowser(): ComputerRecord | null {
  const { live, teamId } = useLiveData();
  const computersQ = useComputers(teamId, live, COMPUTERS_REFRESH_MS);
  return computersQ.data?.find((computer) => computer.kind === 'browser') ?? null;
}

export function useCanTakeOverBrowser(): boolean {
  const wide = useMediaQuery(TAKE_OVER_QUERY);
  return wide || isDesktopShell();
}

export function useOpenBrowserPane(): (takeOver: boolean) => void {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return (takeOver) => {
    const params = new URLSearchParams(search);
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
    navigate(
      { pathname, search: `?${params.toString()}` },
      { replace: true, state: takeOver ? { [TAKE_OVER_STATE]: true } : null },
    );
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
  'disabled:cursor-default disabled:opacity-35 focus-visible:ring-2 focus-visible:ring-(--focus-ring) focus-visible:outline-none',
);

/**
 * Coordinator's browser in the 电脑 tab's screen frame (plan S7): a sheet inside the drawer sheet holding the tab strip,
 * the toolbar and the live page at 16:10, with its status strip and 接管/交还 under it.
 */
export function BrowserPane() {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const location = useLocation();
  const navigate = useNavigate();
  const computer = useAgentBrowser();
  const control = useBrowserControl(teamId, computer);
  const canTakeOver = useCanTakeOverBrowser();
  const [url, setUrl] = useState<string | null>(null);
  const [tabs, setTabs] = useState<BrowserTab[]>([]);
  const [editingUrl, setEditingUrl] = useState(false);
  const [draftUrl, setDraftUrl] = useState('');
  const [status, setStatus] = useState<BrowserLiveStatus>('connecting');
  const wantsTakeOver = takeOverRequested(location.state);

  useEffect(() => {
    if (!wantsTakeOver || computer === null) return;
    navigate(
      { pathname: location.pathname, search: location.search },
      { replace: true, state: null },
    );
    if (canTakeOver) control.take();
  });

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
  const host = hostOf(url);
  const secure = url?.startsWith('https://') === true;
  const runAction = (action: Parameters<typeof sendBrowserAction>[2]) => {
    if (teamId === undefined || computer === null || !online) return;
    void sendBrowserAction(teamId, computer.id, action).catch(() => undefined);
  };

  if (computer === null) return null;
  return (
    <>
      <div
        data-testid="browser-pane-frame"
        className="flex min-w-0 flex-none flex-col overflow-hidden rounded-(--radius-sheet) bg-background p-1 shadow-(--sheet-edge)"
      >
        {tabs.length > 1 && (
          <div
            role="tablist"
            aria-label={t('浏览器标签页')}
            data-testid="browser-pane-tabs"
            className="flex h-9 flex-none items-center gap-1 overflow-x-auto overflow-y-hidden p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
                    'flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-(--radius-control) border-0 px-2 pr-6 text-left text-caption',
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
                      className="icon-plate absolute top-1/2 right-1 grid size-4.5 -translate-y-1/2 cursor-pointer place-items-center rounded-(--cds-radius-md) border-0 bg-transparent p-0 text-content-secondary opacity-0 group-hover/btab:opacity-100 hover:text-foreground focus-visible:opacity-100"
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
          className="flex h-9.5 flex-none items-center gap-1 px-1 py-1"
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
            title={url ?? undefined}
            className="flex h-7.5 min-w-0 flex-1 cursor-text items-center gap-1.5 rounded-(--radius-button) bg-(--select-fill) px-2.5 shadow-(--select-edge) focus-within:ring-1 focus-within:ring-(--focus-ring)"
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
          <span className="max-w-32 truncate px-1 text-ui text-content-secondary">
            {computer.machine.name}
          </span>
        </form>
        <div
          data-testid="browser-pane-page"
          className="flex aspect-[16/10] w-full flex-none overflow-hidden rounded-(--radius-tile) bg-(--screen-letterbox)"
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
      <div
        data-testid="browser-pane-strip"
        data-held={held ? 'true' : 'false'}
        className="flex min-h-11 flex-none flex-wrap items-center gap-x-3 gap-y-1 py-1.5 pl-3"
      >
        {waiting && online && (
          <span
            aria-hidden="true"
            data-slot="needs-you-dot"
            className="size-1.5 flex-none rounded-full bg-(--card-button)"
          />
        )}
        <span
          data-testid="browser-pane-status"
          className="min-w-0 flex-1 truncate text-ui text-content-secondary"
        >
          {statusLine}
        </span>
        {!canTakeOver && online && !held && !closed && (
          <span className="basis-full text-ui text-content-secondary">
            {t('在桌面端或更宽的窗口里接管')}
          </span>
        )}
        {(held || (!closed && canTakeOver) || !online) && (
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
        )}
      </div>
    </>
  );
}

export function BrowserGlobeButton({
  open,
  onToggle,
  round = false,
  dot,
}: {
  open: boolean;
  onToggle: () => void;
  round?: boolean;
  dot: 'none' | 'new' | 'needs-you';
}) {
  const { t } = useI18n();
  const label = dot === 'needs-you' ? t('浏览器，需要你登录') : t('Coordinator 的浏览器');
  return (
    <IconTooltip
      label={label}
      side="bottom"
      trigger={
        <Button
          variant="ghost"
          size="icon"
          aria-pressed={open}
          data-testid="browser-toggle"
          data-dot={dot}
          onClick={onToggle}
          className={cn(
            'relative text-content-secondary hover:text-foreground aria-pressed:bg-(--hover-1) aria-pressed:text-foreground',
            round &&
              'size-11.5 rounded-full bg-popover text-foreground shadow-(--e2) hover:bg-popover dark:hover:bg-popover aria-pressed:bg-(--hover-1) dark:aria-pressed:bg-(--hover-1)',
          )}
        />
      }
    >
      <Globe aria-hidden="true" className={round ? 'size-5.5' : undefined} />
      {dot !== 'none' && (
        <span
          aria-hidden="true"
          data-slot={dot === 'needs-you' ? 'needs-you-dot' : 'browser-new-dot'}
          className={cn(
            'absolute size-1.75 rounded-full',
            round ? 'top-2.5 right-2.5' : 'top-1 right-1',
            dot === 'needs-you' ? 'bg-(--card-button)' : 'bg-running',
          )}
        />
      )}
    </IconTooltip>
  );
}
