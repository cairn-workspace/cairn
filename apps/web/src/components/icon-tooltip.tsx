import type { ReactElement, ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.js';

// A chrome icon button (plan D4): no plate at rest; a 28px rounded-square plate on hover, press, menu-open and
// toggled-on, painted by the shared press rules (`.icon-plate` in styles/app.css). The after: inset keeps the hit area
// at 36px, and 44px on touch (A8).
export const ICON_BTN =
  'icon-plate relative grid size-7 flex-none cursor-pointer place-items-center rounded-(--radius-plate) border-0 bg-transparent p-0 text-content-secondary shadow-none hover:text-foreground aria-expanded:text-foreground after:absolute after:-inset-1 pointer-coarse:after:-inset-2';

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
