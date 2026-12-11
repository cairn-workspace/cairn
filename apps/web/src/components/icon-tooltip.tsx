import type { ReactElement, ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.js';

// A chrome icon button (plan D4): no plate at rest; a 28px rounded-square plate on hover, press, menu-open and
// toggled-on, painted by the shared press rules (`.icon-plate` in styles/app.css). The after: inset keeps the hit area
// at 36px, and 44px on touch (A8).
const ICON_PLATE_BASE =
  'icon-plate relative grid size-7 flex-none cursor-pointer place-items-center rounded-(--radius-control) border-0 bg-transparent p-0 shadow-none after:absolute after:-inset-1 pointer-coarse:after:-inset-2';

export const ICON_BTN = `${ICON_PLATE_BASE} text-content-secondary hover:text-foreground aria-expanded:text-foreground`;

// A pane-header icon button (Rex's pane header): the same plate with its glyph one ink quieter, ink-3 at rest (plan
// D5, 3:1 for glyphs) and ink-2 on hover, press and while its panel is open.
export const PANE_ICON_BTN = `${ICON_PLATE_BASE} text-content-faint hover:text-content-secondary active:text-content-secondary aria-expanded:text-content-secondary`;

// A chrome glyph (the sidebar's top row, a sheet's header): lucide glyphs fill different shares of their 24-unit box, so
// each takes the box that draws it 11–12px tall: framed glyphs (panel, search, scroll) 14px, the stacked server 13px,
// open glyphs (+, ×, ←, the laptop) 16px. `.toolbar-glyph` (styles/app.css) turns --glyph-box into the one 1.25px stroke.
export const TOOLBAR_GLYPH_FRAMED = {
  className: 'toolbar-glyph size-3.5 flex-none [--glyph-box:14]',
} as const;
export const TOOLBAR_GLYPH_STACKED = {
  className: 'toolbar-glyph size-3.25 flex-none [--glyph-box:13]',
} as const;
export const TOOLBAR_GLYPH_OPEN = {
  className: 'toolbar-glyph size-4 flex-none [--glyph-box:16]',
} as const;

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
