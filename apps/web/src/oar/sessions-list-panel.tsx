import type { OarSession, OarSessionStatus } from '@cairn/shared';
import { ChevronRight, ScrollText } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { NoticeLine } from '../components/chat/notice-line.js';
import { EmptyState } from '../components/empty-state.js';
import { ListCard, ListRow } from '../components/list-card.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import { listOarSessions } from './api.js';
import { oarWorkerSessionPath } from './session-link.js';

export type SessionsListStatus = 'loading' | 'ready' | 'error';

export interface SessionsListState {
  status: SessionsListStatus;
  sessions: OarSession[];
  error: string | null;
}

export type OarSessionsLoader = () => Promise<OarSession[]>;

export interface OarSessionsHandle {
  state: SessionsListState;
  retry: () => void;
}

function loadingState(): SessionsListState {
  return { status: 'loading', sessions: [], error: null };
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const loadOarSessionList: OarSessionsLoader = async () => (await listOarSessions()).sessions;

export function useOarSessionList({
  load = loadOarSessionList,
}: {
  load?: OarSessionsLoader;
} = {}): OarSessionsHandle {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<SessionsListState>(loadingState);

  useEffect(() => {
    let cancelled = false;
    setState(loadingState());
    load().then(
      (sessions) => {
        if (!cancelled) setState({ status: 'ready', sessions, error: null });
      },
      (error: unknown) => {
        if (!cancelled) setState({ status: 'error', sessions: [], error: errorMessageOf(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt, load]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { state, retry };
}

export function oarCoordinatorThreadPath(threadId: string): string {
  if (threadId.trim() === '') {
    throw new Error('Coordinator thread id is required');
  }
  return `/oar/coordinator/${encodeURIComponent(threadId)}`;
}

const CHIEF_THREAD_PREFIX = 'chief-';

/**
 * A Coordinator row points at the thread stream when it carries a thread id in
 * `runtimeSessionId`, or when the Coordinator session itself is a `chief-`
 * thread (the record endpoint keys those rows by thread id). Rows without
 * either stay honestly non-clickable.
 */
function resolveCoordinatorThreadId(session: OarSession): string | null {
  if (session.kind !== 'coordinator') return null;
  const parentThreadId = session.parentChiefThreadId?.trim() ?? '';
  if (parentThreadId !== '') return parentThreadId;
  const runtimeThreadId = session.runtimeSessionId?.trim() ?? '';
  if (
    runtimeThreadId.startsWith(CHIEF_THREAD_PREFIX) &&
    runtimeThreadId.length > CHIEF_THREAD_PREFIX.length
  ) {
    return runtimeThreadId;
  }
  const sessionId = session.id.trim();
  return sessionId.startsWith(CHIEF_THREAD_PREFIX) && sessionId.length > CHIEF_THREAD_PREFIX.length
    ? sessionId
    : null;
}

function statusLabel(status: OarSessionStatus, t: (key: string) => string): string {
  switch (status) {
    case 'opening':
      return t('正在连接');
    case 'active':
      return t('运行中');
    case 'warm_idle':
      return t('已连接');
    case 'disposed':
      return t('已过期');
    case 'completed':
      return t('已完成');
    case 'failed':
      return t('失败');
    default:
      return status;
  }
}

export interface SessionsListPanelProps {
  state: SessionsListState;
  onRetry?: (() => void) | undefined;
}

export function SessionsListPanel({ state, onRetry }: SessionsListPanelProps) {
  const { t } = useI18n();
  return (
    <section
      data-testid="oar-sessions-panel"
      data-status={state.status}
      className="flex min-h-0 w-full max-w-3xl min-w-0 flex-col gap-3"
    >
      {state.status === 'loading' && (
        <NoticeLine
          testId="oar-sessions-status"
          layout="separator"
          tone="waiting"
          waiting
          label={<span data-testid="oar-sessions-status-label">{t('正在加载轨迹…')}</span>}
        />
      )}
      {state.status === 'error' && (
        <NoticeLine
          testId="oar-sessions-error"
          layout="separator"
          tone="danger"
          label={t('未能加载轨迹')}
          detail={
            state.error === null || state.error.trim() === ''
              ? undefined
              : { lines: [], raw: state.error }
          }
          detailTestId="oar-sessions-error-raw"
          actions={
            onRetry === undefined ? undefined : (
              <Button
                data-testid="oar-sessions-retry"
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
      {state.status === 'ready' && state.sessions.length === 0 && (
        <EmptyState
          testId="oar-sessions-empty"
          icon={ScrollText}
          title={t('暂无记录')}
          description={t('Coordinator 或任务运行后，每一次运行会列在这里。')}
        />
      )}
      {state.status === 'ready' && state.sessions.length > 0 && (
        <ListCard>
          {state.sessions.map((session) => {
            const subtitle = statusLabel(session.status, t);
            if (session.kind === 'coordinator') {
              const threadId = resolveCoordinatorThreadId(session);
              if (threadId === null) {
                // No route target: keep the row non-clickable instead of a dead link.
                return (
                  <div
                    key={session.id}
                    data-testid="oar-session-static"
                    data-session-id={session.id}
                  >
                    <ListRow title={session.id} subtitle={subtitle} />
                  </div>
                );
              }
              return (
                <Link
                  key={session.id}
                  to={oarCoordinatorThreadPath(threadId)}
                  data-testid="oar-coordinator-session-link"
                  data-session-id={session.id}
                  className="block min-w-0 hover:bg-(--hover-1)"
                >
                  <ListRow
                    title={<span className="font-mono">{session.id}</span>}
                    subtitle={subtitle}
                    trailing={
                      <span className="inline-flex items-center gap-1">
                        {t('打开')}
                        <ChevronRight aria-hidden="true" strokeWidth={1.75} className="size-4" />
                      </span>
                    }
                  />
                </Link>
              );
            }
            return (
              <Link
                key={session.id}
                to={oarWorkerSessionPath(session.id)}
                data-testid="oar-session-link"
                className="block min-w-0 hover:bg-(--hover-1)"
              >
                <ListRow
                  title={<span className="font-mono">{session.id}</span>}
                  subtitle={subtitle}
                  trailing={
                    <span className="inline-flex items-center gap-1">
                      {t('打开')}
                      <ChevronRight aria-hidden="true" strokeWidth={1.75} className="size-4" />
                    </span>
                  }
                />
              </Link>
            );
          })}
        </ListCard>
      )}
    </section>
  );
}

export interface OarSessionsPageViewProps {
  state: SessionsListState;
  onRetry?: (() => void) | undefined;
}

export function OarSessionsPageView({ state, onRetry }: OarSessionsPageViewProps) {
  const { t } = useI18n();
  return (
    <div className="flex h-full min-h-0 flex-col bg-(--surface-1)" data-route="oar-sessions">
      <header className="flex h-14 flex-none items-center border-b border-border px-6">
        <h1 className="min-w-0 truncate voice-title text-title text-foreground">{t('轨迹')}</h1>
      </header>
      <div className="flex min-h-0 flex-1 justify-center overflow-hidden px-4 py-4">
        <SessionsListPanel state={state} onRetry={onRetry} />
      </div>
    </div>
  );
}

export interface OarSessionsPageProps {
  /** Test seam for the session list fetch; production uses the default loader. */
  load?: OarSessionsLoader;
}

export function OarSessionsPage({ load }: OarSessionsPageProps = {}) {
  const { state, retry } = useOarSessionList(load === undefined ? {} : { load });
  return <OarSessionsPageView state={state} onRetry={retry} />;
}
