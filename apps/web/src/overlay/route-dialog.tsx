import { cn } from 'cn';
import { X } from 'lucide-react';
import { createContext, type ReactNode, type RefObject, useContext, useRef } from 'react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { SHEET } from '../components/sheet.js';
import { Button } from '../components/ui/button.js';
import { DialogClose, DialogTitle } from '../components/ui/dialog.js';
import { DialogShell, dialogWidth } from '../components/ui/dialog-shell.js';
import { useI18n } from '../i18n/provider.js';
import { cancelDialogEscape, hasFloatingLayerAbove, keepDialogOnEscape } from './hotkeys.js';

const RouteDialogClose = createContext<() => void>(() => undefined);

export const RouteDialogCloseProvider = RouteDialogClose.Provider;

const ignoreBackdropClick = () => undefined;

export function RouteDialog({
  title,
  titleExtra,
  size,
  nav,
  crumb,
  actions,
  bleed = false,
  lightDismiss = false,
  initialFocus,
  children,
}: {
  title: string;
  titleExtra?: ReactNode;
  /** `window` is the Settings window: `nav` on the canvas face, the content on one sheet under a breadcrumb. */
  size: 'form' | 'page' | 'window';
  nav?: ReactNode;
  crumb?: string;
  actions?: ReactNode;
  bleed?: boolean;
  lightDismiss?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const onClose = useContext(RouteDialogClose);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeButton = (className: string) => (
    <IconTooltip
      label={t('关闭')}
      side="bottom"
      trigger={
        <DialogClose
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn('text-content-secondary hover:text-foreground', className)}
            />
          }
        />
      }
    >
      <X className="size-5" />
    </IconTooltip>
  );
  return (
    <DialogShell
      bare
      title={title}
      onClose={(details) => {
        if (details?.reason === 'outside-press' && !lightDismiss) return;
        if (details?.reason === 'escape-key') {
          if (hasFloatingLayerAbove(bodyRef.current?.closest('[role="dialog"]') ?? null)) {
            cancelDialogEscape(details);
            return;
          }
          if (keepDialogOnEscape(details, bodyRef.current)) return;
        }
        onClose();
      }}
      zIndex="calc(var(--z-narrow-chrome) + 2)"
      onBackdropClick={lightDismiss ? onClose : ignoreBackdropClick}
      initialFocus={initialFocus ?? (size === 'form' ? undefined : bodyRef)}
      width={size === 'form' ? dialogWidth('m') : 'var(--settings-w)'}
      backdropClassName="settings-sheet-backdrop"
      className={cn(
        'settings-sheet-panel text-foreground',
        size === 'window'
          ? 'route-page-dialog h-(--settings-h) rounded-(--radius-window)! bg-canvas! max-[640px]:rounded-none! max-[640px]:bg-background!'
          : 'rounded-(--radius-card)!',
        size === 'page' && 'route-page-dialog h-(--settings-h)',
      )}
    >
      {size === 'window' ? (
        <div className="flex h-full min-h-0">
          {nav !== undefined && <div className="w-(--settings-nav-w) flex-none pt-3">{nav}</div>}
          <div
            data-slot="sheet"
            className={cn(
              SHEET,
              'flex-auto flex-col min-[641px]:my-(--sheet-inset) min-[641px]:mr-(--sheet-inset)',
              nav === undefined && 'min-[641px]:ml-(--sheet-inset)',
            )}
          >
            <header
              data-testid="route-dialog-head"
              data-tauri-drag-region="deep"
              className="desktop-titlebar-head flex h-12 flex-none items-center gap-2 pr-3 pl-4"
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5 text-ui">
                <DialogTitle className="m-0 flex-none text-ui font-normal text-content-secondary">
                  {title}
                </DialogTitle>
                {crumb !== undefined && (
                  <>
                    <span
                      aria-hidden="true"
                      className="flex-none text-content-secondary select-none"
                    >
                      /
                    </span>
                    <span
                      aria-current="page"
                      className="min-w-0 truncate font-medium text-foreground"
                    >
                      {crumb}
                    </span>
                  </>
                )}
              </div>
              {closeButton('desktop-titlebar-no-drag flex-none pointer-coarse:size-11')}
            </header>
            <div
              ref={bodyRef}
              tabIndex={-1}
              data-testid="route-dialog-body"
              className={cn(
                'flex min-h-0 flex-auto flex-col overflow-y-auto outline-none',
                'scroll-fade',
              )}
            >
              {children}
            </div>
          </div>
        </div>
      ) : (
        <>
          <header
            data-testid="route-dialog-head"
            data-tauri-drag-region={size === 'page' ? 'deep' : undefined}
            className={cn(
              'flex h-11 flex-none items-center gap-2 pr-12 pl-4',
              size === 'page' && 'desktop-titlebar-head',
            )}
          >
            <DialogTitle
              className={cn(
                'm-0 min-w-0 truncate text-body font-semibold text-foreground',
                titleExtra === undefined ? 'flex-1' : 'flex-none',
              )}
            >
              {title}
            </DialogTitle>
            {titleExtra !== undefined && (
              <div
                data-tauri-drag-region="false"
                className="desktop-titlebar-no-drag flex min-w-0 flex-1 items-center gap-2"
              >
                {titleExtra}
              </div>
            )}
            {actions}
          </header>
          <div
            ref={bodyRef}
            tabIndex={-1}
            data-testid="route-dialog-body"
            className={cn(
              'min-h-0 flex-auto overflow-y-auto outline-none',
              'scroll-fade',
              !bleed && 'px-4 pt-4 pb-5',
            )}
          >
            {bleed ? children : <div className="mx-auto w-full max-w-192">{children}</div>}
          </div>
          {closeButton(
            'desktop-titlebar-no-drag absolute top-[calc(0.5rem+var(--route-dialog-top,0px))] right-3 pointer-coarse:top-(--route-dialog-top,0px) pointer-coarse:right-1 pointer-coarse:size-11',
          )}
        </>
      )}
    </DialogShell>
  );
}
