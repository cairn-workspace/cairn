import type { OarSession } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { compactAge } from '../board/rel-time.js';
import { useI18n } from '../i18n/provider.js';
import {
  helperStatusLabelKey,
  helperWorkspaceModeLabelKey,
  isCompletedHelperStatus,
} from './helper-sessions.js';
import { RuntimeBrandIcon, runtimeDisplayName } from './runtime-brand-icon.js';

export interface HelperSubRowsProps {
  helpers: readonly OarSession[];
  now: number;
  defaultOpen?: boolean;
  onOpenHelper?: ((helper: OarSession) => void) | undefined;
  onIntentHelper?: ((helper: OarSession) => void) | undefined;
}

export function HelperSubRows({
  helpers,
  now,
  defaultOpen = false,
  onOpenHelper,
  onIntentHelper,
}: HelperSubRowsProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const [doneOpen, setDoneOpen] = useState(false);

  if (helpers.length === 0) return null;

  const activeOrFailed = helpers.filter((item) => !isCompletedHelperStatus(item.status));
  const completed = helpers.filter((item) => isCompletedHelperStatus(item.status));

  const renderHelperRow = (helper: OarSession) => {
    const modeKey = helperWorkspaceModeLabelKey(helper.workspaceMode);
    const statusKey = helperStatusLabelKey(helper);
    const age = compactAge(helper.updatedAt, now);
    const warm = () => onIntentHelper?.(helper);
    return (
      <button
        key={helper.id}
        type="button"
        data-testid="helper-sub-row"
        data-helper-id={helper.id}
        data-workspace-mode={helper.workspaceMode ?? 'shared'}
        onPointerEnter={warm}
        onFocus={warm}
        onClick={() => onOpenHelper?.(helper)}
        className="flex h-7 w-full items-center gap-2 rounded-(--radius-tile) px-2 text-left text-caption text-content-secondary hover:bg-(--sidebar-hover) hover:text-foreground"
      >
        <RuntimeBrandIcon runtime={helper.runtime} />
        <span className="min-w-0 flex-1 truncate text-foreground">
          {runtimeDisplayName(helper.runtime)}
        </span>
        <span
          data-slot="helper-workspace-mode"
          className="flex-none text-caption text-content-secondary"
        >
          {t(modeKey)}
        </span>
        <span data-slot="helper-status" className="flex-none text-caption text-content-secondary">
          {t(statusKey)}
        </span>
        {age !== '' && (
          <span className="flex-none text-caption text-content-secondary tabular-nums">{age}</span>
        )}
      </button>
    );
  };

  return (
    <div data-testid="task-helper-subrows" className="pb-1 pl-10.5 pr-2.5">
      <button
        type="button"
        data-testid="task-helper-toggle"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex h-6 items-center gap-1 rounded-(--radius-tile) px-1.5 text-caption text-content-secondary hover:text-foreground"
      >
        <ChevronRight
          aria-hidden="true"
          strokeWidth={1.75}
          className={cn('size-3 text-content-faint', open && 'rotate-90')}
        />
        <span className="tabular-nums">{t('助手 {n}', { n: helpers.length })}</span>
      </button>
      {open && (
        <div data-testid="task-helper-list" className="mt-0.5 flex flex-col gap-0.5">
          {activeOrFailed.map(renderHelperRow)}
          {completed.length > 0 && (
            <div data-testid="task-helper-completed-group" className="flex flex-col gap-0.5">
              <button
                type="button"
                data-testid="task-helper-completed-toggle"
                aria-expanded={doneOpen}
                onClick={() => setDoneOpen((prev) => !prev)}
                className="flex h-6 items-center gap-1 rounded-(--radius-tile) px-2 text-caption text-content-secondary hover:text-foreground"
              >
                <ChevronRight
                  aria-hidden="true"
                  strokeWidth={1.75}
                  className={cn('size-3', doneOpen && 'rotate-90')}
                />
                <span className="tabular-nums">{t('已完成 {n}', { n: completed.length })}</span>
              </button>
              {doneOpen && completed.map(renderHelperRow)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
