import type { OarSession } from '@cairn/shared';
import { useState } from 'react';
import { compactAge } from '../board/rel-time.js';
import { InfoTip } from '../components/info-tip.js';
import { useI18n } from '../i18n/provider.js';
import { HelperCheckRows, HelperCheckToggle } from './helper-checks.js';
import type { NativeSubagentSummary } from './helper-sessions.js';

export interface WorkerHelpersBarProps {
  helpers: readonly OarSession[];
  nativeSubagents: readonly NativeSubagentSummary[];
  defaultOpen?: boolean;
  onOpenHelper?: ((helper: OarSession) => void) | undefined;
}

export function WorkerHelpersBar({
  helpers,
  nativeSubagents,
  defaultOpen = false,
  onOpenHelper,
}: WorkerHelpersBarProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);

  if (helpers.length === 0 && nativeSubagents.length === 0) return null;

  const labelParts: string[] = [];
  if (helpers.length > 0) labelParts.push(t('助手 {n}', { n: helpers.length }));
  if (nativeSubagents.length > 0) {
    labelParts.push(t('内置子智能体 {n}', { n: nativeSubagents.length }));
  }
  const now = Date.now();

  return (
    <div data-testid="worker-helpers-bar" className="-mx-2 flex min-w-0 flex-col">
      <HelperCheckToggle
        testId="worker-helpers-pill"
        open={open}
        onToggle={() => setOpen((prev) => !prev)}
        label={labelParts.join(' · ')}
        helpers={helpers}
        className="self-start"
      />
      {open && (
        <div
          data-testid="worker-helpers-panel"
          className="flex max-h-60 min-w-0 flex-col overflow-y-auto"
        >
          {helpers.length > 0 && (
            <section data-testid="worker-helpers-section" className="flex min-w-0 flex-col">
              <HelperCheckRows
                helpers={helpers}
                now={now}
                onOpenHelper={onOpenHelper}
                testId="worker-helper-open"
              />
            </section>
          )}
          {nativeSubagents.length > 0 && (
            <section
              data-testid="worker-native-subagents-section"
              className="flex min-w-0 flex-col"
            >
              <h4 className="m-0 flex h-6 items-center gap-1 px-2 text-caption font-medium text-content-secondary">
                {t('内置子智能体')}
                <InfoTip info={t('只读，用量未单独拆分')} />
              </h4>
              {nativeSubagents.map((sub) => (
                <div
                  key={sub.id}
                  data-testid="worker-native-subagent-item"
                  data-agent-path={sub.agentPath.join('/')}
                  className="flex h-6 min-w-0 items-center gap-2 px-2 text-ui leading-5 text-content-secondary"
                >
                  <span aria-hidden="true" className="w-9 flex-none" />
                  <span className="min-w-0 flex-1 truncate">{sub.label}</span>
                  <span className="w-7 flex-none text-right text-caption">
                    {compactAge(sub.latestAt, now)}
                  </span>
                </div>
              ))}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
