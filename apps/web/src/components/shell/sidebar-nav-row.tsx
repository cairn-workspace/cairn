import { cn } from 'cn';
import type { ReactNode } from 'react';
import { KeyHint } from '../key-hint.js';
import { Button } from '../ui/button.js';
import { SIDEBAR_ROW, SidebarRowActions } from './sidebar-project.js';

export interface SidebarNavRowProps {
  icon: ReactNode;
  label: string;
  subtitle?: string | null;
  largeIcon?: boolean;
  shortcut?: string;
  active?: boolean;
  onClick?: () => void;
  actions?: ReactNode;
  actionsPinned?: boolean;
}

export function SidebarNavRow({
  icon,
  label,
  subtitle = null,
  largeIcon = false,
  shortcut,
  active = false,
  onClick,
  actions,
  actionsPinned = false,
}: SidebarNavRowProps) {
  return (
    <div className="group/row relative flex flex-none">
      <Button
        variant="ghost"
        onClick={onClick}
        aria-current={active ? 'page' : undefined}
        data-slot="sidebar-nav-row"
        className={cn(
          SIDEBAR_ROW,
          largeIcon
            ? 'h-auto min-h-14.5 gap-3 rounded-xl px-2 py-2 text-foreground'
            : 'pr-2 pl-1.5 text-foreground',
          active
            ? 'bg-(--sidebar-active) hover:bg-(--sidebar-active) dark:hover:bg-(--sidebar-active)'
            : 'hover:bg-sidebar-hover group-hover/row:bg-sidebar-hover group-has-aria-expanded/row:bg-sidebar-hover dark:hover:bg-sidebar-hover',
          actions != null &&
            (actionsPinned
              ? 'pr-20'
              : 'group-focus-within/row:pr-20 group-hover/row:pr-20 [@media(hover:none)]:pr-20'),
        )}
      >
        {largeIcon ? (
          <span
            className={cn(
              "grid size-10 flex-none place-items-center rounded-xl inset-ring-1 inset-ring-border text-foreground [&_svg:not([class*='size-'])]:size-5",
              active ? 'bg-card shadow-(--shadow-lift)' : 'bg-(--hover-1)',
            )}
          >
            {icon}
          </span>
        ) : (
          <span className="flex-none text-sidebar-ink">{icon}</span>
        )}
        {largeIcon ? (
          <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
            <span className="truncate text-ui leading-5 font-medium text-foreground">{label}</span>
            {subtitle != null && subtitle !== '' && (
              <span className="truncate text-caption leading-4 text-content-secondary">
                {subtitle}
              </span>
            )}
          </span>
        ) : (
          <span className="min-w-0 truncate">{label}</span>
        )}
        {shortcut != null && (
          <KeyHint className="ml-auto text-content-secondary">{shortcut}</KeyHint>
        )}
      </Button>
      {actions != null && <SidebarRowActions pinned={actionsPinned}>{actions}</SidebarRowActions>}
    </div>
  );
}
