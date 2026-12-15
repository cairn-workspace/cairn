import { cn } from 'cn';
import { Ellipsis, Laptop, ListChecks, type LucideIcon, MessageCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { NeedsYouCount } from '../components/shell/needs-you-count.js';
import { useI18n } from '../i18n/provider.js';
import { THREAD_PARAM, VIEW_PARAM } from './thread-copy.js';
import { PANE_PARAM, TASKS_TAB_PARAM, type WorkPane } from './work-panel.js';

export const NARROW_FLOAT_CLS = 'pointer-events-auto bg-popover shadow-(--e1)';

export const NARROW_ICON_CLS = 'size-5.5';

// The drawer's sections, the same on every screen: the desktop drawer's tabs and the phone's bottom bar.
export type DrawerSection = 'tasks' | 'computer' | 'advanced';

export function drawerSectionOf(pane: WorkPane): DrawerSection | null {
  if (pane === 'tasks') return 'tasks';
  if (pane === 'machines' || pane === 'browser') return 'computer';
  if (pane === 'memory' || pane === 'made' || pane === 'trace') return 'advanced';
  return null;
}

// The pane each section opens on: the computer section on the runner list, the advanced one on its overview.
export const DRAWER_SECTION_PANE: Record<DrawerSection, WorkPane> = {
  tasks: 'tasks',
  computer: 'machines',
  advanced: 'memory',
};

const SECTIONS: readonly { section: DrawerSection | null; label: string; Icon: LucideIcon }[] = [
  { section: null, label: '对话', Icon: MessageCircle },
  { section: 'tasks', label: '详情', Icon: ListChecks },
  { section: 'computer', label: '电脑', Icon: Laptop },
  { section: 'advanced', label: '高级', Icon: Ellipsis },
];

function TabLink({
  search,
  current,
  testId,
  onClick,
  children,
}: {
  search: string;
  current: boolean;
  testId: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Link
      to={{ search }}
      replace
      data-testid={testId}
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
      className={cn(
        'relative z-1 flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-(--radius-card) text-caption text-content-secondary no-underline transition-colors duration-(--dur-fast) outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring)',
        current && 'font-semibold text-foreground',
      )}
    >
      {children}
    </Link>
  );
}

// The phone's bottom bar (C13): the conversation and the desktop drawer's sections, one tap each. 详情 carries the
// needs-you count the desktop shows on the always-visible sidebar row.
export function PhoneTabs({
  pane,
  badge,
  onSection,
}: {
  pane: WorkPane | null;
  badge: number;
  onSection: (section: DrawerSection | null) => void;
}) {
  const { t } = useI18n();
  const { search } = useLocation();
  const shown = pane === null ? null : drawerSectionOf(pane);
  const activeIndex = Math.max(
    0,
    SECTIONS.findIndex((item) => item.section === shown),
  );
  const withSection = (section: DrawerSection | null) => {
    const params = new URLSearchParams(search);
    params.delete(THREAD_PARAM);
    params.delete(VIEW_PARAM);
    params.delete(TASKS_TAB_PARAM);
    params.delete('memories');
    params.delete('memoryId');
    if (section === null) params.delete(PANE_PARAM);
    else params.set(PANE_PARAM, DRAWER_SECTION_PANE[section]);
    const query = params.toString();
    return query === '' ? '' : `?${query}`;
  };
  return (
    <div
      data-slot="phone-bar"
      className="pointer-events-none fixed inset-x-0 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-(--z-narrow-chrome) flex items-center justify-center px-3"
    >
      <nav
        data-slot="phone-tabs"
        aria-label={t('对话和面板分区')}
        className={cn(
          NARROW_FLOAT_CLS,
          'relative flex h-14 max-w-96 min-w-0 flex-1 rounded-(--radius-window) p-1.5',
        )}
      >
        <span
          aria-hidden="true"
          data-slot="phone-tabs-indicator"
          style={{
            width: `calc((100% - 12px) / ${SECTIONS.length})`,
            transform: `translateX(${activeIndex * 100}%)`,
          }}
          className="pointer-events-none absolute inset-y-1.5 left-1.5 z-0 rounded-(--radius-card) bg-(--hover-1) transition-transform duration-(--dur-overlay) ease-(--ease-out-strong)"
        />
        {SECTIONS.map(({ section, label, Icon }) => (
          <TabLink
            key={label}
            search={withSection(section)}
            testId={`phone-tab-${section ?? 'chat'}`}
            current={pane === null ? section === null : section !== null && section === shown}
            onClick={() => onSection(section)}
          >
            <span className="relative">
              <Icon aria-hidden className={NARROW_ICON_CLS} strokeWidth={1.75} />
              {section === 'tasks' && (
                <NeedsYouCount
                  count={badge}
                  className="absolute -top-2 left-3 ring-2 ring-popover"
                />
              )}
            </span>
            {t(label)}
          </TabLink>
        ))}
      </nav>
    </div>
  );
}
