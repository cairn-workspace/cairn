import type { ReactElement, ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.js';

export const CHROME_ROUND_BTN_CLS =
  'panel-round-btn dusk-press relative grid size-10 flex-none cursor-pointer place-items-center rounded-full border border-(--chrome-pill-border) bg-(--chrome-pill-fill) p-0 text-foreground shadow-none hover:bg-(--chrome-pill-fill) aria-expanded:bg-(--chrome-pill-fill) dark:hover:bg-(--chrome-pill-fill) dark:aria-expanded:bg-(--chrome-pill-fill)';

export const CHROME_ROUND_ICON_CLS = 'size-4';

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
