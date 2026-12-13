import { MessageSquareWarning, WifiOff } from 'lucide-react';
import {
  Component,
  type ComponentProps,
  type ComponentType,
  createElement,
  Fragment,
  lazy,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useConnectionOutage } from '../api/connection-state.js';
import { useI18n } from '../i18n/provider.js';
import { EmptyState } from './empty-state.js';

const registeredLazyPreloaders = new Set<() => Promise<unknown>>();

/**
 * Pre-resolves all registered `retryableLazy` wrappers (including newly registered nested lazy
 * chunks such as Settings sub-pages) so their very first render mounts synchronously in 0ms
 * without throwing a microtask Promise to `<Suspense>`.
 */
export async function warmAllRetryableLazy(): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    const batch = [...registeredLazyPreloaders];
    await Promise.allSettled(batch.map((preload) => preload()));
  }
}

/** Wraps React.lazy so preloaded modules render synchronously and rejected imports reset on remount. */
// biome-ignore lint/suspicious/noExplicitAny: React.lazy requires ComponentType<any> as its generic constraint
export function retryableLazy<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
  options?: { warmup?: boolean },
): ComponentType<ComponentProps<T>> {
  let resolved: T | null = null;
  let inflight: Promise<{ default: T }> | null = null;
  const loadFresh = (): Promise<{ default: T }> => {
    if (resolved !== null) return Promise.resolve({ default: resolved });
    if (inflight !== null) return inflight;
    const pending = load()
      .then((mod) => {
        resolved = mod.default;
        return mod;
      })
      .catch((error: unknown) => {
        inflight = null;
        LazyComponent = lazy(loadFresh);
        throw error;
      });
    inflight = pending;
    return pending;
  };
  let LazyComponent = lazy(loadFresh);
  if (options?.warmup !== false) {
    registeredLazyPreloaders.add(loadFresh);
  }
  return function RetryableLazyWrapper(props: ComponentProps<T>) {
    // Pin the element type for the lifetime of this mounted instance so resolving `loadFresh`
    // never swaps `LazyComponent` -> `resolved` on a subsequent re-render and remounts the subtree.
    const [{ Target }] = useState(() => ({ Target: resolved ?? LazyComponent }));
    return createElement(Target, props);
  };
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
  contextKey?: string;
}

const NETWORK_LOAD_ERROR =
  /Failed to fetch|dynamically imported module|Importing a module script failed|Load failed/i;

function isNetworkLoadError(error: unknown): boolean {
  return error instanceof Error && NETWORK_LOAD_ERROR.test(error.message);
}

function BoundaryFallback({
  onRetry,
  networkError,
}: {
  onRetry: () => void;
  networkError: boolean;
}) {
  const { t } = useI18n();
  const { connected, retryNow } = useConnectionOutage();
  const sawOfflineRef = useRef(!connected);

  useEffect(() => {
    if (networkError && connected) {
      retryNow();
    }
  }, [networkError, connected, retryNow]);

  useLayoutEffect(() => {
    if (!connected) {
      sawOfflineRef.current = true;
      return;
    }
    if (sawOfflineRef.current) {
      sawOfflineRef.current = false;
      onRetry();
    }
  }, [connected, onRetry]);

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
            retryNow();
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
  override state: BoundaryState = { failed: false, networkError: false, resetKey: 0 };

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
      ...(state.failed ? { failed: false, networkError: false, resetKey: state.resetKey + 1 } : {}),
    };
  }

  private retry = (): void => {
    this.setState((state) => ({
      failed: false,
      networkError: false,
      resetKey: state.resetKey + 1,
    }));
  };

  override render() {
    if (!this.state.failed)
      return <Fragment key={this.state.resetKey}>{this.props.children}</Fragment>;
    const fallback = (
      <BoundaryFallback onRetry={this.retry} networkError={this.state.networkError} />
    );
    return this.props.frame?.(fallback) ?? fallback;
  }
}
