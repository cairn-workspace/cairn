import type {
  CoordinatorDefault,
  ModelRef,
  ProjectModelOverrides,
  ProviderRecord,
  RouteUse,
  RoutingRuleRecord,
  RuleIssue,
  TeamRoutingSettings,
  ThinkingLevel,
  TopModel,
  TopModelsEnvelope,
} from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import {
  FREQUENT_MODELS_KEY,
  useFrequentModels,
  useFrequentModelsMutations,
} from '../api/frequent-models.js';
import { useApiMutations, useMachines, useModelSources, useProjects } from '../api/hooks.js';
import { toModelOptions } from '../api/mappers.js';
import type { RoutingTargetRow, RuleRepair } from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettings, useRoutingSettingsMutations } from '../api/routing-settings.js';
import { InfoTip } from '../components/info-tip.js';
import { ModelIdentity } from '../components/model-identity.js';
import { modelNameFor } from '../components/model-name.js';
import { QueryBoundary } from '../components/query-state.js';
import { RouteUseGlyph } from '../components/route-use-glyph.js';
import { currentOption, ModelPicker, type RuleModel } from '../components/settings/model-picker.js';
import { SettingsCard, SettingsRow } from '../components/settings-list.js';
import { ProjectGlyph } from '../components/shell/sidebar-project.js';
import { Button } from '../components/ui/button.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import type { ModelOption } from '../fixtures/records.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import {
  FrequentModelsCard,
  type FrequentModelsChangeMeta,
  toConfiguredImportOptions,
  undoImportedModels,
} from './frequent-models-card.js';
import { COORDINATOR_ROUTE_ANCHOR } from './hrefs.js';
import { listedKeyOf, useListedProviders } from './listed-providers.js';
import { RoleRoutingMatrix } from './role-routing-matrix.js';
import { RuleIssueNotices } from './rule-issue-notices.js';
import type { useRuleFix } from './rule-repair.js';
import { ThinkingLevelSelect } from './thinking-level-select.js';

const PROJECT_GLYPHS_SHOWN = 3;

interface OverridableProject {
  archivedAt?: number | null | undefined;
  modelOverrides?: ProjectModelOverrides | undefined;
}

export function projectsWithModelOverride<T extends OverridableProject>(
  projects: readonly T[],
): T[] {
  return projects.filter(
    (project) => project.archivedAt == null && project.modelOverrides?.coordinator != null,
  );
}

const EMPTY_SETTINGS: TeamRoutingSettings = { rules: [], policies: [] };

export function canSaveFrequentModels(
  live: boolean,
  query: { isPending: boolean; isError: boolean },
): boolean {
  return !live || (!query.isPending && !query.isError);
}

function CoordinatorDefaultHint({
  coordinatorDefault,
  options,
}: {
  coordinatorDefault: CoordinatorDefault;
  options: ModelOption[];
}) {
  const { t } = useI18n();
  const row = options.find(
    (o) => o.provider === coordinatorDefault.provider && o.modelId === coordinatorDefault.modelId,
  );
  const vars = {
    model:
      coordinatorDefault.modelId == null || coordinatorDefault.modelId === ''
        ? ''
        : modelNameFor(
            { modelId: coordinatorDefault.modelId, provider: coordinatorDefault.provider },
            options,
          ),
    provider: row?.providerLabel ?? coordinatorDefault.provider ?? '',
  };
  const known = coordinatorDefault.reason !== 'none' && vars.model !== '';
  return (
    <span
      data-testid="routing-coordinator-default"
      className="inline-flex flex-wrap items-center gap-1.5"
    >
      {known && (
        <ModelIdentity
          mark
          model={{
            modelId: coordinatorDefault.modelId ?? '',
            provider: coordinatorDefault.provider,
          }}
        />
      )}
      {known
        ? t('当前默认：{model} · {provider}', vars)
        : t('暂无默认模型：在下方添加服务商后，可在此选择模型')}
      {known && coordinatorDefault.reason === 'anthropic-key' && (
        <InfoTip className="ml-1.5" info={t('因为团队有 Anthropic API key')} />
      )}
      {known && coordinatorDefault.reason === 'provider' && (
        <InfoTip className="ml-1.5" info={t('因为这是最早添加、Coordinator 能直接用的服务商')} />
      )}
    </span>
  );
}

export function RuleRow({
  use,
  label,
  status,
  rule,
  options,
  pinned,
  onSave,
  followDefault,
  testId,
  disabled = false,
}: {
  use: RouteUse;
  label: string;
  status: ReactNode;
  rule: (RuleModel & Partial<Pick<RoutingRuleRecord, 'thinkingLevel'>>) | null;
  options: ModelOption[];
  pinned?: readonly ModelRef[];
  onSave: (body: {
    provider: string;
    modelId: string;
    thinkingLevel: ThinkingLevel | null;
  }) => void;
  followDefault?: { label: string; detail: string | null; onPick: () => void };
  testId?: string;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const picked = currentOption(rule, options);
  return (
    <div
      id={testId === undefined ? `route-${use}` : undefined}
      className={testId === undefined ? 'scroll-mt-4' : undefined}
      data-testid={testId ?? (rule === null ? `routing-rule-new-${use}` : `routing-rule-${use}`)}
    >
      <SettingsRow
        label={label}
        status={status}
        icon={<RouteUseGlyph use={use} className="size-5" />}
        className="flex-wrap gap-y-2 py-2.5 max-sm:[&>span:first-child]:max-w-none"
        statusClassName="text-pretty break-keep"
      >
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-1.5 gap-y-1 max-sm:w-full max-sm:justify-start">
          {rule !== null && picked !== undefined && (
            <ThinkingLevelSelect
              levels={picked.coordinatorThinkingLevels}
              resolvesTo={picked.coordinatorThinkingDefault}
              value={rule.thinkingLevel ?? null}
              disabled={disabled}
              onChange={(thinkingLevel) =>
                onSave({ provider: rule.provider, modelId: rule.modelId, thinkingLevel })
              }
              label={t('{use} 的思考强度', { use: label })}
              className="routing-rule-level-select max-sm:-ml-2.5"
            />
          )}
          <ModelPicker
            use={use}
            rule={rule}
            options={options}
            {...(pinned === undefined ? {} : { pinned })}
            disabled={disabled}
            {...(followDefault !== undefined ? { followDefault } : {})}
            onPick={(option) =>
              onSave({
                provider: option.provider,
                modelId: option.modelId,
                thinkingLevel:
                  option.coordinatorThinkingLevels?.find(
                    (known) => known === rule?.thinkingLevel,
                  ) ?? null,
              })
            }
          />
        </div>
      </SettingsRow>
    </div>
  );
}

function ProjectOverrides({ options }: { options: ModelOption[] }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const projectsQ = useProjects(teamId, live);
  const mutations = useApiMutations(teamId);
  const [open, setOpen] = useState(false);
  const [resetIds, setResetIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const projects = projectsWithModelOverride(projectsQ.data ?? []).filter(
    (p) => !resetIds.has(p.id),
  );
  if (projects.length === 0) return null;
  const nameOf = (choice: RuleModel) =>
    modelNameFor(
      { ...choice, catalogName: currentOption(choice, options)?.modelName ?? null },
      options,
    );
  const reset = (projectId: string) => {
    if (!live) {
      setResetIds((prev) => new Set(prev).add(projectId));
      return;
    }
    if (pendingIds.has(projectId)) return;
    setPendingIds((prev) => new Set(prev).add(projectId));
    mutations.patchProject.mutate(
      { id: projectId, body: { modelOverrides: { coordinator: null } } },
      {
        onError: (error) => toastError(t('保存失败，请重试。'), error),
        onSettled: () =>
          setPendingIds((prev) => {
            const next = new Set(prev);
            next.delete(projectId);
            return next;
          }),
      },
    );
  };
  return (
    <div data-testid="routing-project-overrides" className="-mt-5 flex flex-col gap-2">
      <Button
        variant="link"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="h-auto min-h-6 w-fit gap-1 px-1 font-normal text-ui text-content-secondary no-underline hover:text-foreground hover:no-underline pointer-coarse:min-h-11"
      >
        <span className="flex flex-none items-center gap-1">
          {projects.slice(0, PROJECT_GLYPHS_SHOWN).map((p) => (
            <ProjectGlyph key={p.id} icon={p.icon} name={p.name} className="size-4" />
          ))}
        </span>
        {t('{count} 个项目单独设置了模型', { count: projects.length })}
        <ChevronRight
          aria-hidden
          className={
            open ? 'size-4 rotate-90 text-content-secondary' : 'size-4 text-content-secondary'
          }
        />
      </Button>
      {open && (
        <SettingsCard>
          {projects.map((p) => {
            const choice = p.modelOverrides?.coordinator;
            if (choice == null) return null;
            const pending = pendingIds.has(p.id);
            return (
              <SettingsRow
                key={p.id}
                label={p.name}
                className="flex-wrap gap-y-2 py-2.5 max-sm:[&>span:first-child]:max-w-none"
                labelClassName="truncate"
                valueClassName="flex-none max-sm:w-full"
                status={
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <span>{`${t('Coordinator')} ·`}</span>
                    <ModelIdentity mark model={choice} />
                    <span className="truncate">{nameOf(choice)}</span>
                  </span>
                }
                icon={<ProjectGlyph icon={p.icon} name={p.name} />}
              >
                <Link
                  to={`/app/project/${p.id}/settings`}
                  className="inline-flex min-h-6 flex-none items-center whitespace-nowrap text-ui text-foreground underline decoration-content-secondary underline-offset-4 hover:decoration-current pointer-coarse:min-h-11"
                >
                  {t('项目设置')}
                </Link>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="project-override-reset"
                  aria-label={t('重置 {project} 的模型设置', { project: p.name })}
                  disabled={pending}
                  onClick={() => reset(p.id)}
                  className="flex-none pointer-coarse:min-h-11"
                >
                  {t('重置')}
                </Button>
              </SettingsRow>
            );
          })}
        </SettingsCard>
      )}
    </div>
  );
}

export function ModelRulesSection({
  repairOf,
  fixer,
  targets = [],
  providers,
}: {
  repairOf: (issue: RuleIssue) => RuleRepair;
  fixer: ReturnType<typeof useRuleFix>;
  targets?: readonly RoutingTargetRow[];
  providers?: readonly ProviderRecord[];
}) {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const { live, teamId } = useLiveData();
  const settingsQ = useRoutingSettings(teamId, live);
  const machinesQ = useMachines(teamId, live);
  const modelSourcesQ = useModelSources(teamId, live);
  const mutations = useRoutingSettingsMutations(teamId);
  const queryClient = useQueryClient();
  const frequentQ = useFrequentModels(teamId, live);
  const frequentMutations = useFrequentModelsMutations(teamId);
  const [fixtureFrequent, setFixtureFrequent] = useState(fixture.resources?.topModels ?? []);
  const [fixtureSettings, setFixtureSettings] = useState<TeamRoutingSettings>(
    () => fixture.resources?.routingSettings ?? EMPTY_SETTINGS,
  );
  const frequent = live ? (frequentQ.data?.models ?? []) : fixtureFrequent;
  const latestFrequentRef = useRef(frequent);
  latestFrequentRef.current = frequent;
  const notifyImportUndo = (added: TopModel[], providerLabel?: string) => {
    let undone = false;
    const message =
      providerLabel !== undefined
        ? t('已从 {provider} 导入 {count} 个模型', {
            provider: providerLabel,
            count: added.length,
          })
        : t('已导入全部 {count} 个可用模型', { count: added.length });
    toastSuccess(message, {
      label: t('撤销'),
      onClick: () => {
        if (undone) return;
        undone = true;
        if (!live) {
          setFixtureFrequent((current) => undoImportedModels(current, added));
          return;
        }
        const current =
          queryClient.getQueryData<TopModelsEnvelope>([FREQUENT_MODELS_KEY, teamId])?.models ??
          latestFrequentRef.current;
        const reverted = undoImportedModels(current, added);
        frequentMutations.put.mutate(reverted, {
          onError: (error) => toastError(t('撤销失败，请重试。'), error),
        });
      },
    });
  };
  const saveFrequent = (next: TopModel[], meta?: FrequentModelsChangeMeta) => {
    if (!canSaveFrequentModels(live, frequentQ)) return;
    if (!live) {
      setFixtureFrequent(next);
      if (meta !== undefined && meta !== 'reorder') {
        notifyImportUndo(meta.added, meta.providerLabel);
      }
      return;
    }
    frequentMutations.put.mutate(next, {
      onSuccess: () => {
        if (meta !== undefined && meta !== 'reorder') {
          notifyImportUndo(meta.added, meta.providerLabel);
        }
      },
      onError: (error) =>
        toastError(
          meta === 'reorder' ? t('顺序未能保存，已恢复原来的顺序。') : t('保存失败，请重试。'),
          error,
        ),
    });
  };
  const settings = live ? (settingsQ.data ?? EMPTY_SETTINGS) : fixtureSettings;
  const machineRows = live ? (machinesQ.data ?? []) : (fixture.resources?.machines ?? []);
  const providerRows = providers ?? (live ? [] : (fixture.resources?.providers ?? []));
  const sources = live
    ? (modelSourcesQ.data?.sources ?? [])
    : (fixture.resources?.providerSources ?? []);
  const options = toModelOptions(sources);
  const listed = useListedProviders().providers;
  const importOptions = toConfiguredImportOptions(sources).filter(
    (option) => listedKeyOf(option, listed) !== null,
  );
  const { hash } = useLocation();
  const loaded = !live || settingsQ.data !== undefined;
  const issueCount = settings.ruleIssues?.length ?? 0;
  useEffect(() => {
    if (!loaded || hash === '') return;
    const id = hash.slice(1);
    const target =
      document.getElementById(id) ??
      (id === 'coordinator' ? document.getElementById(COORDINATOR_ROUTE_ANCHOR) : null);
    if (target === null) return;
    if ((id === COORDINATOR_ROUTE_ANCHOR || id === 'coordinator') && issueCount === 0) {
      const scroller = target.closest('.overflow-y-auto');
      if (scroller !== null) {
        scroller.scrollTo({ top: 0 });
        return;
      }
    }
    target.scrollIntoView({ block: 'start' });
  }, [loaded, hash, issueCount]);
  const save = (
    use: RouteUse,
    body: { provider: string; modelId: string; thinkingLevel: ThinkingLevel | null },
  ) => {
    if (!live) {
      setFixtureSettings((prev) => {
        const existing = prev.rules.find((r) => r.use === use);
        const updatedRule: RoutingRuleRecord = existing
          ? { ...existing, ...body, updatedAt: Date.now() }
          : {
              id: `rule-${use}`,
              teamId: 't1',
              use,
              provider: body.provider,
              modelId: body.modelId,
              thinkingLevel: body.thinkingLevel,
              machineId: null,
              requiredCapabilities: null,
              seededFromAgentId: null,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
        return {
          ...prev,
          rules: existing
            ? prev.rules.map((r) => (r.use === use ? updatedRule : r))
            : [...prev.rules, updatedRule],
          ...(prev.ruleIssues !== undefined
            ? { ruleIssues: prev.ruleIssues.filter((item) => item.use !== use) }
            : {}),
        };
      });
      return;
    }
    mutations.patchRule.mutate(
      { use, body },
      { onError: (error) => toastError(t('保存失败，请重试。'), error) },
    );
  };
  const coordinatorDefaultHint =
    settings.coordinatorDefault !== undefined ? (
      <CoordinatorDefaultHint coordinatorDefault={settings.coordinatorDefault} options={options} />
    ) : (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {t('先给 Coordinator 选模型')}
        <InfoTip info={t('Coordinator 要有模型才能回答你的消息')} />
      </span>
    );
  return (
    <QueryBoundary
      query={live ? settingsQ : undefined}
      isEmpty={live && settingsQ.data === undefined}
      loadingLabel={t('正在加载模型')}
      errorTitle={t('模型未能加载')}
      empty={null}
    >
      <div className="flex flex-col gap-8">
        <RuleIssueNotices
          issues={settings.ruleIssues ?? []}
          options={options}
          machineName={(id) => {
            const found = machineRows.find((m) => m.id === id);
            return found === undefined ? id : found.displayName;
          }}
          repairOf={repairOf}
          fixer={fixer}
        />
        <RoleRoutingMatrix
          settings={settings}
          targets={targets}
          options={options}
          pinned={frequent}
          onSave={save}
          fixer={fixer}
          coordinatorDefaultHint={coordinatorDefaultHint}
        />
        <FrequentModelsCard
          models={frequent}
          options={options}
          importOptions={importOptions}
          providers={providerRows}
          onChange={saveFrequent}
        />
        <ProjectOverrides options={options} />
      </div>
    </QueryBoundary>
  );
}
