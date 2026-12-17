import { cn } from 'cn';
import type { ReactNode } from 'react';
import { useI18n } from '../../i18n/provider.js';
import { BadgeCount } from '../growth.js';
import { Button } from '../ui/button.js';

export interface PhoneTab {
  id: string;
  label: string;
  icon: ReactNode;
  badge?: number;
}

export interface PhoneTabBarProps {
  tabs: readonly PhoneTab[];
  active: string;
  onChange?: (id: string) => void;
}

export function PhoneTabBar({ tabs, active, onChange }: PhoneTabBarProps) {
  const { t } = useI18n();
  return (
    <nav
      aria-label={t('主导航')}
      data-slot="phone-tab-bar"
      className="flex h-15.5 flex-none border-t border-border bg-background px-2 pb-1.5"
    >
      {tabs.map((tab) => (
        <Button
          key={tab.id}
          variant="ghost"
          aria-current={tab.id === active ? 'page' : undefined}
          onClick={() => onChange?.(tab.id)}
          className={cn(
            'relative h-full flex-1 flex-col gap-1 text-caption font-normal hover:bg-transparent dark:hover:bg-transparent',
            tab.id === active ? 'font-semibold text-foreground' : 'text-content-secondary',
          )}
        >
          {tab.icon}
          {tab.label}
          {tab.badge != null && tab.badge > 0 && (
            <span className="absolute top-1.5 left-[calc(50%+6px)] grid h-4 min-w-4 place-items-center rounded-full bg-(--card-button) px-1 text-caption leading-none font-semibold text-(--text-on-accent)">
              <BadgeCount value={tab.badge} />
            </span>
          )}
        </Button>
      ))}
    </nav>
  );
}
