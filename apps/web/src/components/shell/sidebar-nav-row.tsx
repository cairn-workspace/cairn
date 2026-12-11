import { cn } from 'cn';
import type { ReactNode } from 'react';
import { Button } from '../ui/button.js';
import { SIDEBAR_ICON, SIDEBAR_ROW_CURRENT, SIDEBAR_ROW_REST } from './sidebar-project.js';

export interface SidebarNavRowProps {
  icon: ReactNode;
  label: string;
  subtitle?: string | null;
  active?: boolean;
  onClick?: () => void;
}

// The Coordinator entry, pinned above the projects: 44px tall, the bare spiral in the row's ink on the projects' icon
// column (x 20) and its label on their label column (x 48), with no tile around the glyph (OWN-2). Current, it is Rex's
// tall session card: a 12px rounded rect in the selection-capsule material.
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
          'h-11 w-full justify-start gap-2 rounded-(--radius-card) border-none py-0 pr-2 pl-3 text-ui font-normal',
          active ? SIDEBAR_ROW_CURRENT : SIDEBAR_ROW_REST,
        )}
      >
        <span
          data-slot="sidebar-icon"
          className={cn(SIDEBAR_ICON, "[&_svg:not([class*='size-'])]:size-4")}
        >
          {icon}
        </span>
        <span className="flex min-w-0 flex-1 flex-col text-left">
          <span data-slot="sidebar-label" className="truncate leading-5">
            {label}
          </span>
          {subtitle != null && subtitle !== '' && (
            <span className="truncate text-caption font-normal text-content-secondary">
              {subtitle}
            </span>
          )}
        </span>
      </Button>
    </div>
  );
}
