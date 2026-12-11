import type { ReactElement, ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.js';

// A chrome icon button (plan D4): no plate at rest; a 28px rounded-square plate on hover, press, menu-open and
// toggled-on, painted by the shared press rules (`.icon-plate` in styles/app.css). The after: inset keeps the hit area
// at 36px, and 44px on touch (A8).
const ICON_PLATE_BASE =
  'icon-plate relative grid size-7 flex-none cursor-pointer place-items-center rounded-(--radius-plate) border-0 bg-transparent p-0 shadow-none after:absolute after:-inset-1 pointer-coarse:after:-inset-2';

export const ICON_BTN = `${ICON_PLATE_BASE} text-content-secondary hover:text-foreground aria-expanded:text-foreground`;

// A pane-header icon button (Rex's pane header): the same plate with its glyph one ink quieter, ink-3 at rest (plan
// D5, 3:1 for glyphs) and ink-2 on hover, press and while its panel is open.
export const PANE_ICON_BTN = `${ICON_PLATE_BASE} text-content-faint hover:text-content-secondary active:text-content-secondary aria-expanded:text-content-secondary`;

// A sheet header's icon button (the chat header's trace and drawer toggles, the drawer's close): Rex's small header plate,
// kept --tab-inset clear of the sheet's top edge and concentric with its corner like the drawer tabs (OWN-3), so an open
// drawer's toggle does not hug the edge. The after: inset keeps a 30×34 hit area, 44×46 on touch (A8).
export const HEADER_ICON_BTN =
  'icon-plate relative grid h-(--tab-h) w-5.5 flex-none cursor-pointer place-items-center rounded-(--radius-tab) border-0 bg-transparent p-0 shadow-none text-content-faint after:absolute after:-inset-x-1 after:-inset-y-2 hover:text-content-secondary active:text-content-secondary aria-expanded:text-content-secondary pointer-coarse:after:-inset-x-2.75 pointer-coarse:after:-inset-y-3.5';

// Its glyph: 14px, so a framed glyph draws 12px like the toolbar's (OWN-1) and clears the 18px plate.
export const HEADER_ICON = 'size-3.5';

export const ICON_BTN_ICON = 'size-4';

export function IconTooltip({
  label,
  trigger,
  side = 'top',
  children,
}: {
  label: string;
  trigger: ReactElement;
  side?: 'top' | 'bottom';
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={trigger} aria-label={label}>
        {children}
      </TooltipTrigger>
      <TooltipContent side={side} sideOffset={8}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
