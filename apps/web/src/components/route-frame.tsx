import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import { HOME_COMPOSER_CLS, SHEET, SHEET_ROW } from './sheet.js';
import { Skeleton } from './ui/skeleton.js';

export function DelayedRouteFrame() {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  return (
    <main
      data-testid="route-loading"
      aria-busy="true"
      className="flex h-full min-h-0 w-full min-w-0 bg-(--surface-1)"
    >
      <span role="status" className="sr-only">
        {t('加载中…')}
      </span>
      <div
        aria-hidden
        className="hidden w-(--sidebar-w) flex-none flex-col gap-2 px-2.5 pt-13 min-[641px]:flex"
      >
        {shown && (
          <>
            <Skeleton className="h-8 w-full rounded-full bg-(--hover-1)" />
            <Skeleton className="mt-4 h-4 w-16 bg-(--hover-1)" />
            <Skeleton className="h-6 w-3/4 bg-(--hover-1)" />
            <Skeleton className="h-6 w-2/3 bg-(--hover-1)" />
          </>
        )}
      </div>
      <div className={SHEET_ROW}>
        <div className={`${SHEET} flex-col`}>
          <div className="flex h-14 flex-none items-center px-4 min-[641px]:h-8.5 min-[641px]:px-3">
            {shown && <Skeleton className="h-5 w-32" />}
          </div>
          <div className="mx-auto flex w-[calc(100%-2rem)] max-w-chat flex-1 flex-col justify-end gap-6 pb-8">
            {shown && (
              <>
                <Skeleton className="ml-auto h-9 w-2/5 rounded-(--radius-window)" />
                <div className="flex flex-col gap-3">
                  <Skeleton className="h-3.5 w-full" />
                  <Skeleton className="h-3.5 w-11/12" />
                  <Skeleton className="h-3.5 w-4/5" />
                </div>
              </>
            )}
          </div>
          <div
            data-slot="home-composer"
            data-testid="route-loading-composer"
            className={HOME_COMPOSER_CLS}
          >
            {shown && (
              <Skeleton className="h-12 w-full rounded-(--radius-card) min-[641px]:h-11.5" />
            )}
          </div>
          <div className="mx-auto mt-1 mb-[max(0.75rem,env(safe-area-inset-bottom))] h-13 w-[calc(100%-1.5rem)] max-w-96 flex-none min-[641px]:hidden">
            {shown && <Skeleton className="h-full w-full rounded-full" />}
          </div>
        </div>
      </div>
    </main>
  );
}

export function TrayRouteFrame() {
  const { t } = useI18n();
  return (
    <main data-testid="route-loading" aria-busy="true" className="h-full w-full">
      <span role="status" className="sr-only">
        {t('加载中…')}
      </span>
    </main>
  );
}
