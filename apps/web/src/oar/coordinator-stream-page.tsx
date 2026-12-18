import { ScrollText } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, useParams } from 'react-router';
import { NoticeLine } from '../components/chat/notice-line.js';
import { EmptyState } from '../components/empty-state.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import {
  type CoordinatorThreadPageOptions,
  type CoordinatorThreadStreamPage,
  fetchCoordinatorThreadStreamPage,
} from './coordinator-stream-client.js';
import { OarBackLink } from './sessions-list-panel.js';
import type { OarStreamDisplayItem } from './stream-model.js';
import { streamBadgeStatusOf } from './stream-model.js';
import { OarStreamView } from './stream-view.js';

export type CoordinatorStreamStatus = 'loading' | 'ready' | 'error';

export interface CoordinatorStreamState {
  status: CoordinatorStreamStatus;
  items: OarStreamDisplayItem[];
  error: string | null;
  /** Older history exists on the server and can be loaded backwards. */
  hasOlder: boolean;
  /** A backward page request is in flight. */
  loadingOlder: boolean;
  /** At least one older page is already mounted above the live tail. */
  olderLoaded: boolean;
  /** Last `loadOlder` failure, ready to show as a retryable notice. */
  loadOlderError: string | null;
}

export type CoordinatorThreadLoader = (
  threadId: string,
  options?: CoordinatorThreadPageOptions,
) => Promise<CoordinatorThreadStreamPage>;

export interface CoordinatorThreadStreamHandle {
  state: CoordinatorStreamState;
  retry: () => void;
  loadOlder: () => Promise<void>;
}

function loadingState(): CoordinatorStreamState {
  return {
    status: 'loading',
    items: [],
    error: null,
    hasOlder: false,
    loadingOlder: false,
    olderLoaded: false,
    loadOlderError: null,
  };
}

function readyState(page: CoordinatorThreadStreamPage): CoordinatorStreamState {
  return {
    status: 'ready',
    items: page.items,
    error: null,
    hasOlder: page.hasMore,
    loadingOlder: false,
    olderLoaded: false,
    loadOlderError: null,
  };
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Prepend an older page and drop any record already mounted above the tail so
 * a repeated or overlapping read never renders the same row twice.
 */
function mergeOlderItems(
  older: readonly OarStreamDisplayItem[],
  current: readonly OarStreamDisplayItem[],
): OarStreamDisplayItem[] {
  if (older.length === 0) return [...current];
  const known = new Set(current.map((item) => item.globalSeq));
  return [...older.filter((item) => !known.has(item.globalSeq)), ...current];
}

export function useCoordinatorThreadStream({
  threadId,
  loadPage = fetchCoordinatorThreadStreamPage,
}: {
  threadId: string;
  loadPage?: CoordinatorThreadLoader;
}): CoordinatorThreadStreamHandle {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<CoordinatorStreamState>(loadingState);
  // Latest state for the imperative `loadOlder` callback, which runs outside
  // the render that produced it.
  const stateRef = useRef(state);
  stateRef.current = state;
  // Bumped whenever the thread or attempt changes, so a stale older page that
  // resolves after a switch never lands on the new thread.
  const generationRef = useRef(0);

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    let cancelled = false;
    setState(loadingState());
    loadPage(threadId).then(
      (page) => {
        if (cancelled || generationRef.current !== generation) return;
        setState(readyState(page));
      },
      (error: unknown) => {
        if (cancelled || generationRef.current !== generation) return;
        setState({ ...loadingState(), status: 'error', error: errorMessageOf(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt, loadPage, threadId]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  const loadOlder = useCallback(async (): Promise<void> => {
    const current = stateRef.current;
    if (current.status !== 'ready' || current.loadingOlder || !current.hasOlder) return;
    const earliest = current.items[0]?.globalSeq;
    if (earliest === undefined || earliest <= 0) {
      setState((previous) => ({ ...previous, hasOlder: false }));
      return;
    }
    const generation = generationRef.current;
    setState((previous) => ({ ...previous, loadingOlder: true, loadOlderError: null }));
    try {
      const page = await loadPage(threadId, { beforeSeq: earliest });
      if (generationRef.current !== generation) return;
      setState((previous) => {
        if (previous.status !== 'ready') return previous;
        return {
          ...previous,
          items: mergeOlderItems(page.items, previous.items),
          hasOlder: page.hasMore && page.records.length > 0,
          loadingOlder: false,
          olderLoaded: previous.olderLoaded || page.records.length > 0,
          loadOlderError: null,
        };
      });
    } catch (error) {
      if (generationRef.current !== generation) return;
      setState((previous) => ({
        ...previous,
        loadingOlder: false,
        loadOlderError: errorMessageOf(error),
      }));
    }
  }, [loadPage, threadId]);

  return { state, retry, loadOlder };
}

export interface CoordinatorStreamPageViewProps {
  state: CoordinatorStreamState;
  onRetry?: (() => void) | undefined;
  onLoadOlder?: (() => void) | undefined;
}

export function CoordinatorStreamPageView({
  state,
  onRetry,
  onLoadOlder,
}: CoordinatorStreamPageViewProps) {
  const { t } = useI18n();
  const olderErrorMessage = state.loadOlderError?.trim() ?? '';
  const streamStatus = streamBadgeStatusOf({
    items: state.items,
    connection:
      state.status === 'error' ? 'error' : state.status === 'loading' ? 'loading' : 'live',
  });
  return (
    <div
      className="flex h-full min-h-0 flex-col bg-(--surface-1) sm:p-(--sheet-inset)"
      data-route="oar-coordinator-stream"
    >
      <div className="sheet relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <header
          data-tauri-drag-region="deep"
          className="desktop-titlebar-head flex h-14 flex-none items-center gap-3 border-b border-border pl-[max(1.5rem,var(--titlebar-inset-left))] pr-6"
        >
          <OarBackLink
            to="/oar/sessions"
            label={t('返回轨迹')}
            testId="oar-coordinator-back-link"
          />
          <h1 className="min-w-0 truncate text-title font-semibold text-foreground">
            {t('运行记录流')}
          </h1>
        </header>
        <div className="flex min-h-0 flex-1 justify-center overflow-hidden px-4 py-4">
          <section
            data-testid="oar-coordinator-stream-page"
            data-status={state.status}
            className="flex min-h-0 w-full max-w-3xl min-w-0 flex-col gap-3"
          >
            {state.status === 'loading' && (
              <NoticeLine
                testId="oar-coordinator-stream-status"
                layout="separator"
                tone="waiting"
                waiting
                label={
                  <span data-testid="oar-coordinator-stream-status-label">
                    {t('正在加载轨迹…')}
                  </span>
                }
              />
            )}
            {state.status === 'error' && (
              <NoticeLine
                testId="oar-coordinator-stream-error"
                layout="separator"
                tone="danger"
                label={t('未能加载轨迹')}
                detail={
                  state.error === null || state.error.trim() === ''
                    ? undefined
                    : { lines: [], raw: state.error }
                }
                detailTestId="oar-coordinator-stream-error-raw"
                actions={
                  onRetry === undefined ? undefined : (
                    <Button
                      data-testid="oar-coordinator-stream-retry"
                      variant="secondary"
                      size="sm"
                      className="pointer-coarse:h-11"
                      onClick={onRetry}
                    >
                      {t('重试')}
                    </Button>
                  )
                }
              />
            )}
            {state.status === 'ready' && state.items.length > 0 && (
              <div
                data-testid="oar-coordinator-stream-items"
                className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
              >
                {olderErrorMessage !== '' && (
                  <NoticeLine
                    testId="oar-coordinator-older-error"
                    layout="separator"
                    tone="danger"
                    label={t('未能加载，重试')}
                    detail={{ lines: [], raw: olderErrorMessage }}
                    detailTestId="oar-coordinator-older-error-raw"
                    actions={
                      onLoadOlder === undefined ? undefined : (
                        <Button
                          data-testid="oar-coordinator-older-retry"
                          variant="secondary"
                          size="sm"
                          className="pointer-coarse:h-11"
                          onClick={onLoadOlder}
                        >
                          {t('重试')}
                        </Button>
                      )
                    }
                  />
                )}
                <OarStreamView
                  items={state.items}
                  displayMode="coordinator"
                  streamStatus={streamStatus}
                  hasOlder={state.hasOlder}
                  loadingOlder={state.loadingOlder}
                  olderLoaded={state.olderLoaded}
                  onLoadOlder={onLoadOlder}
                />
              </div>
            )}
            {state.status === 'ready' && state.items.length === 0 && (
              <EmptyState
                testId="oar-coordinator-stream-empty"
                icon={ScrollText}
                title={t('暂无记录')}
                description={t('Coordinator 开始回复后，它的每一步会出现在这里。')}
              />
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function CoordinatorThreadStreamRoute({ threadId }: { threadId: string }) {
  const { state, retry, loadOlder } = useCoordinatorThreadStream({ threadId });
  const onLoadOlder = useCallback(() => {
    void loadOlder();
  }, [loadOlder]);
  return <CoordinatorStreamPageView state={state} onRetry={retry} onLoadOlder={onLoadOlder} />;
}

export function CoordinatorStreamPage() {
  const { threadId } = useParams<{ threadId: string }>();
  if (threadId === undefined || threadId.trim() === '') {
    return <Navigate to="/app" replace />;
  }
  return <CoordinatorThreadStreamRoute threadId={threadId} />;
}
