import { MessageSquareWarning, WifiOff } from 'lucide-react';
import {
  Component,
  type ComponentProps,
  type ComponentType,
  createContext,
  createElement,
  Fragment,
  lazy,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { onConnectionRestored, useConnectionOutage } from '../api/connection-state.js';
import { useI18n } from '../i18n/provider.js';
import { EmptyState } from './empty-state.js';

const AUTO_RETRY_DELAYS_MS = [1500, 4000, 10_000] as const;
const LazyResetContext = createContext(0);

function extractFailedAssetUrl(error: unknown): string | null {
  if (!(error instanceof Error) || typeof window === 'undefined') return null;
  const locationOrigin = window.location?.origin;
  if (typeof locationOrigin !== 'string' || locationOrigin === '') return null;
  const match = /https?:\/\/[^\s"'()]+?\.m?js(?:\?[^\s"'()]*)?/i.exec(error.message);
  if (match === null) return null;
  try {
    const parsed = new URL(match[0]);
    if (parsed.origin !== locationOrigin) return null;
    parsed.searchParams.delete('cairn_retry');
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Wraps React.lazy so preloaded modules render synchronously and rejected imports reset on remount. */
// biome-ignore lint/suspicious/noExplicitAny: React.lazy requires ComponentType<any> as its generic constraint
export function retryableLazy<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
  options?: { warmup?: boolean; pick?: (mod: Record<string, unknown>) => T | undefined },
): ComponentType<ComponentProps<T>> & { preload: () => Promise<{ default: T }> } {
  let resolved: T | null = null;
  let inflight: Promise<{ default: T }> | null = null;
  let failedAtGeneration: number | null = null;
  let retryUrl: string | null = null;
  let retryAttempt = 0;
  const pick = options?.pick;
  const loadOnce = (): Promise<{ default: T }> => {
    if (retryUrl === null) return load();
    const freshUrl = new URL(retryUrl);
    freshUrl.searchParams.set('cairn_retry', String(retryAttempt));
    return (
      import(/* @vite-ignore */ freshUrl.toString()) as Promise<Record<string, unknown>>
    ).then((mod) => {
      const picked = pick !== undefined ? pick(mod) : (mod.default as T | undefined);
      if (picked === undefined) return load();
      return { default: picked };
    });
  };
  const loadFresh = (generation = 0): Promise<{ default: T }> => {
    if (resolved !== null) return Promise.resolve({ default: resolved });
    if (inflight !== null) return inflight;
    const pending = loadOnce()
      .then((mod) => {
        resolved = mod.default;
        failedAtGeneration = null;
        retryUrl = null;
        return mod;
      })
      .catch((error: unknown) => {
        const extracted = extractFailedAssetUrl(error);
        if (extracted !== null) {
          retryUrl = extracted;
          retryAttempt += 1;
        }
        inflight = null;
        failedAtGeneration = generation;
        throw error;
      });
    inflight = pending;
    return pending;
  };
  let LazyComponent = lazy(() => loadFresh(0));
  function RetryableLazyWrapper(props: ComponentProps<T>) {
    const generation = useContext(LazyResetContext);
    // Pin the element type for the lifetime of this mounted instance so resolving `loadFresh`
    // never swaps `LazyComponent` -> `resolved` on a subsequent re-render and remounts the subtree.
    const [{ Target }] = useState(() => {
      if (resolved !== null) return { Target: resolved };
      if (failedAtGeneration !== null && failedAtGeneration !== generation) {
        failedAtGeneration = null;
        LazyComponent = lazy(() => loadFresh(generation));
      }
      return { Target: LazyComponent };
    });
    return createElement(Target, props);
  }
  RetryableLazyWrapper.preload = () => loadFresh(0);
  return RetryableLazyWrapper;
}

interface BoundaryProps {
  children: ReactNode;
  resetKey?: string;
  frame?: (fallback: ReactNode) => ReactNode;
}

interface BoundaryState {
  failed: boolean;
  networkError: boolean;
  resetKey: number;
  autoRetryCount: number;
  contextKey?: string;
}

const NETWORK_LOAD_ERROR =
  /Failed to fetch|dynamically imported module|Importing a module script failed|Load failed/i;

function isNetworkLoadError(error: unknown): boolean {
  return error instanceof Error && NETWORK_LOAD_ERROR.test(error.message);
}

function browserOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function BoundaryFallback({
  onRetry,
  onAutoRetry,
  networkError,
  autoRetryCount,
}: {
  onRetry: () => void;
  onAutoRetry: () => void;
  networkError: boolean;
  autoRetryCount: number;
}) {
  const { t } = useI18n();
  const { connected, retryNow } = useConnectionOutage();
  const sawOfflineRef = useRef(!connected);
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;
  const onAutoRetryRef = useRef(onAutoRetry);
  onAutoRetryRef.current = onAutoRetry;

  useLayoutEffect(() => {
    if (!connected) {
      sawOfflineRef.current = true;
      return;
    }
    if (sawOfflineRef.current) {
      sawOfflineRef.current = false;
      onRetryRef.current();
    }
  }, [connected]);

  useEffect(() => {
    if (!networkError) return;
    const handleOnline = () => onRetryRef.current();
    const handleWake = () => {
      if (browserOnline()) onRetryRef.current();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && browserOnline()) onRetryRef.current();
    };
    const stopRestored = onConnectionRestored(handleOnline);
    const hasWindow =
      typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    const hasDoc =
      typeof document !== 'undefined' && typeof document.addEventListener === 'function';
    if (hasWindow) {
      window.addEventListener('online', handleOnline);
      window.addEventListener('focus', handleWake);
    }
    if (hasDoc) {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      stopRestored();
      if (hasWindow) {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('focus', handleWake);
      }
      if (hasDoc) {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [networkError]);

  useEffect(() => {
    if (!networkError || !connected || !browserOnline()) return;
    const delay = AUTO_RETRY_DELAYS_MS[autoRetryCount];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      if (browserOnline()) onAutoRetryRef.current();
    }, delay);
    return () => clearTimeout(timer);
  }, [networkError, connected, autoRetryCount]);

  if (!connected || networkError) {
    return (
      <EmptyState
        testId="error-boundary"
        icon={WifiOff}
        title={t('当前无法连接服务器')}
        description={t('恢复连接后自动重试。')}
        action={{
          label: t('立即重试'),
          onClick: () => {
            if (!connected) retryNow();
            onRetry();
          },
        }}
        className="h-full min-h-40"
      />
    );
  }

  return (
    <EmptyState
      testId="error-boundary"
      icon={MessageSquareWarning}
      title={t('这一块出错了')}
      description={t('页面其余部分还在，重试会重新打开这一块。')}
      action={{ label: t('重试'), onClick: onRetry }}
      className="h-full min-h-40"
    />
  );
}

export class SubtreeErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = {
    failed: false,
    networkError: false,
    resetKey: 0,
    autoRetryCount: 0,
  };

  static getDerivedStateFromError(error: unknown): Pick<BoundaryState, 'failed' | 'networkError'> {
    return { failed: true, networkError: isNetworkLoadError(error) };
  }

  static getDerivedStateFromProps(
    props: BoundaryProps,
    state: BoundaryState,
  ): Partial<BoundaryState> | null {
    if (props.resetKey === state.contextKey) return null;
    return {
      contextKey: props.resetKey,
      ...(state.failed
        ? { failed: false, networkError: false, resetKey: state.resetKey + 1, autoRetryCount: 0 }
        : { autoRetryCount: 0 }),
    };
  }

  private retry = (): void => {
    this.setState((state) => ({
      failed: false,
      networkError: false,
      resetKey: state.resetKey + 1,
      autoRetryCount: 0,
    }));
  };

  private autoRetry = (): void => {
    this.setState((state) => ({
      failed: false,
      networkError: false,
      resetKey: state.resetKey + 1,
      autoRetryCount: state.autoRetryCount + 1,
    }));
  };

  override render() {
    if (!this.state.failed)
      return (
        <LazyResetContext.Provider value={this.state.resetKey}>
          <Fragment key={this.state.resetKey}>{this.props.children}</Fragment>
        </LazyResetContext.Provider>
      );
    const fallback = (
      <BoundaryFallback
        onRetry={this.retry}
        onAutoRetry={this.autoRetry}
        networkError={this.state.networkError}
        autoRetryCount={this.state.autoRetryCount}
      />
    );
    return this.props.frame?.(fallback) ?? fallback;
  }
}
