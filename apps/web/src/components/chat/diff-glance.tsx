import type { DiffGlance, DocumentDiffFile, GlanceLine } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronDown, FileDiff, SquareArrowOutUpRight } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { threadHrefFrom } from '../../board/thread-copy.js';
import { DiffFileBody } from '../../detail/docpane.js';
import { useI18n } from '../../i18n/provider.js';
import {
  diffFileFromParsed,
  fenceGlances,
  glanceDiffFile,
  parseFenceDiffFiles,
} from '../../lib/diff-format.js';
import { truncateMiddle } from '../../lib/truncate-middle.js';
import { FileGlyph } from '../file-glyph.js';
import { IconTooltip } from '../icon-tooltip.js';
import { Button } from '../ui/button.js';
import { Skeleton } from '../ui/skeleton.js';

const FRAME_CLS =
  'w-full min-w-0 overflow-hidden rounded-(--radius-card) border border-border bg-card font-sans dark:bg-background';
const HEAD_CLS = 'flex h-9 items-center gap-2 border-b border-border pr-1.5 pl-3';

function FileHead({ path, todoId }: { path: string; todoId?: string }) {
  const { t } = useI18n();
  const { search } = useLocation();
  const cut = path.lastIndexOf('/');
  const dir = cut > 0 ? path.slice(0, cut) : '';
  return (
    <div className={HEAD_CLS} data-testid="glance-head">
      <span className="flex flex-none text-(--text-secondary)">
        <FileGlyph name={path} />
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 text-ui whitespace-nowrap">
        <span className="flex-none font-medium text-foreground">{path.slice(cut + 1)}</span>
        {dir !== '' && (
          <span className="min-w-0 truncate text-left text-(--text-secondary) [direction:rtl]">
            <bdi className="[direction:ltr]">{dir}</bdi>
          </span>
        )}
      </span>
      {todoId !== undefined && (
        <IconTooltip
          label={t('在面板打开')}
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              data-testid="glance-open"
              aria-label={t('在面板打开')}
              render={<Link to={threadHrefFrom(todoId, search)} />}
            />
          }
        >
          <SquareArrowOutUpRight aria-hidden className="size-4" />
        </IconTooltip>
      )}
    </div>
  );
}

type Part = { note: string } | { lines: GlanceLine[] };

function partsOf(lines: GlanceLine[]): Part[] {
  const parts: Part[] = [];
  let run: GlanceLine[] = [];
  for (const line of lines) {
    if (line.kind !== 'note') {
      run.push(line);
      continue;
    }
    if (run.length > 0) parts.push({ lines: run });
    parts.push({ note: line.text });
    run = [];
  }
  if (run.length > 0) parts.push({ lines: run });
  return parts;
}

export function DiffGlanceBlock({ glance }: { glance: DiffGlance }) {
  return (
    <div className={FRAME_CLS} data-testid="diff-glance">
      <FileHead
        path={glance.path}
        {...(glance.todoId === undefined ? {} : { todoId: glance.todoId })}
      />
      <div className="py-1" data-testid="glance-lines">
        {partsOf(glance.lines).map((part, i) =>
          'note' in part ? (
            <p
              key={i}
              data-testid="glance-note"
              className="my-1.5 mr-3 ml-8 w-fit max-w-[calc(100%-2.75rem)] rounded-(--radius-control) bg-background px-2.5 py-1.5 text-ui text-foreground shadow-(--e1) select-text"
            >
              {part.note}
            </p>
          ) : (
            <DiffFileBody
              key={i}
              file={glanceDiffFile(glance.path, part.lines)}
              buildId={null}
              showFull={false}
              glance
            />
          ),
        )}
      </div>
    </div>
  );
}

const SKELETON_WIDTHS = ['w-[62%]', 'w-[48%]', 'w-[70%]', 'w-[55%]', 'w-[80%]', 'w-[66%]'];

export function DiffGlanceSkeleton({ path, rows = 6 }: { path: string | null; rows?: number }) {
  const { t } = useI18n();
  return (
    <div
      className={FRAME_CLS}
      data-testid="diff-glance-skeleton"
      role="status"
      aria-busy="true"
      aria-label={t('正在生成改动')}
    >
      {path === null ? (
        <div className={HEAD_CLS}>
          <Skeleton className="ml-0.5 h-2.5 w-2/5 rounded-full" />
        </div>
      ) : (
        <FileHead path={path} />
      )}
      <div className="flex flex-col py-1">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex h-5 items-center pr-3 pl-8">
            <Skeleton
              className={cn('h-3 rounded-full', SKELETON_WIDTHS[i % SKELETON_WIDTHS.length])}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

function CollapsibleDiffBlock({ files }: { files: readonly DocumentDiffFile[] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const totalAdditions = files.reduce((sum, file) => sum + file.additions, 0);
  const totalDeletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const firstFile = files[0];
  const label =
    files.length === 1 && firstFile !== undefined
      ? truncateMiddle(firstFile.path, 48)
      : t('{n} 个文件改动', { n: files.length });

  return (
    <div className={FRAME_CLS} data-testid="diff-fold-block" data-open={open ? 'true' : 'false'}>
      <button
        type="button"
        data-testid="diff-fold-toggle"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex min-h-9 w-full min-w-0 cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-3 py-1.5 text-left text-ui text-foreground hover:bg-(--menu-hover) pointer-coarse:min-h-11"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <FileDiff aria-hidden="true" className="size-4 flex-none text-content-secondary" />
          <span
            data-testid="diff-fold-title"
            title={files.map((file) => file.path).join(', ')}
            className="min-w-0 flex-1 truncate font-medium text-foreground"
          >
            {label}
          </span>
        </span>
        <span className="flex flex-none items-center gap-2 font-mono text-caption tabular-nums">
          <span className="text-(--diff-add-fg)">+{totalAdditions}</span>
          <span className="text-destructive">−{totalDeletions}</span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'size-4 text-content-secondary transition-transform duration-(--dur-fast)',
              open && 'rotate-180',
            )}
          />
        </span>
      </button>
      {open && (
        <div data-testid="diff-fold-body" className="border-t border-border">
          {files.map((file) => (
            <div key={file.path} className="border-b border-border last:border-b-0">
              <div className="flex h-8 items-center justify-between gap-2 bg-secondary/40 px-3 text-caption">
                <span className="flex min-w-0 flex-1 items-center gap-1.5 text-content-secondary">
                  <FileGlyph name={file.path} />
                  <span title={file.path} className="min-w-0 truncate font-mono text-foreground">
                    {truncateMiddle(file.path, 48)}
                  </span>
                </span>
                <span className="flex flex-none items-center gap-1.5 font-mono tabular-nums">
                  <span className="text-(--diff-add-fg)">+{file.additions}</span>
                  <span className="text-destructive">−{file.deletions}</span>
                </span>
              </div>
              <div className="w-full min-w-0 overflow-x-auto overscroll-x-contain py-1">
                <DiffFileBody file={diffFileFromParsed(file)} showFull={false} glance />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function DiffFence({ text, fallback }: { text: string; fallback: ReactNode }) {
  const parsedFiles = useMemo(() => parseFenceDiffFiles(text), [text]);
  const glances = useMemo(() => fenceGlances(text), [text]);
  const totalLines = useMemo(
    () =>
      parsedFiles.reduce(
        (sum, file) => sum + file.hunks.reduce((hunkSum, hunk) => hunkSum + hunk.lines.length, 0),
        0,
      ),
    [parsedFiles],
  );
  if (parsedFiles.length === 0 || glances.length === 0) return fallback;
  if (parsedFiles.length > 1 || totalLines > 6) {
    return <CollapsibleDiffBlock files={parsedFiles} />;
  }
  return (
    <div className="flex flex-col gap-3">
      {glances.map((glance) => (
        <DiffGlanceBlock key={glance.path} glance={glance} />
      ))}
    </div>
  );
}
