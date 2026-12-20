import { cn } from 'cn';
import { X } from 'lucide-react';
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useI18n } from '../i18n/provider.js';
import { hasBlockingLayer } from '../keymap/keymap.js';
import { safeLocalStorage, safeSetItem } from '../safe-storage.js';
import { getTabbableElements, trapDialogTab } from './focus-trap.js';
import { IconTooltip } from './icon-tooltip.js';
import {
  clampPanelWidth,
  DOCKED_THREAD_MIN,
  DOCKED_THREAD_WIDTH_STORAGE_KEY,
  type DockedThreadLayout,
  dockedThreadLayout,
  PANEL_WIDTH_DEFAULT,
  PANEL_WIDTH_MIN,
  PANEL_WIDTH_STEP,
  PANEL_WIDTH_STORAGE_KEY,
  panelWidthMax,
  readDockedThreadWidth,
  readPanelWidth,
} from './side-panel-width.js';
import { Button } from './ui/button.js';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.js';
import { WindowControlsReserve } from './window-controls.js';

const listeners = new Set<() => void>();
let widthNow: number | null = null;
let widthCommitted = false;

interface Drag {
  pointerId: number;
  x: number;
  width: number;
  moved: boolean;
  to: number;
}

function viewportWidth(): number {
  return typeof window === 'undefined' ? 1440 : window.innerWidth;
}

function currentWidth(): number {
  widthNow ??= readPanelWidth(safeLocalStorage()?.getItem(PANEL_WIDTH_STORAGE_KEY) ?? null);
  return clampPanelWidth(widthNow, viewportWidth());
}

function notify(): void {
  for (const listener of listeners) listener();
}

function commitWidth(next: number): void {
  widthNow = next;
  widthCommitted = true;
  safeSetItem(PANEL_WIDTH_STORAGE_KEY, String(widthNow));
  notify();
}

// A panel whose owner takes the width (onResizeWidth) keeps it there; otherwise the width is the shared, stored one.
function commitResize(next: number, onResizeWidth: ((next: number) => void) | undefined): void {
  if (onResizeWidth !== undefined) onResizeWidth(next);
  else commitWidth(next);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener('resize', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('resize', listener);
  };
}

export function useSidePanelWidth(): number {
  return useSyncExternalStore(subscribe, currentWidth, () => PANEL_WIDTH_DEFAULT);
}

let dockedWidthNow: number | null | undefined;

function dockedThreadWidth(): number | null {
  if (dockedWidthNow === undefined) {
    dockedWidthNow = readDockedThreadWidth(
      safeLocalStorage()?.getItem(DOCKED_THREAD_WIDTH_STORAGE_KEY) ?? null,
    );
  }
  return dockedWidthNow;
}

function commitDockedThreadWidth(next: number | null): void {
  dockedWidthNow = next;
  if (next === null) safeLocalStorage()?.removeItem(DOCKED_THREAD_WIDTH_STORAGE_KEY);
  else safeSetItem(DOCKED_THREAD_WIDTH_STORAGE_KEY, String(next));
  notify();
}

function useDockedThreadWidth(): number | null {
  return useSyncExternalStore(subscribe, dockedThreadWidth, () => null);
}

function useViewportWidth(): number {
  return useSyncExternalStore(subscribe, viewportWidth, () => 1440);
}

interface PanelSizing {
  min: number;
  max: number;
  resting: number;
  clamp: (next: number) => number;
  commit: (next: number | null) => void;
}

function drawerSizing(onResizeWidth: ((next: number) => void) | undefined): PanelSizing {
  return {
    min: PANEL_WIDTH_MIN,
    max: panelWidthMax(viewportWidth()),
    resting: clampPanelWidth(PANEL_WIDTH_DEFAULT, viewportWidth()),
    clamp: (next) => clampPanelWidth(next, viewportWidth()),
    commit: (next) => commitResize(next ?? PANEL_WIDTH_DEFAULT, onResizeWidth),
  };
}

function ResizeHandle({
  width,
  panelRef,
  sizing,
}: {
  width: number;
  panelRef: { current: HTMLElement | null };
  sizing: PanelSizing;
}) {
  const { t } = useI18n();
  const drag = useRef<Drag | null>(null);
  const handleRef = useRef<HTMLHRElement | null>(null);
  const [tip, setTip] = useState(false);
  const sizingRef = useRef(sizing);
  sizingRef.current = sizing;
  const setLiveWidth = (next: number | null) => {
    const panel = panelRef.current;
    if (panel == null) return;
    const slot = panel.closest<HTMLElement>('[data-slot="docked-panel-slot"]');
    if (next === null) {
      delete panel.dataset.resizing;
      if (slot !== null) delete slot.dataset.resizing;
    } else {
      panel.dataset.resizing = '';
      if (slot !== null) slot.dataset.resizing = '';
    }
    const shown = next === null ? width : sizing.clamp(next);
    panel.style.setProperty('--side-panel-w', `${shown}px`);
    if (slot !== null && next !== null) {
      slot.style.width = `${shown}px`;
      slot.style.setProperty('--dock-inner-w', `${shown}px`);
    }
    handleRef.current?.setAttribute('aria-valuenow', String(shown));
  };
  const setDragCursor = (active: boolean) => {
    document.documentElement.classList.toggle('select-none', active);
    document.documentElement.classList.toggle('cursor-col-resize', active);
  };
  useEffect(() => {
    const onWindowResize = () => {
      if (drag.current === null) return;
      const panel = panelRef.current;
      if (panel == null) return;
      const shown = sizingRef.current.clamp(drag.current.to);
      panel.style.setProperty('--side-panel-w', `${shown}px`);
      handleRef.current?.setAttribute('aria-valuenow', String(shown));
    };
    window.addEventListener('resize', onWindowResize);
    return () => {
      window.removeEventListener('resize', onWindowResize);
      if (drag.current !== null) {
        drag.current = null;
        setDragCursor(false);
      }
    };
  }, [panelRef]);
  const onPointerDown = (event: PointerEvent<HTMLHRElement>) => {
    if (document.documentElement.dataset.computerEnlarged === 'true') return;
    if (event.button !== 0 || drag.current !== null) return;
    setTip(false);
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragCursor(true);
    setLiveWidth(width);
    drag.current = { pointerId: event.pointerId, x: event.clientX, width, moved: false, to: width };
  };
  const onPointerMove = (event: PointerEvent<HTMLHRElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    if (!drag.current.moved && event.clientX === drag.current.x) return;
    drag.current.moved = true;
    drag.current.to = sizing.clamp(drag.current.width + drag.current.x - event.clientX);
    setLiveWidth(drag.current.to);
  };
  const onPointerUp = (event: PointerEvent<HTMLHRElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    const ended = drag.current;
    drag.current = null;
    setDragCursor(false);
    event.currentTarget.releasePointerCapture(event.pointerId);
    // A panel that closed under the drag (⌘J, a route change) stays mounted, inert, while it slides out: that drag was
    // abandoned, so it leaves no width behind.
    if (ended.moved && event.currentTarget.closest('[inert]') === null) {
      setLiveWidth(ended.to);
      delete panelRef.current?.dataset.resizing;
      const slot = panelRef.current?.closest<HTMLElement>('[data-slot="docked-panel-slot"]');
      if (slot != null) delete slot.dataset.resizing;
      sizing.commit(ended.to);
    } else {
      setLiveWidth(null);
    }
  };
  const onPointerCancel = (event: PointerEvent<HTMLHRElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragCursor(false);
    setLiveWidth(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const commitEndingDrag = (handle: HTMLHRElement, next: number | null) => {
    const active = drag.current;
    drag.current = null;
    setDragCursor(false);
    if (active !== null && handle.hasPointerCapture(active.pointerId))
      handle.releasePointerCapture(active.pointerId);
    setLiveWidth(next ?? sizing.resting);
    delete panelRef.current?.dataset.resizing;
    const slot = panelRef.current?.closest<HTMLElement>('[data-slot="docked-panel-slot"]');
    if (slot != null) delete slot.dataset.resizing;
    sizing.commit(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLHRElement>) => {
    const next =
      event.key === 'ArrowLeft'
        ? width + PANEL_WIDTH_STEP
        : event.key === 'ArrowRight'
          ? width - PANEL_WIDTH_STEP
          : event.key === 'Home'
            ? sizing.min
            : event.key === 'End'
              ? sizing.max
              : null;
    if (next === null) return;
    event.preventDefault();
    commitEndingDrag(event.currentTarget, sizing.clamp(next));
  };
  return (
    <Tooltip open={tip} onOpenChange={(next) => setTip(next && drag.current === null)}>
      <TooltipTrigger
        render={
          <span
            data-slot="side-panel-resize-zone"
            className="absolute inset-y-0 -left-5 z-1 w-6 max-[1100px]:hidden"
          />
        }
      >
        {/* The drag line sits on the middle of the gap between the sheets: the zone starts 20px left of the panel. */}
        <hr
          ref={handleRef}
          aria-orientation="vertical"
          aria-label={t('调整面板宽度')}
          aria-valuenow={width}
          aria-valuemin={sizing.min}
          aria-valuemax={sizing.max}
          tabIndex={0}
          data-testid="side-panel-resize"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onDoubleClick={(event) => commitEndingDrag(event.currentTarget, null)}
          onKeyDown={onKeyDown}
          className="absolute inset-0 m-0 h-auto w-full border-0 cursor-col-resize touch-none after:absolute after:inset-y-0 after:left-[calc(--spacing(5)-var(--sheet-gap)/2)] after:w-0.5 after:-translate-x-1/2 after:bg-transparent after:transition-colors after:duration-(--dur-fast) after:ease-(--ease-standard) hover:after:bg-(--border) focus-visible:after:bg-(--focus-ring) active:after:bg-(--focus-ring)"
        />
      </TooltipTrigger>
      <TooltipContent
        side="left"
        sideOffset={8}
        data-slot="side-panel-resize-tip"
        className="pointer-events-none"
      >
        {t('拖动调宽')}
      </TooltipContent>
    </Tooltip>
  );
}

const RESIZABLE_PANEL =
  ':scope > [data-slot="docked-panel-slot"], :scope > aside.side-panel:not([data-docked])';

function readDockPanelWidth(panel: HTMLElement | null): number | null {
  if (panel === null) return null;
  if (panel.offsetWidth > 0) return panel.offsetWidth;
  if (panel.dataset.slot === 'docked-panel-slot') {
    const inner = panel.querySelector<HTMLElement>('[data-slot="docked-panel-inner"]');
    if (inner !== null && inner.offsetWidth > 0) return inner.offsetWidth;
  }
  return panel.offsetWidth;
}

interface DockRow {
  row: number;
  panel: number | null;
  resizing: boolean;
}

function useDockRow(node: HTMLElement | null): DockRow | null {
  const [size, setSize] = useState<DockRow | null>(null);
  useLayoutEffect(() => {
    const parent = node?.parentElement;
    if (parent == null) return;
    let watched: Element | null = null;
    const resized = new ResizeObserver(() => measure());
    const measure = () => {
      const panel = parent.querySelector<HTMLElement>(RESIZABLE_PANEL);
      if (panel !== watched) {
        if (watched !== null) resized.unobserve(watched);
        if (panel !== null) resized.observe(panel);
        watched = panel;
      }
      const next = {
        row: parent.clientWidth,
        panel: readDockPanelWidth(panel),
        resizing: panel?.matches('[data-resizing], :has([data-resizing])') === true,
      };
      setSize((last) =>
        last?.row === next.row && last.panel === next.panel && last.resizing === next.resizing
          ? last
          : next,
      );
    };
    resized.observe(parent);
    const added = new MutationObserver(measure);
    added.observe(parent, { childList: true });
    measure();
    return () => {
      resized.disconnect();
      added.disconnect();
    };
  }, [node]);
  return size;
}

function SidePanelScrim({
  testId,
  onDismiss,
  style,
  className,
}: {
  testId?: string;
  onDismiss: () => void;
  style?: CSSProperties;
  className: string;
}) {
  return (
    <div
      data-testid={testId}
      aria-hidden
      style={style}
      className={cn(
        'side-panel-scrim absolute z-(--z-backdrop-low) bg-(--dialog-backdrop) min-[641px]:rounded-(--radius-sheet)',
        className,
      )}
      onClick={onDismiss}
    />
  );
}

const FALLBACK_COMPOSER_SELECTOR = '[data-testid="chief-composer-input"]';

function isRestorableTarget(el: HTMLElement | null): el is HTMLElement {
  if (el === null || !el.isConnected || typeof el.focus !== 'function') return false;
  if (typeof el.hasAttribute === 'function' && el.hasAttribute('disabled')) return false;
  if (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  if (typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"]') !== null) {
    return false;
  }
  return true;
}

function restoreSidePanelFocus(opener: HTMLElement | null, aside: HTMLElement | null): void {
  if (typeof document === 'undefined') return;
  const active = document.activeElement ?? null;
  const focusDroppedOrInside =
    active === null ||
    active === document.body ||
    active === document.documentElement ||
    (typeof aside?.contains === 'function' && aside.contains(active));
  if (!focusDroppedOrInside) return;
  const target = isRestorableTarget(opener)
    ? opener
    : typeof document.querySelector === 'function'
      ? document.querySelector<HTMLElement>(FALLBACK_COMPOSER_SELECTOR)
      : null;
  if (isRestorableTarget(target)) target.focus({ preventScroll: true });
}

function useSidePanelFocusRestore(
  visible: boolean,
  asideRef: { current: HTMLElement | null },
): void {
  const openerRef = useRef<HTMLElement | null>(null);
  const wasVisibleRef = useRef(false);
  if (!wasVisibleRef.current && visible && typeof document !== 'undefined') {
    const active = document.activeElement;
    openerRef.current =
      typeof HTMLElement !== 'undefined' &&
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement &&
      !(typeof asideRef.current?.contains === 'function' && asideRef.current.contains(active))
        ? active
        : null;
  }
  useLayoutEffect(() => {
    const justClosed = wasVisibleRef.current && !visible;
    wasVisibleRef.current = visible;
    if (!justClosed) return;
    const opener = openerRef.current;
    openerRef.current = null;
    restoreSidePanelFocus(opener, asideRef.current);
  }, [visible, asideRef]);
  useLayoutEffect(
    () => () => {
      if (!wasVisibleRef.current) return;
      wasVisibleRef.current = false;
      const opener = openerRef.current;
      openerRef.current = null;
      restoreSidePanelFocus(opener, asideRef.current);
    },
    [asideRef],
  );
}

export function SidePanel({
  ref,
  label,
  onDismiss,
  scrimTestId,
  phoneTab = false,
  docked = false,
  column = false,
  maximized = false,
  fullWidth = false,
  hidden = false,
  covered = false,
  besideRestingWidth,
  preferredWidth,
  overrideWidth,
  onResizeWidth,
  onFloatingChange,
  testId,
  children,
}: {
  ref?: Ref<HTMLElement>;
  label: string;
  onDismiss: () => void;
  scrimTestId?: string;
  phoneTab?: boolean;
  docked?: boolean;
  column?: boolean;
  maximized?: boolean;
  fullWidth?: boolean;
  hidden?: boolean;
  covered?: boolean;
  besideRestingWidth?: number;
  preferredWidth?: number;
  overrideWidth?: number;
  onResizeWidth?: (next: number) => void;
  onFloatingChange?: (floating: boolean) => void;
  testId?: string;
  children: ReactNode;
}) {
  const committedWidth = useSidePanelWidth();
  const viewport = useViewportWidth();
  const hasSavedWidth =
    widthCommitted || (safeLocalStorage()?.getItem(PANEL_WIDTH_STORAGE_KEY) ?? null) !== null;
  const baseWidth =
    overrideWidth !== undefined
      ? overrideWidth
      : hasSavedWidth || preferredWidth === undefined
        ? committedWidth
        : Math.max(committedWidth, preferredWidth);
  const width = clampPanelWidth(baseWidth, viewport);
  const [node, setNode] = useState<HTMLElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  useSidePanelFocusRestore(!hidden, asideRef);
  const dockRow = useDockRow(docked && !column ? node : null);
  const besideWidth =
    dockRow?.resizing === true || besideRestingWidth === undefined
      ? (dockRow?.panel ?? width)
      : clampPanelWidth(besideRestingWidth, viewport);
  const draggedThreadWidth = useDockedThreadWidth();
  const layout =
    dockRow === null ? null : dockedThreadLayout(dockRow.row, besideWidth, draggedThreadWidth);
  const uncoveredLayoutRef = useRef<DockedThreadLayout | null>(null);
  if (!covered && layout !== null) uncoveredLayoutRef.current = layout;
  const shownLayout = covered ? (uncoveredLayoutRef.current ?? layout) : layout;
  const floating = docked && !hidden && !covered && layout?.floating === true;
  useLayoutEffect(() => {
    if (!floating) return;
    onFloatingChange?.(true);
    return () => onFloatingChange?.(false);
  }, [floating, onFloatingChange]);
  const isModalOverlay = !docked && maximized && !hidden;
  useEffect(() => {
    if (!isModalOverlay || node === null) return;
    const panel = node;
    const hasLayerAbove = () =>
      panel.closest('[inert]') !== null || hasBlockingLayer('--z-panel-max');
    const focusInside = () => {
      if (hasLayerAbove()) return;
      if (document.activeElement !== null && panel.contains(document.activeElement)) return;
      const preferred = panel.querySelector<HTMLElement>('[data-panel-close]:not([disabled])');
      const target =
        preferred !== null &&
        (preferred.getClientRects().length > 0 || preferred.offsetParent !== null)
          ? preferred
          : (getTabbableElements(panel)[0] ?? panel);
      target.focus({ preventScroll: true });
    };
    focusInside();
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(focusInside) : 0;
    const onKeyDown = (event: globalThis.KeyboardEvent) =>
      trapDialogTab(panel, event, hasLayerAbove, { captureOutside: true });
    const onFocusIn = (event: FocusEvent) => {
      if (hasLayerAbove()) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || panel.contains(target)) return;
      if (
        target.closest(
          '[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"], [role="status"], [data-slot="popover-content"], [data-slot="dropdown-menu-content"], [data-slot="select-content"]',
        ) !== null
      ) {
        return;
      }
      (getTabbableElements(panel)[0] ?? panel).focus({ preventScroll: true });
    };
    panel.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      if (raf !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      panel.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, [isModalOverlay, node]);
  const setRef = (element: HTMLElement | null) => {
    asideRef.current = element;
    setNode(element);
    if (typeof ref === 'function') ref(element);
    else if (ref != null) ref.current = element;
  };
  if (docked) {
    return (
      <>
        {floating && (
          <SidePanelScrim
            testId={scrimTestId}
            onDismiss={onDismiss}
            style={{ '--side-panel-right': `${besideWidth}px` } as CSSProperties}
            className="inset-y-0 left-0 right-(--side-panel-right)"
          />
        )}
        <aside
          ref={setRef}
          aria-label={label}
          data-testid={testId}
          data-docked={layout?.floating === true ? 'floating' : ''}
          data-covered={covered || undefined}
          hidden={hidden}
          inert={covered || undefined}
          aria-hidden={covered || undefined}
          style={
            {
              '--side-panel-w': `${shownLayout?.width ?? width}px`,
              '--side-panel-right': `${besideWidth}px`,
            } as CSSProperties
          }
          className={cn(
            'side-panel sheet @container/side-panel flex min-h-0 min-w-0 flex-none flex-col',
            shownLayout?.floating === true
              ? 'w-(--side-panel-w)'
              : 'ml-(--sheet-gap) w-[calc(var(--side-panel-w)-var(--sheet-gap))]',
            covered
              ? 'pointer-events-none invisible absolute inset-y-0 right-0'
              : shownLayout?.floating === true
                ? 'absolute inset-y-0 right-(--side-panel-right) z-(--z-panel-low) shadow-(--popover-edge) after:hidden'
                : 'relative',
            hidden && 'hidden',
          )}
        >
          {dockRow !== null && layout !== null && (
            <ResizeHandle
              width={layout.width}
              panelRef={asideRef}
              sizing={{
                min: DOCKED_THREAD_MIN,
                max: layout.max,
                resting: dockedThreadLayout(dockRow.row, besideWidth).width,
                clamp: (next) => dockedThreadLayout(dockRow.row, besideWidth, next).width,
                commit: commitDockedThreadWidth,
              }}
            />
          )}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
            {children}
          </div>
        </aside>
      </>
    );
  }
  const expanded = maximized || fullWidth;
  return (
    <>
      {!expanded && !hidden && (
        <SidePanelScrim
          testId={scrimTestId}
          onDismiss={onDismiss}
          className="inset-0 hidden max-[1100px]:block"
        />
      )}
      {isModalOverlay ? (
        <div
          ref={setRef}
          role="dialog"
          aria-modal="true"
          aria-label={label}
          tabIndex={-1}
          data-testid={testId}
          data-phone-tab={phoneTab || undefined}
          data-maximized="true"
          className="side-panel sheet @container/side-panel absolute inset-0 z-(--z-panel-max) flex min-h-0 min-w-0 flex-col outline-none"
        >
          <button
            type="button"
            data-focus-guard="start"
            className="sr-only"
            onFocus={() => {
              const panel = asideRef.current;
              if (panel === null) return;
              const items = getTabbableElements(panel);
              (items[items.length - 1] ?? panel).focus({ preventScroll: true });
            }}
          />
          {children}
          <button
            type="button"
            data-focus-guard="end"
            className="sr-only"
            onFocus={() => {
              const panel = asideRef.current;
              if (panel === null) return;
              (getTabbableElements(panel)[0] ?? panel).focus({ preventScroll: true });
            }}
          />
        </div>
      ) : (
        <aside
          ref={setRef}
          aria-label={label}
          data-testid={testId}
          data-phone-tab={phoneTab || undefined}
          data-maximized={maximized ? 'true' : undefined}
          hidden={hidden}
          style={expanded ? undefined : ({ '--side-panel-w': `${width}px` } as CSSProperties)}
          className={cn(
            'side-panel sheet @container/side-panel flex min-h-0 min-w-0 flex-col',
            expanded
              ? 'absolute inset-0 z-(--z-panel-max)'
              : 'relative w-(--side-panel-w) flex-none min-[1101px]:ml-(--sheet-gap) min-[1101px]:w-[calc(var(--side-panel-w)-var(--sheet-gap))] max-[1100px]:absolute max-[1100px]:inset-y-0 max-[1100px]:right-0 max-[1100px]:z-(--z-panel-low) max-[1100px]:w-[min(420px,100%)] max-[1100px]:shadow-(--popover-edge) max-[1100px]:after:hidden max-[640px]:w-full max-[640px]:shadow-none',
            hidden && 'hidden',
          )}
        >
          {!expanded && (
            <ResizeHandle width={width} panelRef={asideRef} sizing={drawerSizing(onResizeWidth)} />
          )}
          {children}
        </aside>
      )}
    </>
  );
}

export function SidePanelHead({
  closeLabel,
  onClose,
  className,
  closeClassName,
  children,
}: {
  closeLabel: string;
  onClose: () => void;
  className?: string;
  closeClassName?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-panel-head=""
      data-tauri-drag-region="deep"
      className={cn(
        'desktop-titlebar-head flex h-8.5 pointer-coarse:h-12 flex-none items-center gap-2 px-4',
        className,
      )}
    >
      {children}
      <IconTooltip
        label={closeLabel}
        trigger={
          <Button
            variant="ghost"
            size="icon-sm"
            data-panel-close=""
            className={cn(
              'text-content-secondary hover:text-foreground pointer-coarse:size-11',
              closeClassName,
            )}
            onClick={onClose}
          />
        }
      >
        <X aria-hidden strokeWidth={1.75} className="size-4" />
      </IconTooltip>
      <WindowControlsReserve />
    </div>
  );
}

export function SidePanelTitle({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <h2
      className={cn(
        'm-0 flex min-w-0 flex-1 items-center gap-1.5 truncate text-title font-title text-foreground',
        className,
      )}
    >
      {children}
    </h2>
  );
}
