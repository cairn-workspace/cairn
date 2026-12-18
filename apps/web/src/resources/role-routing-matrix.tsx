import type { ModelRef, RouteUse, TeamRoutingSettings, ThinkingLevel } from '@cairn/shared';
import { cn } from 'cn';
import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  buildRoleMatrixRows,
  ROUTE_USE_LABELS,
  type RoutingTargetRow,
} from '../api/model-routing.js';
import { RouteUseGlyph } from '../components/route-use-glyph.js';
import { ModelPicker } from '../components/settings/model-picker.js';
import { SETTINGS_SECTION_TITLE_CLS } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import type { ModelOption } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { COORDINATOR_ROUTE_ANCHOR } from './hrefs.js';
import { RuleRepairButton, type useRuleFix } from './rule-repair.js';
import { ThinkingLevelSelect } from './thinking-level-select.js';

export function RoleRoutingMatrix({
  settings,
  targets,
  options,
  pinned,
  onSave,
  fixer,
  coordinatorDefaultHint,
  className,
}: {
  settings: TeamRoutingSettings;
  targets: readonly RoutingTargetRow[];
  options: ModelOption[];
  pinned?: readonly ModelRef[];
  onSave: (
    use: RouteUse,
    body: { provider: string; modelId: string; thinkingLevel: ThinkingLevel | null },
  ) => void;
  fixer: ReturnType<typeof useRuleFix>;
  coordinatorDefaultHint?: ReactNode;
  className?: string;
}) {
  const { t } = useI18n();
  const rows = buildRoleMatrixRows({ settings, targets, options });
  return (
    <section data-testid="routing-section" className={cn('flex min-w-0 flex-col gap-2', className)}>
      <div className="flex min-w-0 items-baseline justify-between gap-3 px-1">
        <h3 className={SETTINGS_SECTION_TITLE_CLS}>{t('角色路由矩阵')}</h3>
        <span className="truncate text-caption text-content-secondary">
          {t('直接为每个角色指定默认模型')}
        </span>
      </div>
      <div
        data-testid="role-routing-matrix"
        className="divide-y divide-border-subtle overflow-hidden rounded-(--radius-card) bg-card shadow-(--e1)"
      >
        {rows.map((row) => {
          const roleLabel = t(ROUTE_USE_LABELS[row.use]);
          const activeRule = row.rule;
          const ruleModel = activeRule ?? row.fallbackDefault;
          const replacement = row.suggestedReplacement;
          const thinkingLevels =
            row.use === 'coordinator'
              ? row.matchedOption?.coordinatorThinkingLevels
              : row.matchedOption?.thinkingLevels;
          const thinkingDefault =
            row.use === 'coordinator'
              ? row.matchedOption?.coordinatorThinkingDefault
              : row.matchedOption?.thinkingDefault;
          return (
            <div
              key={row.use}
              id={row.use === 'coordinator' ? COORDINATOR_ROUTE_ANCHOR : `route-${row.use}`}
              data-testid={`role-matrix-row-${row.use}`}
              data-unavailable={row.unavailable ? '' : undefined}
              className={cn(
                'flex scroll-mt-4 flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4',
                row.unavailable && 'bg-(--tint-wait-soft)',
              )}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
                <RouteUseGlyph
                  use={row.use}
                  className="size-4.5 flex-none text-content-secondary max-sm:mt-0.5"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-ui font-medium text-foreground">{roleLabel}</span>
                  {row.unavailable ? (
                    <span
                      data-testid={`role-matrix-alert-${row.use}`}
                      className="inline-flex min-w-0 items-center gap-1.5 text-caption text-tint-wait-ink"
                    >
                      <TriangleAlert
                        aria-hidden
                        className="size-3.5 flex-none text-(--waiting-ink)"
                      />
                      <span className="truncate">{t('当前模型不可用')}</span>
                    </span>
                  ) : row.use === 'coordinator' && row.rule === null && coordinatorDefaultHint ? (
                    <span className="text-ui text-content-secondary">{coordinatorDefaultHint}</span>
                  ) : null}
                </div>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-2 sm:flex-none sm:justify-end">
                {activeRule !== null && row.matchedOption !== undefined && (
                  <ThinkingLevelSelect
                    levels={thinkingLevels}
                    resolvesTo={thinkingDefault}
                    value={activeRule.thinkingLevel ?? null}
                    onChange={(thinkingLevel) =>
                      onSave(row.use, {
                        provider: activeRule.provider,
                        modelId: activeRule.modelId,
                        thinkingLevel,
                      })
                    }
                    label={t('{use} 的思考强度', { use: roleLabel })}
                    className="routing-rule-level-select"
                  />
                )}
                <ModelPicker
                  use={row.use}
                  rule={ruleModel}
                  options={options}
                  {...(pinned === undefined ? {} : { pinned })}
                  onPick={(picked) =>
                    onSave(row.use, {
                      provider: picked.provider,
                      modelId: picked.modelId,
                      thinkingLevel: null,
                    })
                  }
                />
                {row.unavailable &&
                  (replacement !== null ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid={`role-matrix-replace-${row.use}`}
                      className="max-sm:h-11 pointer-coarse:h-11"
                      onClick={() =>
                        onSave(row.use, {
                          provider: replacement.provider,
                          modelId: replacement.modelId,
                          thinkingLevel: null,
                        })
                      }
                    >
                      {t('一键替换为可用模型')}
                    </Button>
                  ) : (
                    row.repair !== undefined && (
                      <RuleRepairButton
                        repair={row.repair}
                        label={roleLabel}
                        size="sm"
                        testId={`role-matrix-fix-${row.use}`}
                        fixer={fixer}
                      />
                    )
                  ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
