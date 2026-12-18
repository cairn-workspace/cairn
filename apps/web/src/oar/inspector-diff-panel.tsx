import { cn } from 'cn';
import { Check, Plus, Send, Sparkles, X } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { Textarea } from '../components/ui/textarea.js';
import { useI18n } from '../i18n/provider.js';
import { DIFF_GUTTER_CLS, DIFF_LINE_SKIN, diffLineGlyph } from '../lib/diff-format.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import {
  formatDiffAnnotationsPrompt,
  formatFixWithAiPrompt,
  type OarDiffFailureContext,
  type OarDiffLineAnnotation,
} from './diff-annotations.js';

export type { OarDiffFailureContext, OarDiffLineAnnotation } from './diff-annotations.js';

export type OarDiffMode = 'unified' | 'split';

export type OarInspectorDiffStatus = 'ready' | 'loading' | 'error';

export type OarDiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export type OarDiffLineKind = 'context' | 'add' | 'remove';

export interface OarInspectorDiffLine {
  kind: OarDiffLineKind;
  text: string;
  oldNumber?: number | null;
  newNumber?: number | null;
}

export interface OarInspectorDiffHunk {
  header?: string;
  lines: readonly OarInspectorDiffLine[];
}

export interface OarInspectorDiffFile {
  path: string;
  previousPath?: string | null;
  status: OarDiffFileStatus;
  additions: number;
  deletions: number;
  hunks?: readonly OarInspectorDiffHunk[];
}

export interface OarInspectorDiffPanelLabels {
  title: string;
  toggleLabel: string;
  unified: string;
  split: string;
  empty: string;
  loading: string;
  error: string;
  selectFile: string;
  noDiff: string;
  fileCount: string;
  truncated: string;
  status: Record<OarDiffFileStatus, string>;
}

export interface OarInspectorDiffPanelProps {
  files: readonly OarInspectorDiffFile[];
  status?: OarInspectorDiffStatus;
  errorMessage?: string | null;
  selectedPath?: string | null;
  onSelectFile?: (path: string) => void;
  diffMode?: OarDiffMode;
  onDiffModeChange?: (mode: OarDiffMode) => void;
  labels?: Partial<OarInspectorDiffPanelLabels>;
  className?: string;
  /** Height of the windowed file list in pixels. */
  viewportHeight?: number;
  /** Fixed file row height in pixels; must match the row rendering. */
  rowHeight?: number;
  /** Extra rows rendered above and below the visible window. */
  overscan?: number;
  /** Hard cap on rendered diff lines for one selected file. */
  maxHunkLines?: number;
  /** Controlled line-level review annotations (pinned until resolved). */
  annotations?: readonly OarDiffLineAnnotation[];
  onAnnotationsChange?: (next: OarDiffLineAnnotation[]) => void;
  onSendToAgent?: (prompt: string, annotations: readonly OarDiffLineAnnotation[]) => void;
  /** Optional failed pre-commit hook or PR CI check banner with one-click Fix with AI. */
  failureBanner?: OarDiffFailureContext | null;
  onFixWithAi?: (prompt: string, failure: OarDiffFailureContext) => void;
}

const DEFAULT_LABELS: OarInspectorDiffPanelLabels = {
  title: 'Files',
  toggleLabel: 'Diff layout',
  unified: 'Unified',
  split: 'Split',
  empty: 'No changed files',
  loading: 'Loading changes',
  error: 'Could not load changes',
  selectFile: 'Select a file to inspect its changes',
  noDiff: 'No changes to show',
  fileCount: '{n} files',
  truncated: '{n} more lines not shown',
  status: {
    added: 'Added',
    modified: 'Modified',
    deleted: 'Deleted',
    renamed: 'Renamed',
  },
};

const STATUS_DOT: Record<OarDiffFileStatus, string> = {
  added: 'bg-running',
  modified: 'bg-content-secondary',
  deleted: 'bg-tint-fail-ink',
  renamed: 'bg-(--pebble-review)',
};

const LINE_SKIN: Record<OarDiffLineKind, string> = {
  add: DIFF_LINE_SKIN.add,
  remove: DIFF_LINE_SKIN.del,
  context: DIFF_LINE_SKIN.context,
};

const SIGN = 'w-4 flex-none text-center select-none';
const LINE_TEXT = 'min-w-0 flex-1 whitespace-pre-wrap select-text [overflow-wrap:anywhere]';

function mergeLabels(
  overrides?: Partial<OarInspectorDiffPanelLabels>,
): OarInspectorDiffPanelLabels {
  return {
    ...DEFAULT_LABELS,
    ...overrides,
    status: { ...DEFAULT_LABELS.status, ...overrides?.status },
  };
}

interface BoundedHunks {
  hunks: readonly OarInspectorDiffHunk[];
  hidden: number;
}

function boundHunks(hunks: readonly OarInspectorDiffHunk[], maxHunkLines: number): BoundedHunks {
  const limit = Math.max(1, Math.floor(maxHunkLines));
  let remaining = limit;
  let hidden = 0;
  const out: OarInspectorDiffHunk[] = [];
  for (const hunk of hunks) {
    if (remaining <= 0) {
      hidden += hunk.lines.length;
      continue;
    }
    const lines = hunk.lines.length > remaining ? hunk.lines.slice(0, remaining) : hunk.lines;
    hidden += hunk.lines.length - lines.length;
    remaining -= lines.length;
    out.push(hunk.header === undefined ? { lines } : { header: hunk.header, lines });
  }
  return { hunks: out, hidden };
}

interface LineAnchorTarget {
  path: string;
  side: 'old' | 'new';
  line: number;
  lineText: string;
}

function lineAnchorFor(
  path: string,
  line: OarInspectorDiffLine,
  preferredSide?: 'old' | 'new',
): LineAnchorTarget | null {
  if (preferredSide === 'old' && line.oldNumber != null) {
    return { path, side: 'old', line: line.oldNumber, lineText: line.text };
  }
  if (preferredSide === 'new' && line.newNumber != null) {
    return { path, side: 'new', line: line.newNumber, lineText: line.text };
  }
  if (line.newNumber != null) {
    return { path, side: 'new', line: line.newNumber, lineText: line.text };
  }
  if (line.oldNumber != null) {
    return { path, side: 'old', line: line.oldNumber, lineText: line.text };
  }
  return null;
}

function AnnotationCard({
  annotation,
  onResolve,
}: {
  annotation: OarDiffLineAnnotation;
  onResolve: (id: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-testid="oar-diff-annotation-card"
      data-annotation-id={annotation.id}
      className="mx-3 my-1 flex items-start gap-2 rounded-(--radius-control) border border-border bg-secondary/60 px-2.5 py-1.5 text-caption text-foreground"
    >
      <Badge variant="outline" className="mt-0.5 flex-none font-mono text-[11px] tabular-nums">
        {`${annotation.side}:${annotation.line}`}
      </Badge>
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{annotation.comment}</span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t('解决审阅批注')}
        data-testid="oar-diff-resolve-annotation"
        onClick={() => onResolve(annotation.id)}
      >
        <Check className="size-3.5" />
      </Button>
    </div>
  );
}

function AnnotationComposer({
  target,
  draft,
  onDraftChange,
  onSubmit,
  onCancel,
}: {
  target: LineAnchorTarget;
  draft: string;
  onDraftChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-testid="oar-diff-annotation-composer"
      className="mx-3 my-1.5 flex flex-col gap-1.5 rounded-(--radius-control) border border-border bg-card p-2 shadow-(--e1)"
    >
      <div className="flex items-center justify-between text-caption text-content-secondary">
        <span className="font-mono">{`${target.path}:${target.line} (${target.side})`}</span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('取消审阅批注')}
          onClick={onCancel}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      <Textarea
        value={draft}
        onChange={(event) => onDraftChange(event.target.value)}
        placeholder={t('为 Agent 添加一条审阅批注…')}
        rows={2}
        data-testid="oar-diff-annotation-input"
        className="min-h-14 text-ui"
      />
      <div className="flex justify-end gap-1.5">
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>
          {t('取消')}
        </Button>
        <Button
          type="button"
          size="xs"
          data-testid="oar-diff-annotation-save"
          disabled={draft.trim() === ''}
          onClick={onSubmit}
        >
          {t('添加批注')}
        </Button>
      </div>
    </div>
  );
}

function UnifiedLine({
  line,
  anchor,
  onStartAnnotation,
}: {
  line: OarInspectorDiffLine;
  anchor: LineAnchorTarget | null;
  onStartAnnotation?: (target: LineAnchorTarget) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-testid="oar-diff-line"
      data-kind={line.kind}
      className={cn(
        'group flex items-start font-mono text-code leading-5 text-foreground',
        LINE_SKIN[line.kind],
      )}
    >
      {anchor !== null && onStartAnnotation !== undefined ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('批注第 {line} 行', { line: anchor.line })}
          data-testid="oar-diff-add-annotation"
          onClick={() => onStartAnnotation(anchor)}
          className="ml-1 size-5 flex-none opacity-60 hover:opacity-100 focus-visible:opacity-100"
        >
          <Plus className="size-3" />
        </Button>
      ) : (
        <span className="w-6 flex-none" />
      )}
      <span data-no="old" className={DIFF_GUTTER_CLS}>
        {line.oldNumber ?? ''}
      </span>
      <span data-no="new" className={DIFF_GUTTER_CLS}>
        {line.newNumber ?? ''}
      </span>
      <span aria-hidden className={SIGN}>
        {diffLineGlyph(line.kind)}
      </span>
      <span className={LINE_TEXT}>{line.text}</span>
    </div>
  );
}

function SplitCell({
  side,
  line,
  path,
  onStartAnnotation,
}: {
  side: 'left' | 'right';
  line: OarInspectorDiffLine | null;
  path: string;
  onStartAnnotation?: (target: LineAnchorTarget) => void;
}) {
  if (line === null) {
    return (
      <div
        data-testid="oar-diff-split-cell"
        data-side={side}
        className="min-h-5 bg-card @[36rem]/oar-diff:border-r @[36rem]/oar-diff:border-border @[36rem]/oar-diff:last:border-r-0"
      />
    );
  }
  const number = side === 'left' ? line.oldNumber : line.newNumber;
  const preferredSide = side === 'left' ? 'old' : 'new';
  const anchor = lineAnchorFor(path, line, preferredSide);
  const { t } = useI18n();
  return (
    <div
      data-testid="oar-diff-split-cell"
      data-side={side}
      data-kind={line.kind}
      className={cn(
        'group flex min-w-0 items-start font-mono text-code leading-5 text-foreground @[36rem]/oar-diff:border-r @[36rem]/oar-diff:border-border @[36rem]/oar-diff:last:border-r-0',
        LINE_SKIN[line.kind],
      )}
    >
      {anchor !== null && onStartAnnotation !== undefined ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('批注 {side} 第 {line} 行', { side: preferredSide, line: anchor.line })}
          data-testid="oar-diff-add-annotation"
          onClick={() => onStartAnnotation(anchor)}
          className="ml-1 size-5 flex-none opacity-60 hover:opacity-100 focus-visible:opacity-100"
        >
          <Plus className="size-3" />
        </Button>
      ) : (
        <span className="w-6 flex-none" />
      )}
      <span data-no={side === 'left' ? 'old' : 'new'} className={DIFF_GUTTER_CLS}>
        {number ?? ''}
      </span>
      <span aria-hidden className={SIGN}>
        {diffLineGlyph(line.kind)}
      </span>
      <span className={LINE_TEXT}>{line.text}</span>
    </div>
  );
}

function splitPairs(
  lines: readonly OarInspectorDiffLine[],
): { left: OarInspectorDiffLine | null; right: OarInspectorDiffLine | null }[] {
  const rows: { left: OarInspectorDiffLine | null; right: OarInspectorDiffLine | null }[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined) break;
    if (line.kind === 'context') {
      rows.push({ left: line, right: line });
      index += 1;
      continue;
    }
    const removed: OarInspectorDiffLine[] = [];
    while (index < lines.length) {
      const current = lines[index];
      if (current?.kind !== 'remove') break;
      removed.push(current);
      index += 1;
    }
    const added: OarInspectorDiffLine[] = [];
    while (index < lines.length) {
      const current = lines[index];
      if (current?.kind !== 'add') break;
      added.push(current);
      index += 1;
    }
    if (removed.length === 0 && added.length === 0) {
      index += 1;
      continue;
    }
    const pairs = Math.max(removed.length, added.length);
    for (let pair = 0; pair < pairs; pair += 1) {
      rows.push({ left: removed[pair] ?? null, right: added[pair] ?? null });
    }
  }
  return rows;
}

function SplitHunk({
  hunk,
  path,
  onStartAnnotation,
}: {
  hunk: OarInspectorDiffHunk;
  path: string;
  onStartAnnotation?: (target: LineAnchorTarget) => void;
}) {
  const rows = splitPairs(hunk.lines);
  return (
    <div data-testid="oar-diff-split-hunk">
      {hunk.header !== undefined && (
        <div className="bg-secondary px-3 font-mono text-code leading-5 text-content-secondary">
          {hunk.header}
        </div>
      )}
      <div className="grid grid-cols-1 @[36rem]/oar-diff:grid-cols-2">
        {rows.map((row, index) => (
          <div
            key={index}
            data-testid="oar-diff-split-row"
            className="grid grid-cols-2 @[36rem]/oar-diff:contents"
          >
            <SplitCell
              side="left"
              line={row.left}
              path={path}
              onStartAnnotation={onStartAnnotation}
            />
            <SplitCell
              side="right"
              line={row.right}
              path={path}
              onStartAnnotation={onStartAnnotation}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

function StateLine({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <div
      data-testid={testId}
      className="flex min-h-24 flex-1 items-center justify-center px-4 py-8 text-center text-ui text-content-secondary"
    >
      {children}
    </div>
  );
}

function OarInspectorDiffPanel({
  files,
  status = 'ready',
  errorMessage,
  selectedPath,
  onSelectFile,
  diffMode,
  onDiffModeChange,
  labels: labelOverrides,
  className,
  viewportHeight = 360,
  rowHeight = 48,
  overscan = 6,
  maxHunkLines = 400,
  annotations: controlledAnnotations,
  onAnnotationsChange,
  onSendToAgent,
  failureBanner = null,
  onFixWithAi,
}: OarInspectorDiffPanelProps) {
  const labels = mergeLabels(labelOverrides);
  const [internalMode, setInternalMode] = useState<OarDiffMode>('unified');
  const [internalSelectedPath, setInternalSelectedPath] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [internalAnnotations, setInternalAnnotations] = useState<OarDiffLineAnnotation[]>([]);
  const [composerTarget, setComposerTarget] = useState<LineAnchorTarget | null>(null);
  const [draftComment, setDraftComment] = useState('');

  const annotations = controlledAnnotations ?? internalAnnotations;
  const unresolvedAnnotations = useMemo(
    () => annotations.filter((item) => !item.resolved),
    [annotations],
  );

  const updateAnnotations = (next: OarDiffLineAnnotation[]) => {
    if (controlledAnnotations === undefined) {
      setInternalAnnotations(next);
    }
    onAnnotationsChange?.(next);
  };

  const addAnnotation = () => {
    if (composerTarget === null || draftComment.trim() === '') return;
    const nextItem: OarDiffLineAnnotation = {
      id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      path: composerTarget.path,
      side: composerTarget.side,
      line: composerTarget.line,
      lineText: composerTarget.lineText,
      comment: draftComment.trim(),
      resolved: false,
      createdAt: Date.now(),
    };
    updateAnnotations([...annotations, nextItem]);
    setComposerTarget(null);
    setDraftComment('');
  };

  const resolveAnnotation = (id: string) => {
    updateAnnotations(
      annotations.map((item) => (item.id === id ? { ...item, resolved: true } : item)),
    );
  };

  const handleSendToAgent = () => {
    if (unresolvedAnnotations.length === 0 || onSendToAgent === undefined) return;
    const prompt = formatDiffAnnotationsPrompt(unresolvedAnnotations);
    onSendToAgent(prompt, unresolvedAnnotations);
  };

  const handleFixWithAi = () => {
    if (failureBanner === null || onFixWithAi === undefined) return;
    onFixWithAi(formatFixWithAiPrompt(failureBanner), failureBanner);
  };

  const { t } = useI18n();
  const mode = diffMode ?? internalMode;
  const activePath =
    selectedPath !== undefined ? selectedPath : (internalSelectedPath ?? files[0]?.path ?? null);
  const selected = files.find((file) => file.path === activePath) ?? null;

  const visibleCount = Math.max(1, Math.ceil(viewportHeight / rowHeight));
  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const last = Math.min(files.length, first + visibleCount + overscan * 2);
  const windowed = files.slice(first, last);
  const topPad = first * rowHeight;
  const bottomPad = Math.max(0, (files.length - last) * rowHeight);

  const bounded = useMemo(
    () => boundHunks(selected?.hunks ?? [], maxHunkLines),
    [selected?.hunks, maxHunkLines],
  );

  const selectFile = (path: string) => {
    setInternalSelectedPath(path);
    onSelectFile?.(path);
  };

  const changeMode = (next: OarDiffMode) => {
    setInternalMode(next);
    onDiffModeChange?.(next);
  };

  const showModeToggle = status === 'ready' && files.length > 0;

  return (
    <div
      data-testid="oar-inspector-diff-panel"
      data-mode={mode}
      data-status={status}
      className={cn(
        '@container/oar-diff flex min-w-0 flex-col overflow-hidden rounded-(--radius-card) bg-card text-foreground shadow-(--e1)',
        className,
      )}
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="text-ui font-medium">{labels.title}</span>
        {status === 'ready' && (
          <span
            data-testid="oar-diff-summary"
            className="text-caption tabular-nums text-content-secondary"
          >
            {labels.fileCount.replace('{n}', String(files.length))}
          </span>
        )}
        {unresolvedAnnotations.length > 0 && onSendToAgent !== undefined && (
          <Button
            variant="primary"
            type="button"
            size="xs"
            data-testid="oar-diff-send-to-agent"
            onClick={handleSendToAgent}
            className="ml-auto"
          >
            <Send className="size-3" />
            {t('发送给 Agent ({n})', { n: unresolvedAnnotations.length })}
          </Button>
        )}
        {showModeToggle && (
          <fieldset
            className={cn(
              'm-0 inline-flex min-w-0 items-center gap-0.5 rounded-(--radius-control) border-0 bg-secondary p-0.5',
              unresolvedAnnotations.length === 0 || onSendToAgent === undefined ? 'ml-auto' : '',
            )}
          >
            <legend className="sr-only">{labels.toggleLabel}</legend>
            <button
              type="button"
              data-testid="oar-diff-mode-unified"
              aria-pressed={mode === 'unified'}
              onClick={() => changeMode('unified')}
              className="inline-flex h-7 items-center justify-center rounded-(--radius-control) px-2 text-caption text-content-secondary aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-(--e1)"
            >
              {labels.unified}
            </button>
            <button
              type="button"
              data-testid="oar-diff-mode-split"
              aria-pressed={mode === 'split'}
              onClick={() => changeMode('split')}
              className="inline-flex h-7 items-center justify-center rounded-(--radius-control) px-2 text-caption text-content-secondary aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-(--e1)"
            >
              {labels.split}
            </button>
          </fieldset>
        )}
      </div>

      {failureBanner !== null && (
        <div
          data-testid="oar-diff-failure-banner"
          className="flex flex-wrap items-center gap-2 border-b border-border bg-tint-fail-soft px-3 py-2 text-caption text-tint-fail-ink"
        >
          <span className="min-w-0 flex-1 truncate font-medium" title={failureBanner.title}>
            {failureBanner.kind === 'pre-commit'
              ? t('Pre-commit 钩子失败：{title}', { title: failureBanner.title })
              : t('PR 检查失败：{title}', { title: failureBanner.title })}
          </span>
          {onFixWithAi !== undefined && (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              data-testid="oar-diff-fix-with-ai"
              onClick={handleFixWithAi}
            >
              <Sparkles className="size-3" />
              {t('用 AI 修复')}
            </Button>
          )}
        </div>
      )}

      {status === 'loading' && <StateLine testId="oar-diff-loading">{labels.loading}</StateLine>}

      {status === 'error' && (
        <div
          data-testid="oar-diff-error"
          className="flex min-h-24 flex-1 flex-col items-center justify-center px-4 py-8 text-center"
        >
          <p className="m-0 text-ui text-content-secondary">{labels.error}</p>
          {errorMessage !== undefined && errorMessage !== null && errorMessage !== '' && (
            <p
              data-testid="oar-diff-error-message"
              className="m-0 mt-1 text-caption text-tint-fail-ink"
            >
              {errorMessage}
            </p>
          )}
        </div>
      )}

      {status === 'ready' && files.length === 0 && (
        <StateLine testId="oar-diff-empty">{labels.empty}</StateLine>
      )}

      {status === 'ready' && files.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col @[40rem]/oar-diff:flex-row">
          <div
            role="listbox"
            aria-label={labels.title}
            data-testid="oar-diff-file-list"
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            style={{ height: viewportHeight }}
            className="max-h-48 flex-none overflow-y-auto border-b border-border @[40rem]/oar-diff:max-h-none @[40rem]/oar-diff:w-72 @[40rem]/oar-diff:border-b-0 @[40rem]/oar-diff:border-r"
          >
            <div style={{ height: topPad }} />
            {windowed.map((file) => {
              const selectedRow = file.path === activePath;
              return (
                <button
                  key={file.path}
                  type="button"
                  role="option"
                  aria-selected={selectedRow}
                  data-testid="oar-diff-file-row"
                  data-path={file.path}
                  onClick={() => selectFile(file.path)}
                  style={{ height: rowHeight }}
                  className="flex w-full min-w-0 items-center gap-2 border-b border-border px-3 text-left text-ui select-none hover:bg-(--hover-1) aria-selected:bg-(--hover-1)"
                >
                  <span
                    aria-hidden
                    className={cn('size-1.5 flex-none rounded-full', STATUS_DOT[file.status])}
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span
                      className="block truncate font-mono text-code text-foreground"
                      title={file.path}
                    >
                      {truncateMiddle(file.path, 42)}
                    </span>
                    <span
                      data-testid="oar-diff-file-status"
                      className="block truncate text-caption text-content-secondary"
                    >
                      {labels.status[file.status]}
                    </span>
                  </span>
                  <span className="flex flex-none items-baseline gap-1 font-mono text-caption tabular-nums">
                    <span
                      data-testid="oar-diff-file-additions"
                      className="text-running-text"
                    >{`+${file.additions}`}</span>
                    <span
                      data-testid="oar-diff-file-deletions"
                      className="text-tint-fail-ink"
                    >{`−${file.deletions}`}</span>
                  </span>
                </button>
              );
            })}
            <div style={{ height: bottomPad }} />
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            {selected === null ? (
              <StateLine testId="oar-diff-select-file">{labels.selectFile}</StateLine>
            ) : (selected.hunks ?? []).length === 0 ? (
              <StateLine testId="oar-diff-no-hunks">{labels.noDiff}</StateLine>
            ) : mode === 'unified' ? (
              <div data-testid="oar-diff-file-diff" className="min-h-0 flex-1 overflow-auto">
                {bounded.hunks.map((hunk, index) => (
                  <div key={index}>
                    {hunk.header !== undefined && (
                      <div className="bg-secondary px-3 font-mono text-code leading-5 text-content-secondary">
                        {hunk.header}
                      </div>
                    )}
                    {hunk.lines.map((line, lineIndex) => {
                      const anchor = lineAnchorFor(selected.path, line);
                      const lineAnnotations =
                        anchor === null
                          ? []
                          : unresolvedAnnotations.filter(
                              (item) =>
                                item.path === anchor.path &&
                                item.side === anchor.side &&
                                item.line === anchor.line,
                            );
                      const isComposing =
                        composerTarget !== null &&
                        anchor !== null &&
                        composerTarget.path === anchor.path &&
                        composerTarget.side === anchor.side &&
                        composerTarget.line === anchor.line;
                      return (
                        <div key={lineIndex}>
                          <UnifiedLine
                            line={line}
                            anchor={anchor}
                            onStartAnnotation={(target) => {
                              setComposerTarget(target);
                              setDraftComment('');
                            }}
                          />
                          {lineAnnotations.map((ann) => (
                            <AnnotationCard
                              key={ann.id}
                              annotation={ann}
                              onResolve={resolveAnnotation}
                            />
                          ))}
                          {isComposing && (
                            <AnnotationComposer
                              target={composerTarget}
                              draft={draftComment}
                              onDraftChange={setDraftComment}
                              onSubmit={addAnnotation}
                              onCancel={() => {
                                setComposerTarget(null);
                                setDraftComment('');
                              }}
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
                {bounded.hidden > 0 && (
                  <div
                    data-testid="oar-diff-truncated"
                    className="px-3 py-2 text-caption text-content-secondary"
                  >
                    {labels.truncated.replace('{n}', String(bounded.hidden))}
                  </div>
                )}
              </div>
            ) : (
              <div data-testid="oar-diff-file-diff" className="min-h-0 flex-1 overflow-auto">
                {composerTarget !== null && (
                  <AnnotationComposer
                    target={composerTarget}
                    draft={draftComment}
                    onDraftChange={setDraftComment}
                    onSubmit={addAnnotation}
                    onCancel={() => {
                      setComposerTarget(null);
                      setDraftComment('');
                    }}
                  />
                )}
                {unresolvedAnnotations
                  .filter((item) => item.path === selected.path)
                  .map((ann) => (
                    <AnnotationCard key={ann.id} annotation={ann} onResolve={resolveAnnotation} />
                  ))}
                {bounded.hunks.map((hunk, index) => (
                  <SplitHunk
                    key={index}
                    hunk={hunk}
                    path={selected.path}
                    onStartAnnotation={(target) => {
                      setComposerTarget(target);
                      setDraftComment('');
                    }}
                  />
                ))}
                {bounded.hidden > 0 && (
                  <div
                    data-testid="oar-diff-truncated"
                    className="px-3 py-2 text-caption text-content-secondary"
                  >
                    {labels.truncated.replace('{n}', String(bounded.hidden))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default OarInspectorDiffPanel;
