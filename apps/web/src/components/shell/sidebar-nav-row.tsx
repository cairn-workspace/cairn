import { cn } from 'cn';
import type { ReactNode } from 'react';
import { Button } from '../ui/button.js';
import { SIDEBAR_ROW_CURRENT, SIDEBAR_ROW_REST, SIDEBAR_TILE } from './sidebar-project.js';

export interface SidebarNavRowProps {
  icon: ReactNode;
  label: string;
  subtitle?: string | null;
  active?: boolean;
  onClick?: () => void;
}

// The Coordinator entry, pinned above the projects: 44px tall, a 28px tile in the tile material with the spiral, its
// label on the projects' label column (x 48). Current, it is Rex's tall session card: a 12px rounded rect in the
// selection-capsule material, concentric with the tile (12 = 6 + 6).
export function SidebarNavRow({
  icon,
  label,
  subtitle = null,
  active = false,
  onClick,
}: SidebarNavRowProps) {
  return (
    <div className="group/row relative flex flex-none">
      <Button
        variant="ghost"
        onClick={onClick}
        aria-current={active ? 'page' : undefined}
        data-slot="sidebar-nav-row"
        className={cn(
          'h-11 w-full justify-start gap-1.5 rounded-(--radius-card) border-none py-0 pr-2 pl-1.5 text-ui font-normal',
          active ? SIDEBAR_ROW_CURRENT : SIDEBAR_ROW_REST,
        )}
      >
        <span
          data-slot="sidebar-tile"
          className={cn(
            SIDEBAR_TILE,
            "size-7 text-foreground [&_svg:not([class*='size-'])]:size-5",
          )}
        >
          {icon}
        </span>
        <span className="flex min-w-0 flex-1 flex-col text-left">
          <span data-slot="sidebar-label" className="truncate leading-5">
            {label}
          </span>
          {subtitle != null && subtitle !== '' && (
            <span className="truncate text-caption leading-4 font-normal text-content-secondary">
              {subtitle}
            </span>
          )}
        </span>
      </Button>
    </div>
  );
}
