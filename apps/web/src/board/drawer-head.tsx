import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { IconTooltip, PANE_ICON_BTN, TOOLBAR_GLYPH_OPEN } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';

/**
 * The drawer sheet's one head row (Rex's pane header, C14): the folded sidebar's toolbar slot, the view's own controls
 * on the corner line, and close at the top right. The section tabs and an opened task's back, title and status all sit
 * here, so the drawer never stacks a second header under it.
 */
export function DrawerHead({
  toolbarSlot,
  onClose,
  children,
}: {
  toolbarSlot: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      data-panel-head=""
      data-tauri-drag-region="deep"
      data-testid="side-panel-head"
      className="desktop-titlebar-head flex h-8.5 min-w-0 flex-none items-center gap-1 pr-1 pl-2"
    >
      {toolbarSlot}
      {children}
      <IconTooltip
        label={t('关闭')}
        side="bottom"
        trigger={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-panel-close=""
            data-testid="side-panel-close"
            aria-label={t('关闭')}
            onClick={onClose}
            className={`${PANE_ICON_BTN} ml-auto`}
          />
        }
      >
        <X aria-hidden="true" {...TOOLBAR_GLYPH_OPEN} />
      </IconTooltip>
    </div>
  );
}
