import type { DiffGlance, GlanceLine } from '@cairn/shared';
import { cn } from 'cn';
import { SquareArrowOutUpRight } from 'lucide-react';
import { type ReactNode, useMemo } from 'react';
import { Link, useLocation } from 'react-router';
import { threadHrefFrom } from '../../board/thread-copy.js';
import { DiffFileBody } from '../../detail/docpane.js';
import { useI18n } from '../../i18n/provider.js';
import { fenceGlances, glanceDiffFile } from '../../lib/diff-format.js';
import { FileGlyph } from '../file-glyph.js';
import { IconTooltip } from '../icon-tooltip.js';
import { Button } from '../ui/button.js';
import { Skeleton } from '../ui/skeleton.js';

const FRAME_CLS =
  'w-full min-w-0 overflow-hidden rounded-(--radius-card) bg-card font-sans ring-1 ring-border';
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
          <Skeleton className="h-3 w-2/5 rounded-full" />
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

export function DiffFence({ text, fallback }: { text: string; fallback: ReactNode }) {
  const glances = useMemo(() => fenceGlances(text), [text]);
  if (glances.length === 0) return fallback;
  return (
    <div className="flex flex-col gap-3">
      {glances.map((glance) => (
        <DiffGlanceBlock key={glance.path} glance={glance} />
      ))}
    </div>
  );
}
