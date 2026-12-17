import type { OarSession } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight, Square } from 'lucide-react';
import { useState } from 'react';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import {
  helperStatusLabelKey,
  helperWorkspaceModeLabelKey,
  isActiveHelperStatus,
  type NativeSubagentSummary,
} from './helper-sessions.js';
import { RuntimeBrandIcon, runtimeDisplayName } from './runtime-brand-icon.js';

export interface WorkerHelpersBarProps {
  helpers: readonly OarSession[];
  nativeSubagents: readonly NativeSubagentSummary[];
  defaultOpen?: boolean;
  onOpenHelper?: ((helper: OarSession) => void) | undefined;
  onStopHelper?: ((helperId: string) => void) | undefined;
}

export function WorkerHelpersBar({
  helpers,
  nativeSubagents,
  defaultOpen = false,
  onOpenHelper,
  onStopHelper,
}: WorkerHelpersBarProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);

  if (helpers.length === 0 && nativeSubagents.length === 0) return null;

  const pillParts: string[] = [];
  if (helpers.length > 0) pillParts.push(t('助手 {n}', { n: helpers.length }));
  if (nativeSubagents.length > 0) {
    pillParts.push(t('内置子智能体 {n}', { n: nativeSubagents.length }));
  }

  return (
    <div
      data-testid="worker-helpers-bar"
      className="flex flex-col gap-1.5 rounded-(--radius-card) border border-border bg-card px-3 py-2"
    >
      <button
        type="button"
        data-testid="worker-helpers-pill"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center gap-1.5 text-left text-caption font-medium text-foreground"
      >
        <ChevronRight
          aria-hidden="true"
          strokeWidth={1.75}
          className={cn('size-3.5 text-content-faint', open && 'rotate-90')}
        />
        <span className="tabular-nums">{pillParts.join(' · ')}</span>
      </button>

      {open && (
        <div data-testid="worker-helpers-panel" className="flex flex-col gap-3 pt-1">
          {helpers.length > 0 && (
            <section data-testid="worker-helpers-section" className="flex flex-col gap-1">
              <h4 className="m-0 text-caption font-medium text-content-secondary">{t('助手')}</h4>
              <div className="flex flex-col gap-1">
                {helpers.map((helper) => {
                  const modeKey = helperWorkspaceModeLabelKey(helper.workspaceMode);
                  const statusKey = helperStatusLabelKey(helper);
                  const active = isActiveHelperStatus(helper.status);
                  return (
                    <div
                      key={helper.id}
                      data-testid="worker-helper-item"
                      data-helper-id={helper.id}
                      data-helper-status={helper.status}
                      className="flex items-center gap-2 rounded-(--radius-tile) px-2 py-1 text-caption hover:bg-(--sidebar-hover)"
                    >
                      <button
                        type="button"
                        data-testid="worker-helper-open"
                        onClick={() => onOpenHelper?.(helper)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <RuntimeBrandIcon runtime={helper.runtime} />
                        <span className="min-w-0 flex-1 truncate text-foreground">
                          {runtimeDisplayName(helper.runtime)}
                        </span>
                        <span className="flex-none text-content-secondary">{t(modeKey)}</span>
                        <span className="flex-none text-content-secondary">{t(statusKey)}</span>
                      </button>
                      {active && onStopHelper !== undefined && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          data-testid="worker-helper-stop"
                          aria-label={t('停止助手')}
                          onClick={() => onStopHelper(helper.id)}
                          className="h-6 gap-1 px-2 text-caption"
                        >
                          <Square aria-hidden="true" className="size-3" strokeWidth={1.75} />
                          {t('停止')}
                        </Button>
                      )}
                      {helper.status === 'failed' && onOpenHelper !== undefined && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          data-testid="worker-helper-continue"
                          onClick={() => onOpenHelper(helper)}
                          className="h-6 px-2 text-caption"
                        >
                          {t('继续')}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {nativeSubagents.length > 0 && (
            <section data-testid="worker-native-subagents-section" className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <h4 className="m-0 text-caption font-medium text-content-secondary">
                  {t('内置子智能体')}
                </h4>
                <span className="text-caption text-content-secondary">{t('只读')}</span>
              </div>
              <div className="flex flex-col gap-1">
                {nativeSubagents.map((sub) => (
                  <div
                    key={sub.id}
                    data-testid="worker-native-subagent-item"
                    data-agent-path={sub.agentPath.join('/')}
                    className="flex items-center justify-between gap-2 rounded-(--radius-tile) px-2 py-1 text-caption text-content-secondary"
                  >
                    <span className="min-w-0 flex-1 truncate text-foreground">{sub.label}</span>
                    <span className="flex-none text-content-secondary">{t('只读')}</span>
                  </div>
                ))}
              </div>
              <p className="m-0 px-2 text-caption text-content-secondary">
                {t('内置子智能体未拆分')}
              </p>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
