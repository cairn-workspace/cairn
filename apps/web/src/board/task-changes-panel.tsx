import { QueryClientContext } from '@tanstack/react-query';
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
  GitPullRequest,
  X,
} from 'lucide-react';
import { useContext, useEffect, useMemo, useState } from 'react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError } from '../components/ui/toaster.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { DIFF_GUTTER_CLS, DIFF_LINE_SKIN, diffLineGlyph } from '../lib/diff-format.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import { shipOarSession } from '../oar/api.js';
import { shipDetailLine, type TaskShipView } from './task-ship.js';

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
  diffFixture?: ChangesDiffFixture | null;
  onClose: () => void;
}

export interface TaskChangesToggleProps {
  view: TaskShipView;
  open: boolean;
  onToggle: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isDiffLineKind(value: unknown): value is ChangesDiffLineKind {
  return typeof value === 'string' && Object.hasOwn(DIFF_LINE_SKIN, value);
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

  if (view.state === 'conflict') {
    return view.files.map((path) => ({ path, additions: null, deletions: null, hunks: [] }));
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

function summarizeStatus(view: TaskShipView, fileCount: number, t: TFunc): string {
  switch (view.state) {
    case 'ready':
      return fileCount > 0 ? t('{count} 个改动文件 · 待合并', { count: fileCount }) : t('待合并');
    case 'shipping':
      return view.target ? t('正在合并到 {target}', { target: view.target }) : t('正在合并');
    case 'shipped': {
      const base = view.target ? t('已合并到 {target}', { target: view.target }) : t('已合并');
      const shortSha = view.headSha ? view.headSha.slice(0, 7) : null;
      return shortSha ? `${base} · ${shortSha}` : base;
    }
    case 'pull-request': {
      const prNum = extractPrNumber(view.prUrl);
      return prNum ? `PR #${prNum}` : 'Pull Request';
    }
    case 'failed':
      return fileCount > 0
        ? t('{count} 个改动文件 · 未能合并', { count: fileCount })
        : t('未能合并');
    case 'conflict':
      return view.phase === 'handing_back'
        ? t('正在接上最新主干')
        : view.phase === 'stuck'
          ? t('接不上最新主干')
          : t('和主干有冲突');
  }
}

export function TaskChangesToggle({ view, open, onToggle }: TaskChangesToggleProps) {
  const { t } = useI18n();
  const fileCount =
    view.state === 'ready' || view.state === 'shipping' ? (view.receipt?.files.length ?? 0) : 0;
  const dotClass =
    view.state === 'failed' || (view.state === 'conflict' && view.phase === 'stuck')
      ? 'bg-destructive'
      : view.state === 'shipping' || (view.state === 'conflict' && view.phase === 'handing_back')
        ? 'bg-running animate-pulse'
        : view.state === 'ready' || view.state === 'conflict'
          ? 'bg-(--waiting-ink)'
          : view.state === 'shipped'
            ? 'bg-(--diff-add-fg)'
            : null;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant={open ? 'secondary' : 'ghost'}
            size="sm"
            data-testid="task-changes-toggle"
            aria-pressed={open}
            onClick={onToggle}
            className={cn(
              'h-7 flex-none gap-1.5 rounded-(--radius-control) px-2 text-caption font-medium',
              open ? 'text-foreground' : 'text-content-secondary hover:text-foreground',
            )}
          />
        }
      >
        <FileDiff aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="@max-[32rem]/task-view:sr-only">{t('改动')}</span>
        {fileCount > 0 ? (
          <span className="text-content-secondary tabular-nums">{fileCount}</span>
        ) : dotClass ? (
          <span className={cn('size-1.5 rounded-full', dotClass)} />
        ) : null}
      </TooltipTrigger>
      <TooltipContent side="bottom">{t('改动')}</TooltipContent>
    </Tooltip>
  );
}

export function TaskChangesPanel({ sessionId, view, diffFixture, onClose }: TaskChangesPanelProps) {
  const { t } = useI18n();
  const queryClient = useContext(QueryClientContext);
  const [shipPending, setShipPending] = useState(false);
  const files = useMemo(() => resolvePanelFiles(view, diffFixture), [view, diffFixture]);
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(() => {
    const firstWithHunks = files.find((item) => item.hunks.length > 0);
    return firstWithHunks ? new Set([firstWithHunks.path]) : new Set();
  });
  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    let hasCounts = false;
    for (const file of files) {
      if (file.additions !== null || file.deletions !== null) {
        hasCounts = true;
        additions += file.additions ?? 0;
        deletions += file.deletions ?? 0;
      }
    }
    return hasCounts ? { additions, deletions } : null;
  }, [files]);

  useEffect(() => {
    setExpandedPaths(() => {
      const firstWithHunks = files.find((item) => item.hunks.length > 0);
      return firstWithHunks ? new Set([firstWithHunks.path]) : new Set();
    });
  }, [sessionId, files]);

  useEffect(() => {
    setShipPending(false);
  }, [sessionId, view.state]);

  const statusText = summarizeStatus(view, files.length, t);
  const handingBack = view.state === 'conflict' && view.phase === 'handing_back';
  const isShipping = view.state === 'shipping' || handingBack || shipPending;
  const canShip =
    view.state === 'ready' ||
    view.state === 'failed' ||
    view.state === 'shipping' ||
    (view.state === 'conflict' && view.phase === 'stuck');
  const receipt = view.state === 'ready' || view.state === 'shipping' ? view.receipt : null;
  const branch =
    receipt && typeof receipt.branch === 'string' && receipt.branch.trim() !== ''
      ? receipt.branch.trim()
      : null;
  const target = 'target' in view ? view.target : null;
  const headSha = view.state === 'shipped' ? view.headSha : (receipt?.headSha ?? null);
  const shortSha = headSha ? headSha.slice(0, 7) : null;
  const aheadCount =
    receipt && typeof receipt.ahead === 'number' && receipt.ahead > 0 ? receipt.ahead : null;
  const hasMeta = branch !== null || target !== null || shortSha !== null || aheadCount !== null;

  async function handleShip() {
    if (shipPending || view.state === 'shipping') return;
    setShipPending(true);
    try {
      await shipOarSession(sessionId);
      await queryClient?.invalidateQueries();
    } catch (error) {
      toastError(t('发起合并失败，请重试。'), error);
    } finally {
      setShipPending(false);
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
      aria-label={t('改动详情')}
      className={cn(
        'flex min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground',
        'absolute inset-0 z-20 w-full',
        '@[44rem]/task-view:static @[44rem]/task-view:inset-auto @[44rem]/task-view:z-auto @[44rem]/task-view:w-[360px] @[44rem]/task-view:shrink-0 @[44rem]/task-view:border-l @[44rem]/task-view:border-border',
      )}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <IconTooltip
            label={t('返回对话')}
            side="bottom"
            trigger={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={onClose}
                aria-label={t('返回对话')}
                className="size-7 shrink-0 @[44rem]/task-view:hidden"
              />
            }
          >
            <ChevronLeft aria-hidden="true" className="size-4" />
          </IconTooltip>
          {view.state === 'shipped' ? (
            <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0 text-(--diff-add-fg)" />
          ) : view.state === 'pull-request' ? (
            <GitPullRequest aria-hidden="true" className="size-3.5 shrink-0 text-foreground" />
          ) : view.state === 'failed' || (view.state === 'conflict' && view.phase === 'stuck') ? (
            <AlertCircle aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
          ) : view.state === 'conflict' && view.phase === 'detected' ? (
            <AlertCircle aria-hidden="true" className="size-3.5 shrink-0 text-(--waiting-ink)" />
          ) : isShipping ? (
            <RingSpinner className="size-3.5 shrink-0" />
          ) : (
            <FileDiff aria-hidden="true" className="size-3.5 shrink-0 text-content-secondary" />
          )}
          <span
            data-testid="task-changes-status"
            className="truncate text-caption font-medium text-foreground tabular-nums"
          >
            {statusText}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {totals ? (
            <div className="flex items-center gap-1 font-mono text-caption tabular-nums">
              <span className="text-(--diff-add-fg)">+{totals.additions}</span>
              <span className="text-destructive">-{totals.deletions}</span>
            </div>
          ) : null}
          {canShip ? (
            <Button
              type="button"
              variant="primary"
              size="xs"
              data-testid="task-ship-button"
              disabled={isShipping}
              onClick={() => void handleShip()}
              className="shrink-0 gap-1"
            >
              {isShipping ? <RingSpinner className="size-3 shrink-0" /> : null}
              <span>
                {isShipping
                  ? t('合并中…')
                  : view.state === 'conflict'
                    ? t('重新接上主干')
                    : view.state === 'failed'
                      ? t('重试合并')
                      : view.custom
                        ? t('交付')
                        : t('合并')}
              </span>
            </Button>
          ) : null}
          <IconTooltip
            label={t('关闭改动面板')}
            side="bottom"
            trigger={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="task-changes-close"
                onClick={onClose}
                aria-label={t('关闭改动面板')}
                className="hidden size-7 shrink-0 text-content-secondary hover:text-foreground @[44rem]/task-view:inline-flex"
              />
            }
          >
            <X aria-hidden="true" className="size-3.5" />
          </IconTooltip>
        </div>
      </div>
      {hasMeta ? (
        <div
          data-testid="task-changes-meta"
          className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border/60 bg-secondary/40 px-3 py-1.5 font-mono text-caption text-content-secondary tabular-nums"
        >
          {branch !== null ? (
            <span title={branch} className="min-w-0 truncate text-foreground">
              {truncateMiddle(branch, 28)}
            </span>
          ) : null}
          {target !== null ? <span className="shrink-0">→ {target}</span> : null}
          {shortSha !== null ? <span className="shrink-0">{shortSha}</span> : null}
          {aheadCount !== null ? (
            <span className="shrink-0 font-sans">{t('{count} 个提交', { count: aheadCount })}</span>
          ) : null}
        </div>
      ) : null}

      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden">
        {view.state === 'failed' && view.reason ? (
          <div
            data-testid="task-changes-reason"
            className="m-3 flex items-start gap-2 rounded-(--radius-control) bg-secondary/60 px-3 py-2 text-caption text-foreground"
          >
            <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-destructive" />
            <div className="min-w-0">
              <p className="m-0 break-words leading-relaxed">{view.reason}</p>
              {view.detail ? (
                <p
                  data-testid="task-changes-detail"
                  title={view.detail}
                  className="m-0 mt-0.5 truncate text-content-secondary"
                >
                  {shipDetailLine(view.detail)}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}

        {view.state === 'conflict' ? (
          <div
            data-testid="task-changes-conflict"
            className="m-3 flex items-start gap-2 rounded-(--radius-control) bg-secondary/60 px-3 py-2 text-caption text-foreground"
          >
            <p className="m-0 min-w-0 break-words leading-relaxed">
              {view.phase === 'detected'
                ? t('这个任务和主干改了同一处，稍后会自动交回给它，让它在最新主干上重做。')
                : view.phase === 'handing_back'
                  ? t('它正在最新主干上重做这些改动，重新跑检查、重新截图，完成后回到待合并。')
                  : t('{reason}。你可以在对话里告诉它怎么处理，或重新接一次。', {
                      reason: view.reason ?? t('它没能接上最新主干'),
                    })}
            </p>
          </div>
        ) : null}

        {view.state === 'pull-request' ? (
          <div
            data-testid="task-changes-pr"
            className="m-3 space-y-2 rounded-(--radius-control) bg-secondary/60 px-3 py-2.5 text-caption"
          >
            {view.reason ? (
              <p className="m-0 break-words leading-relaxed text-content-secondary">
                {view.reason}
              </p>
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
          <ul data-testid="task-changes-file-list" className="m-0 w-full min-w-0 list-none p-0">
            {files.map((file) => {
              const isOpen = expandedPaths.has(file.path);
              return (
                <li
                  key={file.path}
                  className="w-full min-w-0 border-b border-border/60 last:border-b-0"
                >
                  <button
                    type="button"
                    data-testid="task-changes-file-row"
                    aria-expanded={isOpen}
                    onClick={() => toggleFile(file.path)}
                    className={cn(
                      'flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2 text-left text-caption transition-colors',
                      isOpen ? 'bg-(--menu-hover)' : 'hover:bg-(--menu-hover)',
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {isOpen ? (
                        <ChevronDown
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-content-secondary"
                        />
                      ) : (
                        <ChevronRight
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-content-secondary"
                        />
                      )}
                      <FileCode2
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-content-secondary"
                      />
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <span className="truncate font-mono text-caption text-foreground" />
                          }
                        >
                          {truncateMiddle(file.path, 34)}
                        </TooltipTrigger>
                        <TooltipContent side="left">{file.path}</TooltipContent>
                      </Tooltip>
                    </div>

                    {file.additions !== null || file.deletions !== null ? (
                      <div className="flex shrink-0 items-center gap-1.5 font-mono text-caption tabular-nums">
                        <span className="text-(--diff-add-fg)">+{file.additions ?? 0}</span>
                        <span className="text-destructive">-{file.deletions ?? 0}</span>
                      </div>
                    ) : null}
                  </button>

                  {isOpen ? (
                    <div
                      data-testid="task-changes-diff"
                      className="w-full min-w-0 overflow-hidden border-t border-border/60 bg-secondary/25"
                    >
                      {file.hunks.length > 0 ? (
                        <div
                          data-testid="task-changes-diff-scroll"
                          className="w-full min-w-0 overflow-x-auto font-mono text-code leading-5"
                        >
                          {file.hunks.map((hunk, hunkIdx) => (
                            <div key={`${file.path}-${hunkIdx}`} className="w-full min-w-0">
                              <div className="truncate bg-secondary/60 px-2.5 py-0.5 text-caption text-content-secondary">
                                {hunk.header}
                              </div>
                              <div className="w-full min-w-0">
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
                                    <span className="pr-3 select-text">{line.text}</span>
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
              ? t('改动已完成交付。')
              : view.state === 'pull-request'
                ? t('改动已推送到对应的 Pull Request。')
                : t('当前没有可展示的文件列表。')}
          </div>
        )}
      </div>
    </aside>
  );
}
