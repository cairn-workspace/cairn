import { Tooltip as TooltipPrimitive } from '@base-ui/react/tooltip';
import { cn } from 'cn';

function TooltipProvider({ delay = 500, ...props }: TooltipPrimitive.Provider.Props) {
  return <TooltipPrimitive.Provider data-slot="tooltip-provider" delay={delay} {...props} />;
}

// A tooltip is a hint, not a layer: Escape closes it and goes on to the dialog or lightbox it sits in, which Base UI
// would otherwise stop at the tooltip so the first Escape never reached the layer underneath.
function Tooltip({
  onOpenChange,
  holdsEscape = false,
  ...props
}: TooltipPrimitive.Root.Props & { holdsEscape?: boolean }) {
  return (
    <TooltipPrimitive.Root
      data-slot="tooltip"
      onOpenChange={(open, details) => {
        if (!open && !holdsEscape && details.reason === 'escape-key') details.allowPropagation();
        onOpenChange?.(open, details);
      }}
      {...props}
    />
  );
}

// Base UI starts a tooltip's rest delay only from a mousemove on the trigger, and any close or leave inside that delay
// cancels it. When the element under a still pointer changes for a moment (a layout shift, an overlay passing over),
// the trigger gets mouseleave then mouseenter and no mousemove, so a resting pointer never sees its tooltip. Entering
// counts as the first still move: it restarts the rest delay, as a move would.
function restartRestDelay(event: React.MouseEvent<HTMLElement>) {
  const { currentTarget, clientX, clientY, screenX, screenY } = event;
  queueMicrotask(() => {
    currentTarget.dispatchEvent(
      new MouseEvent('mousemove', {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX,
        clientY,
        screenX,
        screenY,
      }),
    );
  });
}

function TooltipTrigger({ onMouseEnter, ...props }: TooltipPrimitive.Trigger.Props) {
  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      onMouseEnter={(event) => {
        restartRestDelay(event);
        onMouseEnter?.(event);
      }}
      {...props}
    />
  );
}

function TooltipContent({
  className,
  side = 'top',
  sideOffset = 4,
  align = 'center',
  alignOffset = 0,
  children,
  ...props
}: TooltipPrimitive.Popup.Props &
  Pick<TooltipPrimitive.Positioner.Props, 'align' | 'alignOffset' | 'side' | 'sideOffset'>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className="pointer-events-none isolate z-(--z-tooltip)"
      >
        <TooltipPrimitive.Popup
          data-slot="tooltip-content"
          className={cn(
            'z-(--z-tooltip) inline-flex w-fit max-w-xs items-center gap-1.5 rounded-(--radius-control) bg-tooltip px-2.5 py-1 text-caption text-popover-foreground shadow-(--popover-edge) has-data-[slot=kbd]:pr-1.5',
            className,
          )}
          {...props}
        >
          {children}
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };
