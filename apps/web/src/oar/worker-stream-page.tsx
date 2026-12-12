import type { OarSessionStatus } from '@cairn/shared';
import { useEffect, useId, useState } from 'react';
import { Navigate, useParams } from 'react-router';
import { fetchWithSession } from '../api/auth.js';
import { Button } from '../components/ui/button.js';
import { StatusChip } from '../components/ui/status-chip.js';
import { useI18n } from '../i18n/provider.js';
import { OarInspectorContainer } from './inspector-container.js';
import type {
  OarWorkerStreamController,
  OarWorkerStreamControllerOptions,
} from './stream-controller.js';
import type { OarWorkerTerminalStatus } from './stream-model.js';
import { WorkerConversation } from './worker-conversation.js';

/** Session metadata is terminal only when the run cannot continue on its own. */
function terminalStatusOf(sessionOrStatus: unknown): OarWorkerTerminalStatus | null {
  const status =
    typeof sessionOrStatus === 'object' && sessionOrStatus !== null
      ? (sessionOrStatus as { status?: unknown }).status
      : sessionOrStatus;
  return status === 'completed' || status === 'failed' || status === 'rate_limited' ? status : null;
}

export type OarWorkerSessionStatusLoader = (
  sessionId: string,
) => Promise<OarWorkerTerminalStatus | null>;

async function fetchOarWorkerSessionStatus(
  sessionId: string,
): Promise<OarWorkerTerminalStatus | null> {
  const response = await fetchWithSession(`/api/oar/sessions/${encodeURIComponent(sessionId)}`, {
    cache: 'no-store',
  });
  if (!response.ok) return null;
  const body: unknown = await response.json();
  if (typeof body !== 'object' || body === null) return null;
  return terminalStatusOf((body as { session?: unknown }).session);
}

/**
 * A terminal status may be injected by a caller or read from
 * `/api/oar/sessions/:id`; a missing or failed read keeps the badge off rather
 * than guessing, so callers that omit the prop still render the stream.
 */
function useOarWorkerSessionStatus(
  sessionId: string,
  injected: OarSessionStatus | OarWorkerTerminalStatus | null | undefined,
  load: OarWorkerSessionStatusLoader | undefined,
): OarWorkerTerminalStatus | null {
  const [loaded, setLoaded] = useState<OarWorkerTerminalStatus | null>(null);

  useEffect(() => {
    if (injected !== undefined) return;
    let cancelled = false;
    const loader = load ?? fetchOarWorkerSessionStatus;
    loader(sessionId).then(
      (status) => {
        if (!cancelled) setLoaded(status);
      },
      () => {
        if (!cancelled) setLoaded(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [injected, load, sessionId]);

  return injected === undefined ? loaded : terminalStatusOf(injected);
}

interface OarWorkerInspectorProps {
  id: string;
}

/**
 * The six-tab inspector, a column beside the conversation while 详情 in the page head has it open. Closed, it takes no
 * space, so the conversation is the page's only column.
 */
function OarWorkerInspector({ id }: OarWorkerInspectorProps) {
  const { t } = useI18n();
  return (
    <section
      id={id}
      aria-label={t('详情')}
      data-testid="oar-worker-inspector-section"
      className="flex min-h-80 min-w-0 flex-none flex-col overflow-hidden rounded-(--radius-card) border border-border bg-card lg:h-full lg:min-h-0 lg:w-96"
    >
      <OarInspectorContainer
        className="min-h-0 min-w-0 flex-1 rounded-none shadow-none"
        labels={{
          tablist: t('工具'),
          loading: t('加载中…'),
          tabs: {
            tasks: t('任务'),
            diff: t('变更'),
            preview: t('预览'),
            shell: t('终端'),
            viewport: t('视口'),
            memory: t('记忆'),
          },
        }}
      />
    </section>
  );
}

export interface OarWorkerStreamPageViewProps {
  sessionId: string;
  sessionStatus?: OarSessionStatus | OarWorkerTerminalStatus | null;
  /** Test seams forwarded to the stream panel; production uses its defaults. */
  createController?: (options: OarWorkerStreamControllerOptions) => OarWorkerStreamController;
  createClientMessageId?: () => string;
}

export function OarWorkerStreamPageView({
  sessionId,
  sessionStatus,
  createController,
  createClientMessageId,
}: OarWorkerStreamPageViewProps) {
  const { t } = useI18n();
  // The panel reports terminal outcomes from the live stream, so a run that
  // settles while the page stays open updates the badge without a reload.
  const [streamTerminal, setStreamTerminal] = useState<OarWorkerTerminalStatus | null>(null);
  // Closed by default so the conversation keeps the page's focus and its whole width.
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const inspectorId = useId();
  const terminalStatus = streamTerminal ?? terminalStatusOf(sessionStatus);
  const badgeLabel =
    terminalStatus === 'completed'
      ? t('已完成')
      : terminalStatus === 'failed'
        ? t('失败')
        : terminalStatus === 'rate_limited'
          ? t('已限流')
          : null;
  const badgeTone =
    terminalStatus === 'completed' ? 'done' : terminalStatus === 'failed' ? 'failed' : 'confirm';

  return (
    <div className="flex h-full min-h-0 flex-col bg-(--surface-1)" data-route="oar-worker-stream">
      <header className="flex h-14 flex-none items-center gap-3 border-b border-border px-6">
        <h1 className="min-w-0 truncate voice-title text-title text-foreground">
          {t('运行记录流')}
        </h1>
        {terminalStatus !== null && badgeLabel !== null && (
          <span
            data-testid="oar-worker-session-status"
            data-status={terminalStatus}
            className="flex-none"
          >
            <StatusChip tone={badgeTone}>{badgeLabel}</StatusChip>
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={inspectorOpen}
          aria-controls={inspectorOpen ? inspectorId : undefined}
          data-testid="oar-worker-inspector-toggle"
          className="ml-auto flex-none aria-expanded:bg-menu-hover"
          onClick={() => setInspectorOpen((open) => !open)}
        >
          {t('详情')}
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-4 py-4 lg:flex-row lg:overflow-hidden">
        <div className="flex min-h-80 min-w-0 flex-1 justify-center lg:min-h-0">
          <div className="flex w-full max-w-3xl min-w-0 flex-col">
            <WorkerConversation
              key={sessionId}
              sessionId={sessionId}
              draftScope={`todo:${sessionId}`}
              createController={createController}
              createClientMessageId={createClientMessageId}
              onTerminalStatus={setStreamTerminal}
              rateLimited={terminalStatus === 'rate_limited'}
            />
          </div>
        </div>
        {inspectorOpen && <OarWorkerInspector id={inspectorId} />}
      </div>
    </div>
  );
}

export interface OarWorkerStreamPageProps {
  /** Injected terminal status; when omitted the page reads session metadata. */
  sessionStatus?: OarSessionStatus | OarWorkerTerminalStatus | null;
  /** Test seam for the session-metadata read; production uses the API. */
  loadSessionStatus?: OarWorkerSessionStatusLoader;
  createController?: (options: OarWorkerStreamControllerOptions) => OarWorkerStreamController;
  createClientMessageId?: () => string;
}

interface OarWorkerStreamRouteProps extends OarWorkerStreamPageProps {
  sessionId: string;
}

function OarWorkerStreamRoute({
  sessionId,
  sessionStatus,
  loadSessionStatus,
  createController,
  createClientMessageId,
}: OarWorkerStreamRouteProps) {
  const resolvedStatus = useOarWorkerSessionStatus(sessionId, sessionStatus, loadSessionStatus);
  return (
    <OarWorkerStreamPageView
      sessionId={sessionId}
      sessionStatus={resolvedStatus}
      createController={createController}
      createClientMessageId={createClientMessageId}
    />
  );
}

export function OarWorkerStreamPage({
  sessionStatus,
  loadSessionStatus,
  createController,
  createClientMessageId,
}: OarWorkerStreamPageProps = {}) {
  const { sessionId } = useParams<{ sessionId: string }>();
  if (sessionId === undefined || sessionId.trim() === '') {
    return <Navigate to="/app" replace />;
  }
  return (
    <OarWorkerStreamRoute
      sessionId={sessionId}
      sessionStatus={sessionStatus}
      loadSessionStatus={loadSessionStatus}
      createController={createController}
      createClientMessageId={createClientMessageId}
    />
  );
}
