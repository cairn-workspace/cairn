import type { OarSession } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
import { compactAge } from '../board/rel-time.js';
import { StatusGlyph } from '../components/status-glyph.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import {
  type HelperCheck,
  type HelperCheckTone,
  helperCheckCounts,
  helperCheckOf,
  helperStatusLabelKey,
  helperWorkspaceModeLabelKey,
  orderHelperChecks,
} from './helper-sessions.js';
import { RuntimeBrandIcon, runtimeDisplayName } from './runtime-brand-icon.js';

const TONE_INK: Record<HelperCheckTone, string> = {
  waiting: 'text-(--pebble-waiting)',
  failed: 'text-destructive',
  quiet: 'text-content-secondary',
  settled: 'text-content-faint',
};

const CHECK_ROW =
  'flex h-6 w-full min-w-0 items-center justify-start gap-2 rounded-full border-0 px-2 text-left text-ui font-normal leading-5 pointer-coarse:h-11';

function HelperCheckGlyph({ check }: { check: HelperCheck }) {
  return <StatusGlyph kind={check.glyph} className={cn('size-3.5', TONE_INK[check.tone])} />;
}

export function HelperCheckToggle({
  testId,
  open,
  onToggle,
  label,
  helpers,
  className,
}: {
  testId: string;
  open: boolean;
  onToggle: () => void;
  label: string;
  helpers: readonly OarSession[];
  className?: string;
}) {
  return (
    <Button
      variant="ghost"
      data-testid={testId}
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        CHECK_ROW,
        'w-auto gap-1.5 text-content-secondary hover:text-foreground',
        className,
      )}
    >
      <ChevronRight
        aria-hidden="true"
        strokeWidth={1.75}
        className={cn('size-3.5 text-content-faint', open && 'rotate-90')}
      />
      <span className="tabular-nums">{label}</span>
      {!open &&
        helperCheckCounts(helpers).map((entry) => (
          <span
            key={entry.glyph}
            data-slot="helper-check-count"
            data-glyph={entry.glyph}
            className="inline-flex items-center gap-0.5 tabular-nums"
          >
            <HelperCheckGlyph check={entry} />
            {entry.count}
          </span>
        ))}
    </Button>
  );
}

export function HelperCheckRows({
  helpers,
  now,
  onOpenHelper,
  testId,
}: {
  helpers: readonly OarSession[];
  now: number;
  onOpenHelper?: ((helper: OarSession) => void) | undefined;
  testId: string;
}) {
  const { t } = useI18n();
  return orderHelperChecks(helpers).map((helper) => {
    const check = helperCheckOf(helper);
    const name = runtimeDisplayName(helper.runtime);
    const status = t(helperStatusLabelKey(helper));
    const age = compactAge(helper.updatedAt, now);
    return (
      <Button
        key={helper.id}
        variant="ghost"
        data-testid={testId}
        data-slot="helper-check-row"
        data-helper-id={helper.id}
        data-helper-status={helper.status}
        data-workspace-mode={helper.workspaceMode ?? 'shared'}
        aria-label={`${name} · ${t(helperWorkspaceModeLabelKey(helper.workspaceMode))} · ${status}`}
        onClick={() => onOpenHelper?.(helper)}
        className={cn(CHECK_ROW, 'text-content-secondary hover:text-foreground')}
      >
        <HelperCheckGlyph check={check} />
        <RuntimeBrandIcon runtime={helper.runtime} />
        <span
          className={cn(
            'min-w-0 flex-1 truncate',
            check.tone === 'settled' ? 'text-content-secondary' : 'text-foreground',
          )}
        >
          {name}
        </span>
        <span data-slot="helper-status" className="flex-none text-caption">
          {status}
        </span>
        {age !== '' && <span className="w-7 flex-none text-right text-caption">{age}</span>}
      </Button>
    );
  });
}
