import type { ParsedSearchFilter } from '@cairn/shared';
import { cn } from 'cn';
import { X } from 'lucide-react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { MENU_SURFACE_CLS } from '../components/ui/menu.js';
import { Separator } from '../components/ui/separator.js';
import { useI18n } from '../i18n/provider.js';
import { CHIP_PROBLEM_COPY, type ChipProblem, SYNTAX_ROWS } from './search-query.js';

export function QueryChip({
  chip,
  problem,
  onRemove,
}: {
  chip: ParsedSearchFilter;
  problem: ChipProblem | null;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const key = `${chip.negated ? '-' : ''}${chip.key}:`;
  return (
    <span
      data-testid="query-chip"
      data-invalid={problem === null ? undefined : ''}
      title={problem === null ? undefined : t(CHIP_PROBLEM_COPY[problem])}
      className={cn(
        'inline-flex h-6 min-w-0 max-w-full flex-none items-center gap-0.5 rounded-(--cds-radius-md) bg-secondary pr-1 pl-2 text-ui',
        problem !== null && 'text-destructive ring-1 ring-destructive/40',
      )}
    >
      <span className={cn('flex-none', problem === null && 'text-content-secondary')}>{key}</span>
      <span className={cn('min-w-0 truncate font-medium', problem === null && 'text-foreground')}>
        {chip.value}
      </span>
      <IconTooltip
        label={t('移除筛选 {filter}', { filter: chip.raw })}
        trigger={
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-content-secondary"
            onClick={onRemove}
          />
        }
      >
        <X />
      </IconTooltip>
    </span>
  );
}

export function ChipProblems({
  chips,
  problems,
}: {
  chips: readonly ParsedSearchFilter[];
  problems: readonly (ChipProblem | null)[];
}) {
  const { t } = useI18n();
  const flagged = chips.flatMap((chip, index) => {
    const problem = problems[index];
    return problem === null || problem === undefined ? [] : [{ chip, problem }];
  });
  if (flagged.length === 0) return null;
  return (
    <ul
      data-testid="chip-problems"
      className="m-0 flex list-none flex-col gap-0.5 border-b border-border px-4 py-1.5 text-ui text-destructive"
    >
      {flagged.map(({ chip, problem }, index) => (
        <li key={`${chip.raw}-${index}`}>
          <span className="break-all font-mono text-code">{chip.raw}</span> ·{' '}
          {t(CHIP_PROBLEM_COPY[problem])}
        </li>
      ))}
    </ul>
  );
}

export function SyntaxHelp({ className, onClose }: { className?: string; onClose?: () => void }) {
  const { t } = useI18n();
  return (
    <section
      data-testid="syntax-help"
      aria-label={t('搜索筛选')}
      className={cn(MENU_SURFACE_CLS, 'flex flex-col gap-2 p-3', className)}
    >
      <div className="flex items-center gap-2">
        <h3 className="m-0 flex-1 text-ui font-medium text-foreground">{t('搜索筛选')}</h3>
        <span className="text-caption text-content-secondary">{t('可以任意组合，需同时满足')}</span>
        {onClose !== undefined && (
          <IconTooltip
            label={t('关闭')}
            trigger={<Button variant="ghost" size="icon-xs" onClick={onClose} />}
          >
            <X />
          </IconTooltip>
        )}
      </div>
      <dl className="m-0 grid grid-cols-[4.5rem_minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1.5 max-[640px]:grid-cols-[4.5rem_minmax(0,1fr)]">
        {SYNTAX_ROWS.map((row) => (
          <div key={row.key} className="contents">
            <dt className="font-mono text-code text-foreground">{row.key}</dt>
            <dd className="m-0 text-ui text-content-secondary">{t(row.meaning)}</dd>
            <dd className="m-0 font-mono text-code text-content-secondary max-[640px]:hidden">
              {row.example}
            </dd>
          </div>
        ))}
      </dl>
      <Separator />
      <p className="m-0 text-ui text-content-secondary">
        {t('没有筛选的词匹配标题。在筛选前加 - 表示排除。')}
      </p>
    </section>
  );
}
