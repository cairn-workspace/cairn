import { cn } from 'cn';
import { useMemo } from 'react';
import type { DiffFile } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { computeHunkWordDiff } from './word-diff.js';

const HUNK_RANGE = /^@@ -(\d+)(?:,(\d+))? /;

function oldRange(header: string): { start: number; length: number } | null {
  const match = HUNK_RANGE.exec(header);
  if (match == null) return null;
  return { start: Number(match[1]), length: match[2] === undefined ? 1 : Number(match[2]) };
}

export function unmodifiedBefore(hunks: readonly { header: string }[], index: number): number {
  const current = oldRange(hunks[index]?.header ?? '');
  if (current == null) return 0;
  if (index === 0) return Math.max(current.start - 1, 0);
  const previous = oldRange(hunks[index - 1]?.header ?? '');
  if (previous == null) return 0;
  return Math.max(current.start - (previous.start + previous.length), 0);
}

const DIFF_LINE =
  'flex items-center font-mono text-code leading-5 text-(--foreground) [font-variant-ligatures:none]';
const DIFF_NO = 'w-8 flex-none pr-2 text-right text-(--text-secondary) select-none';
const DIFF_KIND_SKIN: Record<string, string> = {
  add: 'bg-(--diff-add-bg) shadow-[inset_2px_0_0_var(--diff-add-fg)]',
  del: 'bg-(--diff-del-bg) shadow-[inset_2px_0_0_var(--destructive)]',
  marker: 'bg-transparent text-(--text-secondary)',
  context: '',
};
const WORD_SKIN: Record<string, string> = {
  add: 'bg-(--diff-add-word-bg)',
  del: 'bg-(--diff-del-word-bg)',
};

type FullFileView = { kind: 'hidden' } | { kind: 'binary' } | { kind: 'text'; content: string };

function deriveFullFileView(showFull: boolean, fixtureContent: string | null): FullFileView {
  if (!showFull) return { kind: 'hidden' };
  return fixtureContent !== null ? { kind: 'text', content: fixtureContent } : { kind: 'binary' };
}

export function DiffFileBody({
  file,
  showFull,
  wrap = false,
  glance = false,
}: {
  file: DiffFile;
  buildId?: string | null;
  showFull: boolean;
  wrap?: boolean;
  glance?: boolean;
}) {
  const { t } = useI18n();
  const full = deriveFullFileView(showFull, file.fullContent ?? null);
  const wordDiffs = useMemo(
    () => file.hunks.map((hunk) => computeHunkWordDiff(hunk.lines)),
    [file.hunks],
  );
  const lineText = glance
    ? 'min-w-0 flex-1 overflow-hidden pr-3 pl-2 whitespace-pre select-text mask-r-from-[calc(100%-3rem)]'
    : wrap
      ? 'min-w-0 pl-2 whitespace-pre-wrap select-text [overflow-wrap:anywhere]'
      : 'pl-2 whitespace-pre select-text';
  const lineRow = wrap ? `${DIFF_LINE} items-start` : DIFF_LINE;
  return (
    <>
      {full.kind === 'hidden' &&
        file.hunks.map((hunk, hi) => {
          const wordDiff = wordDiffs[hi];
          return (
            <div key={hunk.header}>
              {glance
                ? hi > 0 && (
                    <div
                      className="flex h-5 items-center pl-6 font-mono text-code text-(--text-secondary) select-none"
                      data-testid="diff-fold"
                    >
                      <span aria-hidden>⋯</span>
                      <span className="sr-only">
                        {t('{n} 行未改动', { n: unmodifiedBefore(file.hunks, hi) })}
                      </span>
                    </div>
                  )
                : unmodifiedBefore(file.hunks, hi) > 0 && (
                    <div
                      className="flex h-7 items-center pl-3 text-ui text-(--text-secondary)"
                      data-testid="diff-fold"
                    >
                      {t('{n} 行未改动', { n: unmodifiedBefore(file.hunks, hi) })}
                    </div>
                  )}
              {!glance && (
                <div
                  className={cn(
                    'bg-(--secondary) pl-18 font-mono text-code leading-6 text-(--text-secondary) [font-variant-ligatures:none]',
                    wrap && 'truncate pr-3',
                  )}
                >
                  {hunk.header}
                </div>
              )}
              {hunk.lines.map((line, i) => {
                const segs = glance ? undefined : wordDiff?.segments.get(i);
                const isCapped = !glance && wordDiff?.capped.has(i) === true;
                return (
                  <div
                    key={i}
                    className={`diff-line--${line.kind} ${lineRow} ${
                      DIFF_KIND_SKIN[line.kind] ?? ''
                    }`}
                    data-kind={line.kind}
                    data-word={isCapped ? 'capped' : undefined}
                    title={isCapped ? t('行过长，已退回整行高亮') : undefined}
                  >
                    {glance ? (
                      <span
                        data-slot="diff-mark"
                        className="w-6 flex-none text-center text-(--text-secondary) select-none"
                      >
                        {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}
                      </span>
                    ) : (
                      <>
                        <span data-no="old" className={`${DIFF_NO} w-5`}>
                          {line.oldNo ?? ''}
                        </span>
                        <span data-no="new" className={`${DIFF_NO} w-5`}>
                          {line.newNo ?? ''}
                        </span>
                        <span className="sr-only">
                          {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ''}
                        </span>
                      </>
                    )}
                    <span className={lineText}>
                      {segs == null
                        ? line.text
                        : segs.map((seg, si) =>
                            seg.changed ? (
                              <span key={si} data-word={line.kind} className={WORD_SKIN[line.kind]}>
                                {seg.text}
                              </span>
                            ) : (
                              seg.text
                            ),
                          )}
                    </span>
                  </div>
                );
              })}
            </div>
          );
        })}
      {full.kind === 'text' && (
        <div data-testid="diff-full" className="select-text">
          {full.content
            .replace(/\n$/, '')
            .split('\n')
            .map((text, i) => (
              <div key={i} className={lineRow} data-kind="context">
                <span data-no="old" className={`${DIFF_NO} w-5`} />
                <span data-no="new" className={`${DIFF_NO} w-5`}>
                  {i + 1}
                </span>
                <span className={lineText}>{text}</span>
              </div>
            ))}
        </div>
      )}
      {full.kind === 'binary' && (
        <div className="flex items-center gap-2 py-2 pr-3 pl-18 font-mono text-code leading-4 text-(--text-secondary)">
          <span>{t('二进制文件暂不支持预览')}</span>
        </div>
      )}
    </>
  );
}
