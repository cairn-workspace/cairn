import type { ReactNode } from 'react';
import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import { X } from '../icons/index.js';
import { Button } from './ui/button.js';
import {
  DIALOG_BODY_CLS,
  DIALOG_FACE,
  DIALOG_HEAD_CLS,
  DIALOG_TITLE_CLS,
  type DialogSize,
  dialogWidth,
} from './ui/dialog-shell.js';
import { Skeleton } from './ui/skeleton.js';

export interface DelayedDialogFallbackProps {
  open?: boolean;
  title: string;
  size?: DialogSize | 'page' | 'form';
  onClose: () => void;
  testId?: string;
}

const DIALOG_SHELL_SIZE: Record<NonNullable<DelayedDialogFallbackProps['size']>, DialogSize> = {
  s: 's',
  m: 'm',
  l: 'l',
  form: 'm',
  page: 'l',
};

export function DelayedGate({
  active = true,
  placeholder = null,
  children,
}: {
  active?: boolean;
  placeholder?: ReactNode;
  children: ReactNode;
}) {
  const shown = useDelayedLoading(active);
  return shown ? children : placeholder;
}

export function DelayedSettingsSectionSkeleton({ className }: { className?: string }) {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  return (
    <div
      data-testid="settings-section-loading"
      aria-busy="true"
      className={className ?? 'flex min-h-64 flex-1 flex-col gap-5 px-8 py-6 max-[640px]:px-4'}
    >
      <span role="status" className="sr-only">
        {t('加载中…')}
      </span>
      {shown && (
        <div className="mx-auto flex w-full max-w-170 flex-col gap-4">
          <Skeleton className="h-5 w-32" />
          <Skeleton className="h-14 w-full rounded-(--radius-card)" />
          <Skeleton className="h-14 w-full rounded-(--radius-card)" />
          <Skeleton className="h-14 w-4/5 rounded-(--radius-card)" />
        </div>
      )}
    </div>
  );
}

export function DelayedUsageSkeleton() {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  return (
    <div
      data-testid="usage-skeleton"
      aria-busy="true"
      className="flex min-h-80 flex-col gap-7 px-7 pt-7 pb-6 max-sm:px-4"
    >
      <span role="status" className="sr-only">
        {t('正在加载用量…')}
      </span>
      {shown && (
        <>
          <div className="grid grid-cols-4 gap-px overflow-hidden rounded-(--radius-card) bg-border shadow-(--e1) max-sm:grid-cols-2">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="flex flex-col items-center gap-2 bg-card px-5 py-4">
                <Skeleton className="h-3 w-14" />
                <Skeleton className="h-6 w-20" />
                <Skeleton className="h-3 w-24" />
              </div>
            ))}
          </div>
          <Skeleton className="h-40 w-full rounded-(--radius-card)" />
          <div className="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
            <Skeleton className="h-28 w-full rounded-(--radius-card)" />
            <Skeleton className="h-28 w-full rounded-(--radius-card)" />
          </div>
        </>
      )}
    </div>
  );
}

export function DelayedThreadSkeleton({ className }: { className?: string }) {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  return (
    <div
      role="status"
      aria-label={t('加载中…')}
      className={className ?? 'flex min-h-36 flex-1 flex-col gap-4 px-4 py-6'}
    >
      {shown && (
        <>
          <Skeleton className="ml-auto h-9 w-2/5 rounded-(--radius-window)" />
          <Skeleton className="h-16 w-4/5" />
          <Skeleton className="h-9 w-3/5" />
        </>
      )}
    </div>
  );
}

export function DelayedArtifactFrame({
  testId,
  mode = 'canvas',
}: {
  testId: string;
  mode?: 'panel' | 'canvas';
}) {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  return (
    <div data-testid={testId} aria-busy="true" className="flex min-h-48 min-w-0 flex-1 flex-col">
      <span role="status" className="sr-only">
        {t('加载中…')}
      </span>
      {shown && (
        <>
          {mode === 'panel' && (
            <div className="flex h-11 flex-none items-center border-b border-border px-4">
              <Skeleton className="h-4 w-40" />
            </div>
          )}
          <Skeleton className="m-6 min-h-36 flex-1 rounded-(--radius-tile)" />
        </>
      )}
    </div>
  );
}

export function DelayedProjectsSkeletonBody() {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  return (
    <>
      <span role="status" className="sr-only">
        {t('正在加载项目')}
      </span>
      {shown && (
        <div className="mx-auto flex w-full max-w-chat flex-col gap-4 pt-2">
          <Skeleton className="h-6 w-44" />
          <Skeleton className="h-12 w-full rounded-(--radius-card)" />
          <Skeleton className="h-12 w-full rounded-(--radius-card)" />
          <Skeleton className="h-12 w-3/4 rounded-(--radius-card)" />
        </div>
      )}
    </>
  );
}

export function DelayedFirstRunBody() {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  if (!shown) {
    return (
      <div className="max-lg:hidden lg:max-w-150 lg:basis-2/5 lg:border-r lg:border-border lg:bg-(--surface-1)" />
    );
  }
  return (
    <>
      <div className="flex flex-col gap-4 p-8 max-lg:hidden lg:max-w-150 lg:basis-2/5 lg:border-r lg:border-border lg:bg-(--surface-1)">
        <span role="status" className="sr-only">
          {t('加载中…')}
        </span>
        <Skeleton className="h-6 w-36" />
        <Skeleton className="h-4 w-56" />
        <Skeleton className="mt-2 h-14 w-full rounded-(--radius-card)" />
        <Skeleton className="h-14 w-full rounded-(--radius-card)" />
      </div>
      <div className="flex flex-1 flex-col gap-6 px-6 pt-[12vh]">
        <Skeleton className="ml-auto h-9 w-2/5 rounded-(--radius-window)" />
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </>
  );
}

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

export function DelayedDialogFallback({
  open = true,
  title,
  size = 'm',
  onClose,
  testId = 'dialog-loading',
}: DelayedDialogFallbackProps) {
  const { t } = useI18n();
  const shown = useDelayedLoading(open);
  if (!open || !shown) return null;
  const page = size === 'page';
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={t('加载中…')}
      style={{ zIndex: 'calc(var(--z-narrow-chrome) + 2)' }}
      className="fixed inset-0 flex items-center justify-center bg-background/60"
    >
      <div
        data-testid={testId}
        style={{
          width: page ? 'var(--settings-w)' : dialogWidth(DIALOG_SHELL_SIZE[size]),
          ...(page ? { height: 'var(--settings-h)' } : {}),
        }}
        className={`relative z-10 grid max-h-[calc(100vh-48px)] max-w-[calc(100%-2rem)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden p-0 text-ui text-popover-foreground ${DIALOG_FACE}${page ? ' route-page-dialog h-(--settings-h)' : ''}`}
      >
        <div className={`${DIALOG_HEAD_CLS} items-center justify-between pr-4`}>
          <span className={DIALOG_TITLE_CLS}>{title}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            tabIndex={-1}
            aria-label={t('关闭')}
            className="text-content-secondary hover:text-foreground"
            onClick={onClose}
          >
            <X />
          </Button>
        </div>
        <div className={`${DIALOG_BODY_CLS} flex min-h-48 flex-col gap-4`}>
          <Skeleton className="h-5 w-32" />
          <Skeleton className="h-14 w-full rounded-(--radius-card)" />
          <Skeleton className="h-14 w-full rounded-(--radius-card)" />
          <Skeleton className="h-14 w-3/4 rounded-(--radius-card)" />
        </div>
      </div>
    </div>
  );
}
