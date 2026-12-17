import { latestGitReceipt, type OarSessionStatus, type StreamRecord } from '@cairn/shared';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Navigate, useParams } from 'react-router';
import { fetchWithSession } from '../api/auth.js';
import { type ModelControl, useSessionModelControl } from '../api/conversation-model.js';
import { useNarrow } from '../board/use-narrow.js';
import { useComposerModel } from '../chief/composer-model-chip.js';
import { Button } from '../components/ui/button.js';
import { StatusChip } from '../components/ui/status-chip.js';
import { useI18n } from '../i18n/provider.js';
import { OarInspectorContainer } from './inspector-container.js';
import type { OarInspectorDiffFile } from './inspector-diff-panel.js';
import { createMachineShellAdapter } from './machine-shell-adapter.js';
import { OarBackLink } from './sessions-list-panel.js';
import type {
  OarWorkerStreamController,
  OarWorkerStreamControllerOptions,
} from './stream-controller.js';
import type { OarStreamBadgeStatus, OarWorkerTerminalStatus } from './stream-model.js';
import { WorkerConversation } from './worker-conversation.js';

/** Session metadata is terminal only when the run cannot continue on its own. */
function terminalStatusOf(sessionOrStatus: unknown): OarWorkerTerminalStatus | null {
  const status =
    typeof sessionOrStatus === 'object' && sessionOrStatus !== null
      ? (sessionOrStatus as { status?: unknown }).status
      : sessionOrStatus;
  return status === 'completed' || status === 'failed' || status === 'rate_limited' ? status : null;
}

interface OarWorkerSessionMeta {
  status: OarWorkerTerminalStatus | null;
  machineId: string | null;
}

export type OarWorkerSessionStatusLoader = (
  sessionId: string,
) => Promise<OarWorkerTerminalStatus | null>;

async function fetchOarWorkerSessionMeta(sessionId: string): Promise<OarWorkerSessionMeta> {
  const response = await fetchWithSession(`/api/oar/sessions/${encodeURIComponent(sessionId)}`, {
    cache: 'no-store',
  });
  if (!response.ok) return { status: null, machineId: null };
  const body: unknown = await response.json();
  if (typeof body !== 'object' || body === null) return { status: null, machineId: null };
  const session = (body as { session?: unknown }).session;
  const rawMachineId =
    typeof session === 'object' && session !== null
      ? (session as { machineId?: unknown }).machineId
      : null;
  const machineId =
    typeof rawMachineId === 'string' && rawMachineId.trim() !== '' ? rawMachineId.trim() : null;
  return { status: terminalStatusOf(session), machineId };
}

/**
 * A terminal status may be injected by a caller or read from
 * `/api/oar/sessions/:id`; a missing or failed read keeps the badge off rather
 * than guessing, so callers that omit the prop still render the stream.
 */
function useOarWorkerSessionMeta(
  sessionId: string,
  injected: OarSessionStatus | OarWorkerTerminalStatus | null | undefined,
  load: OarWorkerSessionStatusLoader | undefined,
): OarWorkerSessionMeta {
  const [loaded, setLoaded] = useState<{ sessionId: string; meta: OarWorkerSessionMeta } | null>(
    null,
  );

  useEffect(() => {
    if (injected !== undefined && load !== undefined) return;
    let cancelled = false;
    const promise =
      load !== undefined
        ? load(sessionId).then((status): OarWorkerSessionMeta => ({ status, machineId: null }))
        : fetchOarWorkerSessionMeta(sessionId);
    promise.then(
      (meta) => {
        if (!cancelled) setLoaded({ sessionId, meta });
      },
      () => {
        if (!cancelled) setLoaded({ sessionId, meta: { status: null, machineId: null } });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [injected, load, sessionId]);

  const current = loaded?.sessionId === sessionId ? loaded.meta : null;
  return {
    status: injected === undefined ? (current?.status ?? null) : terminalStatusOf(injected),
    machineId: current?.machineId ?? null,
  };
}

const FILE_EDIT_TOOL_RE =
  /^(?:write|edit|multiedit|multi_edit|replace_file_content|write_to_file|apply_patch)$/i;

function toolTouchedPath(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name : '';
  if (!FILE_EDIT_TOOL_RE.test(name)) return null;
  const input =
    typeof record.input === 'object' && record.input !== null && !Array.isArray(record.input)
      ? (record.input as Record<string, unknown>)
      : null;
  if (input === null) return null;
  for (const key of ['file_path', 'filePath', 'path', 'TargetFile']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

export function sessionDiffFilesOf(records: readonly StreamRecord[]): OarInspectorDiffFile[] {
  const receipt = latestGitReceipt(records);
  if (receipt !== null && receipt.files.length > 0) {
    return receipt.files.map((path) => ({
      path,
      status: 'modified',
      additions: 0,
      deletions: 0,
    }));
  }
  const seen = new Set<string>();
  const files: OarInspectorDiffFile[] = [];
  for (const record of records) {
    if (record.kind !== 'tool') continue;
    const path = toolTouchedPath(record.payload);
    if (path === null || seen.has(path)) continue;
    seen.add(path);
    files.push({ path, status: 'modified', additions: 0, deletions: 0 });
  }
  return files;
}

interface OarWorkerInspectorProps {
  id: string;
  diffFiles: readonly OarInspectorDiffFile[];
  machineId?: string | null;
}

/**
 * The four-tab inspector, a column beside the conversation while 详情 in the page head has it open. Closed, it takes no
 * space, so the conversation is the page's only column.
 */
function OarWorkerInspector({ id, diffFiles, machineId = null }: OarWorkerInspectorProps) {
  const { t } = useI18n();
  const shellBanner = t('手动终端已就绪；当前未连接执行机终端，按键不会发送到执行机。');
  const loadShellAdapter = useMemo(() => createMachineShellAdapter(shellBanner), [shellBanner]);
  const shellRunners = useMemo(
    () =>
      machineId !== null && machineId.trim() !== '' ? [{ id: machineId, label: machineId }] : [],
    [machineId],
  );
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
            diff: t('变更'),
            preview: t('预览'),
            shell: t('终端'),
            viewport: t('视口'),
          },
        }}
        diffPanelProps={{
          files: diffFiles,
          labels: {
            title: t('变更文件'),
            toggleLabel: t('对比视图'),
            unified: t('统一视图'),
            split: t('分栏视图'),
            empty: t('暂无变更文件'),
            loading: t('正在加载变更…'),
            error: t('未能加载变更'),
            selectFile: t('选择一个文件查看变更'),
            noDiff: t('暂无可展示的差异'),
            fileCount: t('{n} 个文件'),
            truncated: t('还有 {n} 行未展示'),
            status: {
              added: t('新增'),
              modified: t('修改'),
              deleted: t('删除'),
              renamed: t('重命名'),
            },
          },
        }}
        previewPanelProps={{
          versions: [],
          labels: {
            title: t('交付物'),
            versionsLabel: t('交付物版本'),
            frameTitle: t('交付物预览'),
            empty: t('暂无交付物版本'),
            loading: t('正在加载预览…'),
            error: t('未能加载预览'),
            noVersion: t('选择一个版本进行预览'),
            emptyVersion: t('该版本没有可预览的内容'),
            uncompiled: t('该 TSX 版本尚未编译'),
            externalBlocked: t('该版本引用了外部资源，未加载'),
            kind: { html: 'HTML', tsx: 'TSX' },
          },
        }}
        shellPanelProps={{
          runners: shellRunners,
          loadAdapter: shellRunners.length > 0 ? loadShellAdapter : undefined,
          labels: {
            title: t('手动终端'),
            runnerLabel: t('执行机'),
            terminalTitle: t('手动终端'),
            emptyRunners: t('暂无可用的终端'),
            connecting: t('正在连接'),
            connected: t('已连接'),
            closed: t('已关闭'),
            error: t('无法连接手动终端'),
            expand: t('显示原始终端'),
            collapse: t('隐藏原始终端'),
          },
        }}
        viewportPanelProps={{
          viewport: null,
          labels: {
            title: t('视口'),
            frameAlt: t('实时视口画面'),
            loading: t('正在加载视口…'),
            empty: t('当前会话暂无视口画面'),
            error: t('未能加载视口'),
            noFrame: t('暂未捕获画面'),
            url: t('地址'),
            captured: t('捕获于 {time}'),
            dimensions: '{w} × {h}',
            kind: { desktop: t('桌面'), browser: t('浏览器') },
          },
        }}
      />
    </section>
  );
}

function OarWorkerHeadModel({ model }: { model: ModelControl }) {
  const narrow = useNarrow();
  return <>{useComposerModel(model, narrow, { mark: true }).chip}</>;
}

export interface OarWorkerStreamPageViewProps {
  sessionId: string;
  sessionStatus?: OarSessionStatus | OarWorkerTerminalStatus | null;
  machineId?: string | null;
  model?: ModelControl | null;
  /** Test seams forwarded to the stream panel; production uses its defaults. */
  createController?: (options: OarWorkerStreamControllerOptions) => OarWorkerStreamController;
  createClientMessageId?: () => string;
}

export function OarWorkerStreamPageView({
  sessionId,
  sessionStatus,
  machineId = null,
  model = null,
  createController,
  createClientMessageId,
}: OarWorkerStreamPageViewProps) {
  const { t } = useI18n();
  const [streamTerminalState, setStreamTerminalState] = useState<{
    sessionId: string;
    status: OarWorkerTerminalStatus | null;
  } | null>(null);
  const [streamBadgeState, setStreamBadgeState] = useState<{
    sessionId: string;
    status: OarStreamBadgeStatus | null;
  } | null>(null);
  const [streamRecordsState, setStreamRecordsState] = useState<{
    sessionId: string;
    records: readonly StreamRecord[];
  }>({ sessionId, records: [] });
  const handleTerminalStatus = useCallback(
    (status: OarWorkerTerminalStatus | null) => {
      setStreamTerminalState((prev) =>
        prev !== null && prev.sessionId === sessionId && prev.status === status
          ? prev
          : { sessionId, status },
      );
    },
    [sessionId],
  );
  const handleStreamStatus = useCallback(
    (status: OarStreamBadgeStatus | null) => {
      setStreamBadgeState((prev) =>
        prev !== null && prev.sessionId === sessionId && prev.status === status
          ? prev
          : { sessionId, status },
      );
    },
    [sessionId],
  );
  const handleRecordsChange = useCallback(
    (records: readonly StreamRecord[]) => {
      setStreamRecordsState((prev) =>
        prev.sessionId === sessionId &&
        (prev.records === records || (prev.records.length === 0 && records.length === 0))
          ? prev
          : { sessionId, records },
      );
    },
    [sessionId],
  );
  const streamTerminal =
    streamTerminalState?.sessionId === sessionId ? streamTerminalState.status : null;
  const streamBadge = streamBadgeState?.sessionId === sessionId ? streamBadgeState.status : null;
  const streamRecords =
    streamRecordsState.sessionId === sessionId ? streamRecordsState.records : [];
  const diffFiles = useMemo(() => sessionDiffFilesOf(streamRecords), [streamRecords]);
  // Closed by default so the conversation keeps the page's focus and its whole width.
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const inspectorId = useId();
  const terminalStatus =
    streamBadge === 'running' ? null : (streamTerminal ?? terminalStatusOf(sessionStatus));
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
      <header
        data-tauri-drag-region="deep"
        className="desktop-titlebar-head flex h-14 flex-none items-center gap-2 border-b border-border px-3 sm:gap-3 sm:px-6"
      >
        <OarBackLink to="/oar/sessions" label={t('返回轨迹')} testId="oar-worker-back-link" />
        <h1 className="min-w-0 truncate text-title font-semibold text-foreground">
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
        <div className="ml-auto flex min-w-0 flex-none items-center gap-2">
          {model !== null && <OarWorkerHeadModel model={model} />}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={inspectorOpen}
            aria-controls={inspectorOpen ? inspectorId : undefined}
            data-testid="oar-worker-inspector-toggle"
            className="flex-none aria-expanded:bg-menu-hover"
            onClick={() => setInspectorOpen((open) => !open)}
          >
            {t('详情')}
          </Button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-4 py-4 lg:flex-row lg:overflow-hidden">
        <div className="flex min-h-80 min-w-0 flex-1 justify-center lg:min-h-0">
          <div className="flex w-full max-w-3xl min-w-0 flex-col">
            <WorkerConversation
              key={sessionId}
              sessionId={sessionId}
              draftScope={`todo:${sessionId}`}
              model={model}
              createController={createController}
              createClientMessageId={createClientMessageId}
              onTerminalStatus={handleTerminalStatus}
              onStreamStatus={handleStreamStatus}
              onRecordsChange={handleRecordsChange}
              rateLimited={terminalStatus === 'rate_limited'}
            />
          </div>
        </div>
        {inspectorOpen && (
          <OarWorkerInspector id={inspectorId} diffFiles={diffFiles} machineId={machineId} />
        )}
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
  const meta = useOarWorkerSessionMeta(sessionId, sessionStatus, loadSessionStatus);
  const model = useSessionModelControl(sessionId);
  return (
    <OarWorkerStreamPageView
      sessionId={sessionId}
      sessionStatus={meta.status}
      machineId={meta.machineId}
      model={model}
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
