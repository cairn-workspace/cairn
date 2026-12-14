import type { TaskShipConflictReason } from '@cairn/shared';
import { cn } from 'cn';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileDiff,
  GitMerge,
  GitPullRequest,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError } from '../components/ui/toaster.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { useI18n } from '../i18n/provider.js';
import { DIFF_GUTTER_CLS, DIFF_LINE_SKIN, diffLineGlyph } from '../lib/diff-format.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import { shipOarSession, taskShipConflictOf } from '../oar/api.js';
import type { TaskShipView } from './task-ship.js';

export type ChangesUiMode = 'before' | 'optionA' | 'optionB';

export type ChangesDiffLineKind = keyof typeof DIFF_LINE_SKIN;

export interface ChangesDiffLine {
  kind: ChangesDiffLineKind;
  oldLine?: number | null;
  newLine?: number | null;
  text: string;
}

export interface ChangesDiffHunk {
  header: string;
  lines: readonly ChangesDiffLine[];
}

export interface ChangesFileDiff {
  path: string;
  additions: number;
  deletions: number;
  hunks: readonly ChangesDiffHunk[];
}

export interface ChangesDiffFixture {
  files: readonly ChangesFileDiff[];
}

declare global {
  interface Window {
    __cairnChangesDiffFixture?: ChangesDiffFixture;
  }
}

export interface TaskChangesPanelProps {
  sessionId: string;
  view: TaskShipView;
  running: boolean;
  showShipButton?: boolean;
  diffFixture?: ChangesDiffFixture | null;
  onClose: () => void;
  onShipped?: () => void;
}

export interface TaskChangesToggleProps {
  view: TaskShipView;
  open: boolean;
  onToggle: () => void;
}

const CONFLICT_WORDS: Record<TaskShipConflictReason, string> = {
  'not-a-project-task': '这个任务不属于带仓库的项目，无法合并',
  'no-git-workspace': '这个任务的 Git 工作区已不存在，无法合并',
  'nothing-to-ship': '暂无需要合并的改动',
  'already-shipping': '这个任务已在合并中',
  'session-running': '任务运行结束后才能合并',
};

const FINAL_CONFLICTS: ReadonlySet<TaskShipConflictReason> = new Set([
  'not-a-project-task',
  'no-git-workspace',
  'nothing-to-ship',
]);

export function readChangesUiMode(): ChangesUiMode {
  if (typeof window === 'undefined') return 'optionA';
  const raw = new URLSearchParams(window.location.search).get('changesUi');
  if (raw === 'before' || raw === 'optionB' || raw === 'optionA') {
    return raw;
  }
  return 'optionA';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isDiffLineKind(value: unknown): value is ChangesDiffLineKind {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(DIFF_LINE_SKIN, value);
}

function parseDiffLine(raw: unknown): ChangesDiffLine | null {
  if (!isRecord(raw) || typeof raw.text !== 'string' || !isDiffLineKind(raw.kind)) {
    return null;
  }
  const oldLine = typeof raw.oldLine === 'number' ? raw.oldLine : null;
  const newLine = typeof raw.newLine === 'number' ? raw.newLine : null;
  return { kind: raw.kind, oldLine, newLine, text: raw.text };
}

function parseDiffHunk(raw: unknown): ChangesDiffHunk | null {
  if (!isRecord(raw) || typeof raw.header !== 'string' || !Array.isArray(raw.lines)) {
    return null;
  }
  const lines: ChangesDiffLine[] = [];
  for (const item of raw.lines) {
    const parsed = parseDiffLine(item);
    if (parsed) lines.push(parsed);
  }
  return { header: raw.header, lines };
}

function parseFileDiff(raw: unknown): ChangesFileDiff | null {
  if (!isRecord(raw) || typeof raw.path !== 'string') return null;
  const hunks: ChangesDiffHunk[] = [];
  if (Array.isArray(raw.hunks)) {
    for (const item of raw.hunks) {
      const parsed = parseDiffHunk(item);
      if (parsed) hunks.push(parsed);
    }
  }
  const additions = typeof raw.additions === 'number' ? raw.additions : 0;
  const deletions = typeof raw.deletions === 'number' ? raw.deletions : 0;
  return { path: raw.path, additions, deletions, hunks };
}

function extractReceiptDiffs(receipt: unknown): readonly ChangesFileDiff[] {
  if (!isRecord(receipt)) return [];
  const rawList = Array.isArray(receipt.diffs)
    ? receipt.diffs
    : Array.isArray(receipt.fileDiffs)
      ? receipt.fileDiffs
      : null;
  if (!rawList) return [];
  const parsed: ChangesFileDiff[] = [];
  for (const item of rawList) {
    const diff = parseFileDiff(item);
    if (diff) parsed.push(diff);
  }
  return parsed;
}

function readWindowFixture(): ChangesDiffFixture | null {
  if (typeof window === 'undefined') return null;
  return window.__cairnChangesDiffFixture ?? null;
}

function extractPrNumber(prUrl: string): string | null {
  const match = /\/(?:pull|pulls|merge_requests)\/(\d+)/.exec(prUrl);
  return match?.[1] ?? null;
}

interface ResolvedFileItem {
  path: string;
  additions: number | null;
  deletions: number | null;
  hunks: readonly ChangesDiffHunk[];
}

function resolvePanelFiles(
  view: TaskShipView,
  diffFixture?: ChangesDiffFixture | null,
): readonly ResolvedFileItem[] {
  const fixture = diffFixture ?? readWindowFixture();
  const fixtureByPath = new Map<string, ChangesFileDiff>();
  if (fixture) {
    for (const item of fixture.files) {
      fixtureByPath.set(item.path, item);
    }
  }

  const receipt = view.state === 'ready' || view.state === 'shipping' ? view.receipt : null;
  const receiptDiffs = extractReceiptDiffs(receipt);
  const receiptDiffByPath = new Map<string, ChangesFileDiff>();
  for (const item of receiptDiffs) {
    receiptDiffByPath.set(item.path, item);
  }

  const paths = receipt ? receipt.files : [];
  if (paths.length > 0) {
    return paths.map((filePath) => {
      const matched = receiptDiffByPath.get(filePath) ?? fixtureByPath.get(filePath);
      if (matched) {
        return {
          path: filePath,
          additions: matched.additions,
          deletions: matched.deletions,
          hunks: matched.hunks,
        };
      }
      return {
        path: filePath,
        additions: null,
        deletions: null,
        hunks: [],
      };
    });
  }

  if (fixture && fixture.files.length > 0) {
    return fixture.files.map((item) => ({
      path: item.path,
      additions: item.additions,
      deletions: item.deletions,
      hunks: item.hunks,
    }));
  }

  return [];
}

function summarizeStatus(
  view: TaskShipView,
  fileCount: number,
  conflict: TaskShipConflictReason | null,
): string {
  if (conflict) {
    return '合并受阻';
  }
  switch (view.state) {
    case 'ready': {
      const targetPart = view.target ? `合并到 ${view.target}` : '待合并';
      return fileCount > 0 ? `${fileCount} 个文件 · ${targetPart}` : targetPart;
    }
    case 'shipping':
      return view.target ? `正在合并到 ${view.target}` : '正在合并';
    case 'shipped': {
      const shortSha = view.headSha ? view.headSha.slice(0, 7) : null;
      const base = view.target ? `已合并到 ${view.target}` : '已合并';
      return shortSha ? `${base} · ${shortSha}` : base;
    }
    case 'pull-request': {
      const prNum = extractPrNumber(view.prUrl);
      return prNum ? `已创建 PR #${prNum}` : '已创建 PR';
    }
    case 'failed':
      return view.target ? `未能合并到 ${view.target}` : '未能合并';
  }
}

export function TaskChangesToggle({ view, open, onToggle }: TaskChangesToggleProps) {
  const { t } = useI18n();
  const fileCount =
    view.state === 'ready' || view.state === 'shipping' ? (view.receipt?.files.length ?? 0) : 0;
  const dotClass =
    view.state === 'failed'
      ? 'bg-destructive'
      : view.state === 'shipping'
        ? 'bg-foreground animate-pulse'
        : view.state === 'ready'
          ? 'bg-(--diff-add-fg)'
          : null;

  return (
    <Button
      type="button"
      variant={open ? 'secondary' : 'ghost'}
      size="sm"
      data-testid="task-changes-toggle"
      aria-pressed={open}
      onClick={onToggle}
      className={cn(
        'h-7 flex-none gap-1 px-2 text-caption font-medium',
        open ? 'text-foreground' : 'text-content-secondary hover:text-foreground',
      )}
    >
      <FileDiff aria-hidden="true" className="size-3.5 shrink-0" />
      <span>{t('改动')}</span>
      {fileCount > 0 ? (
        <span className="rounded bg-secondary px-1 py-0.5 text-[11px] leading-none text-foreground tabular-nums">
          {fileCount}
        </span>
      ) : dotClass ? (
        <span className={cn('size-1.5 rounded-full', dotClass)} />
      ) : null}
    </Button>
  );
}

export function TaskChangesPanel({
  sessionId,
  view,
  running,
  showShipButton = true,
  diffFixture,
  onClose,
  onShipped,
}: TaskChangesPanelProps) {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const [conflict, setConflict] = useState<TaskShipConflictReason | null>(null);
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(() => new Set());

  const files = useMemo(() => resolvePanelFiles(view, diffFixture), [view, diffFixture]);

  useEffect(() => {
    setConflict(null);
    setPending(false);
  }, [sessionId, view.state]);

  useEffect(() => {
    setExpandedPaths((prev) => {
      if (prev.size > 0) return prev;
      const firstWithHunks = files.find((item) => item.hunks.length > 0);
      return firstWithHunks ? new Set([firstWithHunks.path]) : prev;
    });
  }, [files]);

  const statusText = summarizeStatus(view, files.length, conflict);
  const isShipping = view.state === 'shipping' || pending;
  const canShowAction =
    showShipButton &&
    (view.state === 'ready' || view.state === 'shipping' || view.state === 'failed') &&
    (!conflict || !FINAL_CONFLICTS.has(conflict));
  const actionDisabled = running || isShipping;
  const showOptionBHint = !showShipButton && (view.state === 'ready' || view.state === 'failed');

  async function handleShip() {
    if (actionDisabled) return;
    setPending(true);
    setConflict(null);
    try {
      await shipOarSession(sessionId);
      onShipped?.();
    } catch (error: unknown) {
      const code = taskShipConflictOf(error);
      if (code) {
        setConflict(code);
      } else {
        toastError(t('未能开始合并，请重试。'), error);
      }
    } finally {
      setPending(false);
    }
  }

  function toggleFile(path: string) {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }

  return (
    <aside
      data-testid="task-changes-panel"
      data-state={view.state}
      role="region"
      aria-label={t('改动详情')}
      className={cn(
        'flex min-h-0 flex-col overflow-x-hidden bg-background text-foreground',
        'absolute inset-0 z-20 w-full',
        'md:static md:inset-auto md:z-auto md:w-[360px] md:shrink-0 md:border-l md:border-border',
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label={t('返回对话')}
            className="size-7 shrink-0 md:hidden"
          >
            <ChevronLeft aria-hidden="true" className="size-4" />
          </Button>
          {view.state === 'shipped' ? (
            <CheckCircle2 aria-hidden="true" className="size-4 shrink-0 text-(--diff-add-fg)" />
          ) : view.state === 'pull-request' ? (
            <GitPullRequest aria-hidden="true" className="size-4 shrink-0 text-foreground" />
          ) : view.state === 'failed' || conflict ? (
            <AlertCircle aria-hidden="true" className="size-4 shrink-0 text-destructive" />
          ) : isShipping ? (
            <RingSpinner className="size-3.5 shrink-0" />
          ) : (
            <GitMerge aria-hidden="true" className="size-4 shrink-0 text-content-secondary" />
          )}
          <span
            data-testid="task-changes-status"
            className="truncate text-caption font-medium text-foreground tabular-nums"
          >
            {statusText}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {canShowAction ? (
            <Button
              type="button"
              size="sm"
              variant={view.state === 'failed' ? 'secondary' : 'primary'}
              data-testid="task-changes-ship-button"
              disabled={actionDisabled}
              onClick={() => {
                void handleShip();
              }}
              className="h-7 gap-1.5 px-2.5 text-caption"
            >
              {isShipping ? (
                <>
                  <RingSpinner data-icon="inline-start" />
                  <span>{t('正在合并')}</span>
                </>
              ) : view.state === 'failed' ? (
                <span>{t('重试')}</span>
              ) : (
                <span>{t('合并')}</span>
              )}
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="task-changes-close"
            onClick={onClose}
            aria-label={t('关闭改动面板')}
            className="hidden size-7 shrink-0 text-content-secondary hover:text-foreground md:inline-flex"
          >
            <X aria-hidden="true" className="size-4" />
          </Button>
        </div>
      </div>

      {showOptionBHint ? (
        <div
          data-testid="task-changes-chat-hint"
          className="border-b border-border bg-secondary/50 px-3 py-1.5 text-caption text-content-secondary"
        >
          {t('在对话中输入「合并」即可发起合并')}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {conflict ? (
          <div
            data-testid="task-changes-conflict"
            className="m-3 flex items-start gap-2 rounded-(--radius-control) border border-border bg-secondary/60 px-3 py-2 text-caption text-foreground"
          >
            <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-destructive" />
            <p className="m-0 min-w-0 break-words leading-relaxed">{t(CONFLICT_WORDS[conflict])}</p>
          </div>
        ) : null}

        {view.state === 'failed' && view.reason ? (
          <div
            data-testid="task-changes-reason"
            className="m-3 flex items-start gap-2 rounded-(--radius-control) border border-border bg-secondary/60 px-3 py-2 text-caption text-foreground"
          >
            <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-destructive" />
            <p className="m-0 min-w-0 break-words leading-relaxed">{view.reason}</p>
          </div>
        ) : null}

        {view.state === 'pull-request' ? (
          <div
            data-testid="task-changes-pr"
            className="m-3 space-y-2 rounded-(--radius-control) border border-border bg-secondary/60 px-3 py-2.5 text-caption"
          >
            {view.reason ? (
              <p className="m-0 break-words leading-relaxed text-content-secondary">{view.reason}</p>
            ) : null}
            <a
              href={view.prUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-medium text-(--chat-link) hover:underline"
            >
              <span>{t('打开 Pull Request')}</span>
              <ExternalLink aria-hidden="true" className="size-3 shrink-0" />
            </a>
          </div>
        ) : null}

        {files.length > 0 ? (
          <ul data-testid="task-changes-file-list" className="m-0 list-none divide-y divide-border p-0">
            {files.map((file) => {
              const isOpen = expandedPaths.has(file.path);
              return (
                <li key={file.path} className="min-w-0">
                  <button
                    type="button"
                    data-testid="task-changes-file-row"
                    aria-expanded={isOpen}
                    onClick={() => toggleFile(file.path)}
                    className="flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2 text-left text-caption transition-colors hover:bg-secondary/60"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {isOpen ? (
                        <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-content-secondary" />
                      ) : (
                        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-content-secondary" />
                      )}
                      <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-content-secondary" />
                      <Tooltip>
                        <TooltipTrigger render={<span className="truncate font-mono text-[11px] text-foreground" />}>
                          {truncateMiddle(file.path, 34)}
                        </TooltipTrigger>
                        <TooltipContent side="left">{file.path}</TooltipContent>
                      </Tooltip>
                    </div>

                    {file.additions !== null || file.deletions !== null ? (
                      <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
                        <span className="text-(--diff-add-fg)">+{file.additions ?? 0}</span>
                        <span className="text-destructive">-{file.deletions ?? 0}</span>
                      </div>
                    ) : null}
                  </button>

                  {isOpen ? (
                    <div
                      data-testid="task-changes-diff"
                      className="border-t border-border bg-secondary/30"
                    >
                      {file.hunks.length > 0 ? (
                        <div className="overflow-x-auto font-mono text-[11px] leading-5">
                          {file.hunks.map((hunk, hunkIdx) => (
                            <div key={`${file.path}-${hunkIdx}`}>
                              <div className="bg-secondary/70 px-2.5 py-0.5 text-[10px] text-content-secondary">
                                {hunk.header}
                              </div>
                              <div>
                                {hunk.lines.map((line, lineIdx) => (
                                  <div
                                    key={`${hunkIdx}-${lineIdx}`}
                                    className={cn(
                                      'flex min-w-max items-stretch whitespace-pre',
                                      DIFF_LINE_SKIN[line.kind],
                                    )}
                                  >
                                    <span className={cn(DIFF_GUTTER_CLS, 'px-1.5')}>
                                      {line.oldLine ?? ''}
                                    </span>
                                    <span className={cn(DIFF_GUTTER_CLS, 'px-1.5')}>
                                      {line.newLine ?? ''}
                                    </span>
                                    <span className="w-4 shrink-0 select-none text-center">
                                      {diffLineGlyph(line.kind)}
                                    </span>
                                    <span className="pr-3">{line.text}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="px-3 py-2 text-caption text-content-secondary">
                          {t('暂无该文件的逐行差异预览。')}
                        </div>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="px-3 py-4 text-caption text-content-secondary">
            {view.state === 'shipped'
              ? t('改动已完成合并。')
              : view.state === 'pull-request'
                ? t('改动已推送到对应的 Pull Request。')
                : t('当前没有可展示的文件列表。')}
          </div>
        )}
      </div>
    </aside>
  );
}
