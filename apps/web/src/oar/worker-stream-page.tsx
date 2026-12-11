import type { OarSessionStatus } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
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
  OarWorkerTerminalStatus,
} from './stream-controller.js';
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

export interface OarWorkerInspectorSectionProps {
  /** Initial disclosure state; the trigger owns it afterwards. */
  defaultOpen?: boolean;
  className?: string;
}

/**
 * A quiet, hairline-bordered disclosure around the six-tab inspector. Closed by
 * default so the worker stream keeps the route's focus, and native-button
 * triggered so keyboard and coarse-pointer use both work.
 */
export function OarWorkerInspectorSection({
  defaultOpen = false,
  className,
}: OarWorkerInspectorSectionProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const regionId = useId();

  return (
    <section
      data-testid="oar-worker-inspector-section"
      data-open={open ? 'true' : 'false'}
      className={cn(
        'flex min-h-0 min-w-0 flex-col overflow-hidden rounded-(--radius-card) border border-border bg-card',
        open ? 'lg:min-h-0 lg:flex-1' : 'flex-none',
        className,
      )}
    >
      <Button
        type="button"
        variant="ghost"
        aria-expanded={open}
        aria-controls={open ? regionId : undefined}
        data-testid="oar-worker-inspector-toggle"
        className="h-auto min-h-9 w-full min-w-0 flex-none justify-between gap-2 rounded-none px-3 text-ui text-content-secondary pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <ChevronRight
            aria-hidden="true"
            strokeWidth={1.75}
            className={cn('size-4 flex-none', open && 'rotate-90')}
          />
          <span className="truncate">{t('详情')}</span>
        </span>
        <span className="flex-none text-ui text-content-secondary">
          {open ? t('收起') : t('展开')}
        </span>
      </Button>
      {open && (
        <div id={regionId} className="flex min-h-0 min-w-0 flex-1 flex-col">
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
        </div>
      )}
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
        <div className="flex min-w-0 flex-none flex-col lg:h-full lg:w-96">
          <OarWorkerInspectorSection />
        </div>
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
