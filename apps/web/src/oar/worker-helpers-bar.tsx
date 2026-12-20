import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '../i18n/provider.js';
import type { NativeSubagentSummary } from './helper-sessions.js';

export interface WorkerHelpersBarProps {
  nativeSubagents: readonly NativeSubagentSummary[];
  defaultOpen?: boolean;
}

export function WorkerHelpersBar({ nativeSubagents, defaultOpen = false }: WorkerHelpersBarProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);

  if (nativeSubagents.length === 0) return null;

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
        <span className="tabular-nums">{t('内置子智能体 {n}', { n: nativeSubagents.length })}</span>
      </button>

      {open && (
        <div data-testid="worker-helpers-panel" className="flex flex-col gap-3 pt-1">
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
