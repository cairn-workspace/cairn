import { cn } from 'cn';
import { ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';
import { DropdownMenuTrigger } from './ui/dropdown-menu.js';

const SIZE_CLS = {
  page: '-ml-1.5 h-8 gap-2 rounded-(--radius-control) px-1.5 voice-title text-title',
  pane: 'h-7 gap-1 rounded-(--radius-control) px-2 text-ui font-semibold',
} as const;

const CHEVRON_PX = { page: 14, pane: 12 } as const;

export function TitleMenuTrigger({
  size = 'page',
  media,
  testId,
  children,
}: {
  size?: keyof typeof SIZE_CLS;
  media?: ReactNode;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <DropdownMenuTrigger
      data-testid={testId}
      className={cn(
        'inline-flex min-w-0 items-center text-(--foreground) outline-none hover:bg-(--menu-hover) focus-visible:ring-2 focus-visible:ring-(--ring) aria-expanded:bg-(--menu-hover)',
        SIZE_CLS[size],
      )}
    >
      {media}
      <span className="min-w-0 truncate">{children}</span>
      <ChevronDown
        aria-hidden
        width={CHEVRON_PX[size]}
        height={CHEVRON_PX[size]}
        className="flex-none text-(--text-secondary)"
      />
    </DropdownMenuTrigger>
  );
}
