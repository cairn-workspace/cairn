import { ChevronRight } from 'lucide-react';
import { Skeleton } from '../components/ui/skeleton.js';
import { useI18n } from '../i18n/provider.js';
import { DRAWER_ROW, ROW_STACK } from './drawer-rows.js';

export const ROW_TAIL = 'flex min-w-0 items-center gap-1 text-content-secondary tabular-nums';

export function NavChevron() {
  return (
    <ChevronRight
      aria-hidden="true"
      className="size-4 flex-none text-content-faint"
      strokeWidth={1.75}
    />
  );
}

export type MadeCount =
  | { phase: 'loading'; skeleton: boolean }
  | { phase: 'error' }
  | { phase: 'ready'; count: number };

export function DetailsLinks({
  made,
  onOpenMade,
  onOpenSchedules,
}: {
  made: MadeCount;
  onOpenMade: () => void;
  onOpenSchedules: () => void;
}) {
  const { t } = useI18n();
  return (
    <div data-testid="details-links" className={`${ROW_STACK} px-2 pt-3 pb-6`}>
      <button
        type="button"
        data-slot="drawer-row"
        data-testid="details-row-made"
        aria-busy={made.phase === 'loading' || undefined}
        onClick={onOpenMade}
        className={DRAWER_ROW}
      >
        <span>{t('成果')}</span>
        <span className={ROW_TAIL}>
          {made.phase === 'loading' ? (
            made.skeleton && <Skeleton data-testid="details-made-loading" className="h-3.5 w-4" />
          ) : made.phase === 'ready' ? (
            <span>{made.count}</span>
          ) : null}
          <NavChevron />
        </span>
      </button>
      <button
        type="button"
        data-slot="drawer-row"
        data-testid="details-row-schedules"
        onClick={onOpenSchedules}
        className={DRAWER_ROW}
      >
        <span>{t('定时')}</span>
        <span className={ROW_TAIL}>
          <NavChevron />
        </span>
      </button>
    </div>
  );
}
