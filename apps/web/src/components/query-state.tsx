import { cn } from 'cn';
import { TriangleAlert } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { onConnectionRestored, useConnectionOutage } from '../api/connection-state.js';
import { useLiveData } from '../api/provider.js';
import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import { EmptyState } from './empty-state.js';
import { Skeleton } from './ui/skeleton.js';

export interface QueryLike {
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: () => unknown;
}

export function mergeQueries(...queries: QueryLike[]): QueryLike {
  return {
    isPending: queries.some((q) => q.isPending),
    isError: queries.some((q) => q.isError),
    isFetching: queries.some((q) => q.isFetching),
    refetch: () => Promise.all(queries.filter((q) => q.isError).map((q) => q.refetch())),
  };
}

export function withInstanceFailure(
  query: QueryLike | undefined,
  instanceQuery: { isError: boolean; isFetching: boolean; refetch: () => unknown } | undefined,
): QueryLike | undefined {
  if (query === undefined || instanceQuery === undefined) return query;
  if (!query.isPending || !instanceQuery.isError) return query;
  return {
    isPending: false,
    isError: true,
    isFetching: instanceQuery.isFetching,
    refetch: instanceQuery.refetch,
  };
}

export type QueryPhase = 'loading' | 'error' | 'empty' | 'ready';

export function queryPhase(
  query: Pick<QueryLike, 'isPending' | 'isError'> | undefined,
  isEmpty: boolean,
  errorWins = false,
): QueryPhase {
  if (query?.isPending) return 'loading';
  if (query?.isError && (isEmpty || errorWins)) return 'error';
  return isEmpty ? 'empty' : 'ready';
}

interface QueryBoundaryProps {
  query: QueryLike | undefined;
  isEmpty: boolean;
  empty: ReactNode;
  loadingLabel: string;
  errorTitle: string;
  errorWins?: boolean;
  active?: boolean;
  className?: string;
  skeletonRows?: number;
  skeleton?: ReactNode;
  children: ReactNode;
}

export function QueryBoundary({
  query,
  isEmpty,
  empty,
  loadingLabel,
  errorTitle,
  errorWins,
  active = true,
  className,
  skeletonRows = 3,
  skeleton,
  children,
}: QueryBoundaryProps) {
  const { t } = useI18n();
  const { instanceQuery } = useLiveData();
  const { connected, retryNow } = useConnectionOutage();
  const effective = withInstanceFailure(query, instanceQuery);
  const phase = queryPhase(effective, isEmpty, errorWins);
  const showSkeleton = useDelayedLoading(phase === 'loading');
  const effectiveRef = useRef(effective);
  effectiveRef.current = effective;
  useEffect(() => {
    return onConnectionRestored(() => {
      if (effectiveRef.current?.isError) void effectiveRef.current.refetch();
    });
  }, []);
  const wasDisconnectedRef = useRef(false);
  useEffect(() => {
    if (!connected) {
      wasDisconnectedRef.current = true;
      return;
    }
    if (!wasDisconnectedRef.current) return;
    wasDisconnectedRef.current = false;
    if (effective?.isError) void effective.refetch();
  }, [connected, effective]);
  if (phase === 'loading') {
    if (!active) return null;
    if (!showSkeleton) {
      return (
        <div
          data-testid="query-loading-delay"
          aria-busy="true"
          className={cn('min-h-16', className)}
        />
      );
    }
    return (
      <div
        data-testid="query-loading"
        aria-busy="true"
        className={cn('flex flex-col', skeleton === undefined && 'gap-3 pt-2', className)}
      >
        <span role="status" className="sr-only">
          {loadingLabel}
        </span>
        {skeleton ??
          Array.from({ length: skeletonRows }, (_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
      </div>
    );
  }
  if (phase === 'error') {
    if (!active) return null;
    return (
      <EmptyState
        testId="query-error"
        icon={TriangleAlert}
        title={errorTitle}
        description={t('请检查网络后重试。')}
        action={{
          label: t('重试'),
          disabled: effective?.isFetching,
          onClick: () => {
            if (!connected) retryNow();
            void effective?.refetch();
          },
        }}
        className={className}
      />
    );
  }
  return phase === 'empty' ? empty : children;
}
