import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { cn } from 'cn';
import { ArrowLeft } from 'lucide-react';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
} from 'react';
import { useI18n } from '../../i18n/provider.js';
import { X } from '../../icons/index.js';
import { IconTooltip } from '../icon-tooltip.js';
import { InfoTip } from '../info-tip.js';
import { Button } from './button.js';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from './dialog.js';

const SHELL_EXIT_BRIDGE_CLS =
  '[transition:visibility_0s_linear_var(--dur-overlay)] data-[ending-style]:invisible';

// The viewport root (⌘K) opens and closes in one frame, as Rex's palette does: no exit to wait for.
const VIEWPORT_MECHANISM_CLS =
  'fixed inset-0 pointer-events-none [&>*]:pointer-events-auto data-[ending-style]:opacity-0';

const DIALOG_LAYER_SEL = '[data-slot="dialog-content"],[data-slot="alert-dialog-content"]';

const FLOATING_LAYER_SEL =
  '[data-slot="popover-content"],[data-slot="select-content"],[data-slot="dropdown-menu-content"],[data-slot="context-menu-content"],[data-slot="combobox-content"]';

export const DIALOG_FACE =
  'rounded-(--radius-card) bg-dialog-surface shadow-(--popover-edge) ring-0';

const DIALOG_CARD_FACE = 'rounded-(--radius-card) bg-popover shadow-(--popover-edge) ring-0';

export type DialogSize = 's' | 'm' | 'l';

export function dialogWidth(size: DialogSize): string {
  return `min(100% - 2rem, var(--dialog-w-${size}))`;
}

export const DIALOG_PANEL_CLS = `grid max-h-[calc(100dvh-64px)] max-w-none gap-0 overflow-hidden p-0 text-ui text-popover-foreground sm:max-w-none ${DIALOG_CARD_FACE}`;

export const DIALOG_HEAD_CLS = 'flex items-start gap-3 pt-6 pr-14 pb-1 pl-6';

export const DIALOG_TITLE_CLS =
  'min-w-0 font-heading text-title font-semibold text-foreground [overflow-wrap:anywhere]';

export const DIALOG_SUBTITLE_CLS = 'mt-1 text-ui text-content-secondary';

export const DIALOG_CLOSE_CLS =
  'absolute top-5 right-5 text-content-secondary hover:text-foreground pointer-coarse:top-2 pointer-coarse:right-2 pointer-coarse:size-11';

export const DIALOG_BODY_CLS =
  'min-h-0 overflow-y-auto [overflow-anchor:none] scrollbar-gutter-stable px-6 pt-5 pb-6';

export const DIALOG_FOOT_CLS = 'flex items-center gap-3 px-6 pt-3 pb-6';

export const DIALOG_HINT_CLS =
  'flex min-w-0 items-center gap-1.5 text-ui text-content-secondary [&_svg]:size-3 [&_svg]:flex-none';

export function DialogFootRow({ hint, children }: { hint?: ReactNode; children?: ReactNode }) {
  return (
    <div data-testid="dialog-foot" className={DIALOG_FOOT_CLS}>
      {hint != null && <div className={DIALOG_HINT_CLS}>{hint}</div>}
      <div className="ml-auto flex flex-1 items-center justify-end gap-2">{children}</div>
    </div>
  );
}

export const DIALOG_BUTTON = 'text-ui pointer-coarse:h-11';

interface DialogShellProps {
  title?: string;
  subtitle?: ReactNode;
  info?: string;
  onBack?: () => void;
  headerCenter?: ReactNode;
  headerAction?: ReactNode;
  open?: boolean;
  onClose: (details?: { reason?: string; event?: Event }) => void;
  children: ReactNode;
  footer?: ReactNode;
  hint?: ReactNode;
  className?: string;
  size?: DialogSize;
  bare?: boolean;
  width?: number | string;
  height?: number | string;
  zIndex?: number | string;
  onBackdropClick?: () => void;
  onEscapeWhileNested?: () => void;
  viewportRoot?: boolean;
  backdropClassName?: string;
  stacked?: boolean;
  dismissible?: boolean;
  busy?: boolean;
  initialFocus?: DialogPrimitive.Popup.Props['initialFocus'];
  returnFocusTo?: HTMLElement;
}

const MENU_LAYER_SEL =
  '[role="menu"],[data-slot="dropdown-menu-content"],[data-slot="dropdown-menu-sub-content"],[data-slot="context-menu-content"]';

const OPEN_MENU_TRIGGER_SEL =
  '[data-slot="dropdown-menu-trigger"][aria-expanded="true"],[data-slot="dropdown-menu-trigger"][data-popup-open],[aria-haspopup="menu"][aria-expanded="true"]';

export function resolveReturnFocusOrigin(
  active: Element | null,
  doc: Pick<Document, 'body' | 'querySelectorAll'>,
): HTMLElement | null {
  if (active == null || active === doc.body) return null;
  const inMenu = typeof active.closest === 'function' && active.closest(MENU_LAYER_SEL) != null;
  if (inMenu) {
    for (const candidate of doc.querySelectorAll(OPEN_MENU_TRIGGER_SEL)) {
      if (typeof candidate.closest === 'function' && candidate.closest(MENU_LAYER_SEL) == null) {
        return candidate as HTMLElement;
      }
    }
    return null;
  }
  return active as HTMLElement;
}

function focusedOutsideBody(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || el === document.body) return null;
  return resolveReturnFocusOrigin(el, document);
}

function useReturnFocus(open: boolean, returnFocusTo: HTMLElement | undefined) {
  const shellId = useId();
  const origin = useRef<HTMLElement | null>(focusedOutsideBody());
  const target = useRef(returnFocusTo);
  target.current = returnFocusTo;
  const shown = useRef(open);
  shown.current = open;
  useEffect(
    () => () => {
      if (!shown.current) return;
      const el = target.current ?? origin.current;
      if (el?.isConnected !== true) return;
      setTimeout(() => {
        const doc = el.ownerDocument;
        const active = doc.activeElement;
        const focusLost = active === null || active === doc.body || active.isConnected === false;
        if (el.isConnected && focusLost) el.focus({ preventScroll: true });
      }, 0);
    },
    [shellId],
  );
  useEffect(() => {
    if (open) return;
    const record = () => {
      const el = document.activeElement;
      if (
        el instanceof HTMLElement &&
        el !== document.body &&
        el.closest(`[data-shell-id="${CSS.escape(shellId)}"]`) == null
      ) {
        origin.current = el;
      }
    };
    record();
    document.addEventListener('focusin', record);
    return () => document.removeEventListener('focusin', record);
  }, [open, shellId]);
  const restore = useCallback(() => {
    if (returnFocusTo !== undefined) return returnFocusTo.isConnected ? returnFocusTo : false;
    origin.current?.focus({ preventScroll: true });
    return undefined;
  }, [returnFocusTo]);
  return { shellId, restore };
}

function useViewportDismissal(
  shellId: string,
  enabled: boolean,
  onClose: (details?: { reason?: string; event?: Event }) => void,
) {
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    if (!enabled) return;
    const ownLayer = () => document.querySelector(`[data-shell-id="${CSS.escape(shellId)}"]`);
    const ownsTopLayer = () => {
      const layers = document.querySelectorAll(DIALOG_LAYER_SEL);
      return layers.length > 0 && layers[layers.length - 1] === ownLayer();
    };
    // Read where the click happened from the event's path, fixed when it was dispatched: a control that removes itself
    // (a chip's remove button, the syntax help's close) is detached by the time the click reaches the document, and
    // asking the live tree would call it outside and close the palette.
    const outsideOwnLayer = (event: Event) => {
      const path = event.composedPath();
      const target = path[0];
      if (!(target instanceof Element)) return false;
      const layer = ownLayer();
      if (layer == null) return false;
      if (target === layer) return true;
      if (path.includes(layer)) return false;
      return !path.some((node) => node instanceof Element && node.matches(FLOATING_LAYER_SEL));
    };
    const dismissOutside = (event: MouseEvent) => {
      if (!ownsTopLayer() || !outsideOwnLayer(event)) return;
      close.current({ reason: 'outside-press', event });
    };
    const dismissEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !ownsTopLayer()) return;
      close.current({ reason: 'escape-key', event });
    };
    let attached = false;
    const attach = () => {
      attached = true;
      document.addEventListener('click', dismissOutside);
      // biome-ignore lint/plugin: the dialog's own dismissal runs at the document, before the window keymap, so the top dialog takes Escape first.
      document.addEventListener('keydown', dismissEscape);
    };
    const opening = window.setTimeout(attach, 0);
    return () => {
      window.clearTimeout(opening);
      if (!attached) return;
      document.removeEventListener('click', dismissOutside);
      document.removeEventListener('keydown', dismissEscape);
    };
  }, [shellId, enabled]);
}

// A dialog opened from inside another dialog draws its own backdrop over the one underneath, so a click outside
// it reaches this dialog (which closes, or stays while busy) and never closes the dialog it was opened from.
const InsideDialogShell = createContext(false);

export function DialogShell({
  title,
  subtitle,
  info,
  onBack,
  headerCenter,
  headerAction,
  open = true,
  onClose,
  children,
  footer,
  hint,
  className,
  size = 'm',
  width,
  height,
  bare = false,
  zIndex,
  onBackdropClick,
  onEscapeWhileNested,
  viewportRoot = false,
  initialFocus,
  returnFocusTo,
  backdropClassName,
  stacked = false,
  dismissible = true,
  busy = false,
}: DialogShellProps) {
  const { t } = useI18n();
  const nested = useContext(InsideDialogShell);
  const canDismiss = dismissible && !busy;
  const { shellId, restore } = useReturnFocus(open, returnFocusTo);
  useViewportDismissal(shellId, viewportRoot && canDismiss && open, onClose);

  const handleOpenChange = (next: boolean, details?: { reason?: string; event?: Event }) => {
    if (next || !canDismiss) return;
    if (details?.reason === 'escape-key' && onEscapeWhileNested != null) {
      onEscapeWhileNested();
      return;
    }
    if (onEscapeWhileNested != null && details?.reason === 'outside-press') {
      return;
    }
    onClose(details);
  };

  // A dialog sits on the dialog layer unless it names another; the backdrop is one step under the dialog.
  const layer = zIndex ?? 'var(--z-dialog)';
  const backdropZ = typeof layer === 'number' ? layer - 1 : `calc(${layer} - 1)`;
  if (viewportRoot || bare) {
    const customSheetMotion = className?.includes('settings-sheet-panel') === true;
    const customBackdropMotion = backdropClassName?.includes('settings-sheet-backdrop') === true;
    const backdropClass = viewportRoot
      ? `fixed inset-0${backdropClassName == null ? '' : ` ${backdropClassName}`}`
      : `fixed inset-0 flex items-center justify-center${customBackdropMotion ? '' : ' duration-200 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0'}${backdropClassName == null ? '' : ` ${backdropClassName}`}`;
    return (
      <DialogPrimitive.Root open={open} onOpenChange={handleOpenChange} modal>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Backdrop
            data-slot="dialog-overlay"
            {...(nested && !viewportRoot ? { forceRender: true } : {})}
            style={{ zIndex: backdropZ }}
            className={backdropClass}
            onClick={
              canDismiss
                ? () => {
                    if (
                      document.querySelector(
                        `[data-shell-id="${shellId}"][data-nested-dialog-open]`,
                      ) !== null
                    ) {
                      return;
                    }
                    if (onBackdropClick != null) {
                      onBackdropClick();
                    } else {
                      onClose();
                    }
                  }
                : undefined
            }
          />
          <DialogPrimitive.Popup
            data-slot="dialog-content"
            aria-busy={busy || undefined}
            initialFocus={initialFocus}
            finalFocus={restore}
            data-shell-id={shellId}
            onKeyDown={(event) => {
              if (
                event.key === 'ArrowUp' ||
                event.key === 'ArrowDown' ||
                event.key === 'ArrowLeft' ||
                event.key === 'ArrowRight' ||
                event.key === 'Home' ||
                event.key === 'End'
              ) {
                event.preventBaseUIHandler();
              }
            }}
            className={
              viewportRoot
                ? `${VIEWPORT_MECHANISM_CLS} group/dlgvp${className != null ? ` ${className}` : ''}`
                : `${customSheetMotion ? '' : `${SHELL_EXIT_BRIDGE_CLS} `}${className != null ? `${className} ` : ''}fixed top-[calc(50%+(env(safe-area-inset-top)-env(safe-area-inset-bottom))/2)] left-1/2 flex max-h-[calc(100dvh-48px-env(safe-area-inset-top)-env(safe-area-inset-bottom))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden ${DIALOG_FACE} text-ui text-popover-foreground outline-none${customSheetMotion ? '' : ' duration-200 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95'}`
            }
            style={
              viewportRoot
                ? { zIndex: layer }
                : {
                    width: width ?? dialogWidth(size),
                    zIndex: layer,
                    ...(height == null ? {} : { height }),
                  }
            }
            role={viewportRoot ? 'presentation' : 'dialog'}
            aria-modal={viewportRoot ? undefined : true}
            aria-label={viewportRoot ? undefined : title}
          >
            <InsideDialogShell.Provider value>{children}</InsideDialogShell.Provider>
          </DialogPrimitive.Popup>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} modal>
      <DialogContent
        initialFocus={initialFocus}
        finalFocus={restore}
        data-shell-id={shellId}
        showCloseButton={false}
        aria-label={title}
        aria-busy={busy || undefined}
        data-size={size}
        style={{ width: width ?? dialogWidth(size), ...(zIndex === undefined ? {} : { zIndex }) }}
        {...(zIndex === undefined ? {} : { overlayStyle: { zIndex: backdropZ } })}
        nestedOverlay={nested || stacked}
        className={cn(
          DIALOG_PANEL_CLS,
          footer != null || hint != null
            ? 'grid-rows-[auto_minmax(0,1fr)_auto]'
            : 'grid-rows-[auto_minmax(0,1fr)]',
          className,
        )}
      >
        <div
          data-testid="dialog-head"
          className={cn(DIALOG_HEAD_CLS, headerCenter != null && 'items-center pl-14')}
        >
          {headerCenter != null ? (
            <div className="flex min-w-0 flex-1 justify-center">{headerCenter}</div>
          ) : (
            <div className="flex min-w-0 flex-1 items-start gap-1">
              {onBack !== undefined && (
                <IconTooltip
                  label={t('返回')}
                  side="bottom"
                  trigger={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      data-testid="dialog-back"
                      disabled={busy}
                      className="-ml-2 flex-none text-content-secondary pointer-coarse:size-11"
                      onClick={onBack}
                    />
                  }
                >
                  <ArrowLeft aria-hidden />
                </IconTooltip>
              )}
              <div className="min-w-0 flex-1">
                {title != null && (
                  <div className="flex min-w-0 items-center gap-1.5">
                    <DialogTitle className={DIALOG_TITLE_CLS}>{title}</DialogTitle>
                    {info !== undefined && <InfoTip info={info} />}
                  </div>
                )}
                {subtitle != null && (
                  <DialogDescription className={DIALOG_SUBTITLE_CLS}>{subtitle}</DialogDescription>
                )}
              </div>
            </div>
          )}
          {headerAction != null && headerCenter == null && (
            <div
              data-slot="dialog-head-action"
              className="-mt-0.5 flex flex-none items-center gap-2"
            >
              {headerAction}
            </div>
          )}
        </div>
        <div
          data-testid="dialog-body"
          // While busy the body is locked (no clicks, focus or typing) and dimmed; no wrapper element, so the body's own
          // groups stay the only fieldsets in it.
          inert={busy}
          className={cn(
            DIALOG_BODY_CLS,
            (footer != null || hint != null) && 'pb-2',
            busy && 'opacity-60',
          )}
        >
          <InsideDialogShell.Provider value>{children}</InsideDialogShell.Provider>
        </div>
        {(footer != null || hint != null) && <DialogFootRow hint={hint}>{footer}</DialogFootRow>}
        {dismissible && (
          <IconTooltip
            label={t('关闭')}
            side="bottom"
            trigger={
              <DialogClose
                disabled={busy}
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled={busy}
                    className={DIALOG_CLOSE_CLS}
                  />
                }
              />
            }
          >
            <X width={20} height={20} />
          </IconTooltip>
        )}
      </DialogContent>
    </Dialog>
  );
}
