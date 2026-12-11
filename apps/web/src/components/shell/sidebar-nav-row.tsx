import { cn } from 'cn';
import type { ReactNode } from 'react';
import { Button } from '../ui/button.js';
import { NeedsYouCount } from './needs-you-count.js';
import {
  railTip,
  SIDEBAR_ICON,
  SIDEBAR_RAIL_WRAP,
  SIDEBAR_ROW,
  SIDEBAR_ROW_CURRENT,
  SIDEBAR_ROW_RAIL,
  SIDEBAR_ROW_REST,
  SidebarRowTip,
} from './sidebar-project.js';

export interface SidebarNavRowProps {
  icon: ReactNode;
  label: string;
  active?: boolean;
  rail?: boolean;
  count?: number;
  status?: string | null;
  onClick?: () => void;
}

// The Coordinator entry, pinned above the projects (direction A, 2026-12-11): the same 32px row as a project, the bare
// spiral in the row's ink on the icon column (x 20) and its label on the label column (x 48), with no tile around the
// glyph (OWN-2). The needs-you count sits at the row's end; on the rail it moves to the spiral's top right and the
// tooltip names the row and its status.
export function SidebarNavRow({
  icon,
  label,
  active = false,
  rail = false,
  count = 0,
  status = null,
  onClick,
}: SidebarNavRowProps) {
  return (
    <div className={cn('group/row relative flex flex-none', rail && SIDEBAR_RAIL_WRAP)}>
      <SidebarRowTip content={rail ? railTip(label, status) : status}>
        <Button
          variant="ghost"
          onClick={onClick}
          aria-current={active ? 'page' : undefined}
          aria-description={status ?? undefined}
          data-slot="sidebar-nav-row"
          className={cn(
            SIDEBAR_ROW,
            rail && SIDEBAR_ROW_RAIL,
            active ? SIDEBAR_ROW_CURRENT : SIDEBAR_ROW_REST,
          )}
        >
          <span
            data-slot="sidebar-icon"
            className={cn(SIDEBAR_ICON, "[&_svg:not([class*='size-'])]:size-4")}
          >
            {icon}
            {rail && (
              <span aria-hidden className="contents">
                <NeedsYouCount
                  count={count}
                  testId="coordinator-count"
                  className={cn(
                    'absolute -top-2.5 left-3.5 ring-2',
                    active ? 'ring-(--select-fill)' : 'ring-(--sidebar-surface)',
                  )}
                />
              </span>
            )}
          </span>
          <span
            data-slot="sidebar-label"
            className={cn('min-w-0 flex-1 truncate text-left', rail && 'sr-only')}
          >
            {label}
          </span>
          {!rail && (
            <span aria-hidden className="contents">
              <NeedsYouCount count={count} testId="coordinator-count" />
            </span>
          )}
        </Button>
      </SidebarRowTip>
    </div>
  );
}
