import { cn } from 'cn';
import { ChevronDownIcon } from 'lucide-react';
import { type ReactElement, type ReactNode, useState } from 'react';
import { useNarrow } from '../board/use-narrow.js';
import { type BrowserNav, useBrowserNav } from './model-browser.js';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from './ui/dialog.js';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.js';

export const MODEL_SHEET_CLS =
  'top-auto bottom-0 left-0 flex max-h-4/5 w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-t-(--radius-sheet) rounded-b-none p-0 sm:max-w-none data-open:slide-in-from-bottom data-open:zoom-in-100 data-closed:slide-out-to-bottom data-closed:zoom-out-100';

export const MODEL_POPOVER_CLS =
  'max-h-(--available-height) w-130 max-w-(--available-width) gap-0 overflow-hidden p-0';

export interface PickerTrigger {
  label: string;
  content: ReactNode;
  className: string;
  testId?: string;
  render?: ReactElement;
  disabled?: boolean;
}

export function ModelPickerPopup({
  trigger,
  popupTestId,
  popupClassName,
  align = 'end',
  side = 'bottom',
  children,
}: {
  trigger: PickerTrigger;
  popupTestId: string;
  popupClassName?: string;
  align?: 'start' | 'end';
  side?: 'top' | 'bottom';
  children: (frame: { nav: BrowserNav; sheet: boolean; close: () => void }) => ReactNode;
}) {
  const sheet = useNarrow();
  const nav = useBrowserNav();
  const [open, setOpen] = useState(false);
  const change = (next: boolean, details?: { reason: string; cancel: () => void }) => {
    if (!next && details?.reason === 'escape-key' && nav.escape()) {
      details.cancel();
      return;
    }
    if (!next) nav.reset();
    setOpen(next);
  };
  const close = () => change(false);
  const face =
    trigger.render === undefined ? (
      <>
        <span
          data-slot="select-value"
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          {trigger.content}
        </span>
        <ChevronDownIcon aria-hidden className="size-4 text-content-secondary" />
      </>
    ) : (
      trigger.content
    );
  const triggerProps = {
    'aria-label': trigger.label,
    'data-testid': trigger.testId,
    'data-slot': trigger.render === undefined ? 'select-trigger' : undefined,
    disabled: trigger.disabled,
    className: trigger.className,
    ...(trigger.render === undefined ? {} : { render: trigger.render }),
  };
  const body = open && children({ nav, sheet, close });
  if (sheet)
    return (
      <Dialog open={open} onOpenChange={change}>
        <DialogTrigger {...triggerProps}>{face}</DialogTrigger>
        <DialogContent
          showCloseButton={false}
          data-testid={popupTestId}
          className={cn(MODEL_SHEET_CLS, popupClassName)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.stopPropagation();
          }}
        >
          <DialogTitle className="sr-only">{trigger.label}</DialogTitle>
          <div aria-hidden className="mx-auto mt-2 mb-1 h-1 w-9 flex-none rounded-full bg-border" />
          {body}
        </DialogContent>
      </Dialog>
    );
  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger {...triggerProps}>{face}</PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={6}
        collisionPadding={16}
        data-testid={popupTestId}
        aria-label={trigger.label}
        className={cn(MODEL_POPOVER_CLS, popupClassName)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation();
        }}
      >
        {body}
      </PopoverContent>
    </Popover>
  );
}
