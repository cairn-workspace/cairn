import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import { Skeleton } from './ui/skeleton.js';

export function DelayedRouteFrame() {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  return (
    <main
      data-testid="route-loading"
      aria-busy="true"
      className="flex h-full min-h-0 w-full min-w-0 bg-background"
    >
      <span role="status" className="sr-only">
        {t('加载中…')}
      </span>
      {shown && (
        <>
          <aside className="hidden flex-none flex-col gap-2 border-r border-border bg-sidebar p-3 lg:flex lg:w-64">
            <Skeleton className="h-8 w-3/4" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-4/5" />
          </aside>
          <div className="mx-auto flex w-[calc(100%-2rem)] max-w-chat flex-1 flex-col gap-6 pt-[10vh]">
            <Skeleton className="ml-auto h-9 w-2/5 rounded-(--radius-window)" />
            <div className="flex flex-col gap-3">
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-3.5 w-11/12" />
              <Skeleton className="h-3.5 w-4/5" />
            </div>
          </div>
        </>
      )}
    </main>
  );
}
