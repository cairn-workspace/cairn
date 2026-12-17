import { cn } from 'cn';
import { TextAlignStart } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import { setDrawerOpen, useDrawerOpen } from './narrow-drawer.js';
import { NARROW_FLOAT_CLS, NARROW_ICON_CLS } from './phone-tabs.js';

const KEYBOARD_MIN_PX = 150;

// A round control floating over the phone page, 46px (C13).
export const NARROW_ROUND_BTN = `${NARROW_FLOAT_CLS} size-11.5 rounded-full text-foreground hover:bg-popover dark:hover:bg-popover`;

function editableFocused(): boolean {
  const node = document.activeElement;
  if (!(node instanceof HTMLElement)) return false;
  return (
    node.isContentEditable ||
    node.matches('textarea, input:not([type=checkbox], [type=radio], [type=button], [type=submit])')
  );
}

export function useNarrowChrome(): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.narrowChrome = '';
    const viewport = window.visualViewport;
    const heightNow = () => viewport?.height ?? window.innerHeight;
    let tallest = { width: window.innerWidth, height: heightNow() };
    const update = () => {
      const height = heightNow();
      if (window.innerWidth !== tallest.width) tallest = { width: window.innerWidth, height };
      else if (height > tallest.height) tallest = { ...tallest, height };
      const open = editableFocused() && tallest.height - height > KEYBOARD_MIN_PX;
      const inset = Math.max(0, window.innerHeight - height - (viewport?.offsetTop ?? 0));
      root.style.setProperty('--keyboard-inset', `${open ? inset : 0}px`);
      if (open) root.dataset.keyboardOpen = '';
      else delete root.dataset.keyboardOpen;
      setKeyboardOpen(open);
    };
    viewport?.addEventListener('resize', update);
    window.addEventListener('resize', update);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', update);
    return () => {
      viewport?.removeEventListener('resize', update);
      window.removeEventListener('resize', update);
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', update);
      delete root.dataset.narrowChrome;
      delete root.dataset.keyboardOpen;
      root.style.removeProperty('--keyboard-inset');
    };
  }, []);
  return keyboardOpen;
}

// The phone's top row (C13): the menu that opens the sidebar drawer, the channel's glyph and name as in the desktop
// header, and at the right whatever the desktop header shows besides its drawer toggle (the trace button while the run log
// has problems).
export function NarrowTopControls({
  identity,
  trailing,
}: {
  identity: ReactNode;
  trailing: ReactNode;
}) {
  const { t } = useI18n();
  const drawerOpen = useDrawerOpen();
  return (
    <div
      data-slot="narrow-top"
      className="desktop-titlebar-overlay desktop-titlebar-drag pointer-events-none fixed inset-x-0 top-0 z-(--z-narrow-chrome)"
    >
      <div className="relative h-18">
        <IconTooltip
          label={t('展开侧边栏')}
          side="bottom"
          trigger={
            <Button
              variant="ghost"
              size="icon"
              data-testid="narrow-menu"
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(true)}
              className={cn(
                NARROW_ROUND_BTN,
                'fixed top-[calc(var(--titlebar-safe-top,0px)+0.75rem)] left-4 z-(--z-narrow-chrome)',
              )}
            />
          }
        >
          <TextAlignStart aria-hidden className={NARROW_ICON_CLS} strokeWidth={1.75} />
        </IconTooltip>
        <div
          data-slot="narrow-identity"
          className="pointer-events-auto fixed top-[calc(var(--titlebar-safe-top,0px)+1.1875rem)] left-18.5 z-(--z-narrow-chrome) flex h-8 max-w-[calc(100vw-9.25rem)] min-w-0 items-center gap-1.5 rounded-full bg-popover px-3 shadow-(--popover-edge)"
        >
          {identity}
        </div>
        <div className="absolute top-3 right-4 flex">{trailing}</div>
      </div>
    </div>
  );
}
