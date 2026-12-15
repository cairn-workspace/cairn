import type { OarSession } from '@cairn/shared';
import { useState } from 'react';
import { useI18n } from '../i18n/provider.js';
import { HelperCheckRows, HelperCheckToggle } from './helper-checks.js';

export interface HelperSubRowsProps {
  helpers: readonly OarSession[];
  now: number;
  defaultOpen?: boolean;
  onOpenHelper?: ((helper: OarSession) => void) | undefined;
}

export function HelperSubRows({
  helpers,
  now,
  defaultOpen = false,
  onOpenHelper,
}: HelperSubRowsProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);

  if (helpers.length === 0) return null;

  return (
    <div
      data-testid="task-helper-subrows"
      className="relative -mt-1.5 flex min-w-0 flex-col pr-2.5 pb-1.5 pl-10"
    >
      <span
        aria-hidden
        className="absolute -top-1 left-6 h-4 w-4 rounded-bl-(--radius-control) border-b border-l border-(--tree-line)"
      />
      <HelperCheckToggle
        testId="task-helper-toggle"
        open={open}
        onToggle={() => setOpen((prev) => !prev)}
        label={t('助手 {n}', { n: helpers.length })}
        helpers={helpers}
        className="self-start"
      />
      {open && (
        <div data-testid="task-helper-list" className="flex min-w-0 flex-col">
          <HelperCheckRows
            helpers={helpers}
            now={now}
            onOpenHelper={onOpenHelper}
            testId="helper-sub-row"
          />
        </div>
      )}
    </div>
  );
}
