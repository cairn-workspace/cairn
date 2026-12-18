import { cn } from 'cn';
import { Info } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from './ui/button.js';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.js';

export function InfoTip({ info, className }: { info: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const pointerOpenRef = useRef<boolean | null>(null);
  const pinnedRef = useRef(false);
  return (
    <Tooltip
      holdsEscape
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen && pinnedRef.current && details.reason === 'trigger-hover') {
          return;
        }
        if (!nextOpen) {
          pinnedRef.current = false;
        }
        setOpen(nextOpen);
      }}
    >
      <TooltipTrigger
        delay={150}
        closeOnClick={false}
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={info}
            data-testid="info-tip"
            onPointerDown={() => {
              pointerOpenRef.current = open;
            }}
            onClick={() => {
              const wasOpen = pointerOpenRef.current;
              pointerOpenRef.current = null;
              const nextOpen = !(wasOpen ?? open);
              pinnedRef.current = nextOpen;
              setOpen(nextOpen);
            }}
            className={cn(
              'relative -my-1 flex-none align-middle text-content-secondary hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5 max-sm:size-11 max-sm:-my-2.5 max-sm:-mx-1.5',
              className,
            )}
          />
        }
      >
        <Info aria-hidden="true" className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
        {info}
      </TooltipContent>
    </Tooltip>
  );
}
