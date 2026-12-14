import type { ProviderRecord, RoutingRuleRecord } from '@cairn/shared';
import { cn } from 'cn';
import { ArrowRight, Check } from 'lucide-react';
import { type CSSProperties, lazy, Suspense, useEffect, useState } from 'react';
import {
  useApiMutations,
  useChief,
  useMachines,
  useModelSources,
  useProjects,
  useProviders,
} from '../api/hooks.js';
import { toModelOptions } from '../api/mappers.js';
import { useModelRouting } from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettings, useRoutingSettingsMutations } from '../api/routing-settings.js';
import { BrandGlyph } from '../components/brand-glyph.js';
import { InkSpiral } from '../components/ink-spiral.js';
import { DelayedFirstRunBody } from '../components/loading-frames.js';
import {
  hostPermissionStates,
  MacPermissionOpenButton,
  MacPermissionRows,
  macPermissionsComplete,
} from '../components/mac-permission-rows.js';
import { ModelLabel } from '../components/model-identity.js';
import { SegmentedRadio } from '../components/segmented.js';
import { ModelPicker } from '../components/settings/model-picker.js';
import { SettingsCard } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError } from '../components/ui/toaster.js';
import { type DesktopHostStatus, desktopHost } from '../desktop-shell.js';
import type { ModelOption } from '../fixtures/records.js';
import { LOCALE_NAMES, LOCALES } from '../i18n/locale.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { AddProviderFlow, type AddProviderView } from '../resources/add-provider-flow.js';
import { HostChangeDialog } from '../resources/host-change-dialog.js';
import { safeLocalStorage } from '../safe-storage.js';
import {
  canSelectSetupStep,
  coordinatorCanAnswer,
  hasAddedModelSource,
  modelSides,
  modelSourceCount,
  modelSourceKeys,
  modelsConfirmed,
  resolvedSetupStep,
  type SetupProgress,
  type SetupStepId,
} from './first-run-checklist-model.js';
import { failureCopy, ProviderCheckList } from './first-run-provider-check.js';

const LocalProviderImportCard = lazy(() =>
  import('./local-provider-import.js').then((m) => ({ default: m.LocalProviderImportCard })),
);

import { type MacPermissionsStep, useMacPermissionsStep } from './mac-permissions-step.js';
import {
  checkKey,
  hiddenFromPicker,
  type ModelChecks,
  rejectedProviders,
  useModelChecks,
} from './model-checks.js';

export const SETUP_HREF = '/app';

export const FIRST_RUN_OPEN_KEY = 'cairn.firstRunOpen';
const FIRST_RUN_SKIPPED_KEY = 'cairn.firstRunSkipped';

export function firstRunRemembered(): boolean {
  return safeLocalStorage()?.getItem(FIRST_RUN_OPEN_KEY) === '1';
}

export function rememberFirstRun(open: boolean): void {
  try {
    if (open) safeLocalStorage()?.setItem(FIRST_RUN_OPEN_KEY, '1');
    else safeLocalStorage()?.removeItem(FIRST_RUN_OPEN_KEY);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

export function firstRunSkipped(): boolean {
  return safeLocalStorage()?.getItem(FIRST_RUN_SKIPPED_KEY) === '1';
}

export function setFirstRunSkipped(skipped: boolean): void {
  try {
    if (skipped) safeLocalStorage()?.setItem(FIRST_RUN_SKIPPED_KEY, '1');
    else safeLocalStorage()?.removeItem(FIRST_RUN_SKIPPED_KEY);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

export function FirstRunFrame() {
  return (
    <main
      data-testid="first-run-frame"
      aria-busy="true"
      className="flex h-full min-h-0 w-full min-w-0 bg-background"
    >
      <DelayedFirstRunBody />
    </main>
  );
}

export function useFirstRunSetup(options?: { onlyWhenEmpty?: boolean }) {
  const { live, teamId, instanceQuery } = useLiveData();
  const projectsQ = useProjects(teamId, live, { includeArchived: true });
  const needDetails =
    live &&
    !(options?.onlyWhenEmpty === true && projectsQ.data !== undefined && projectsQ.data.length > 0);
  const providersQ = useProviders(teamId, needDetails);
  const routingQ = useModelRouting(teamId, needDetails);
  const machinesQ = useMachines(teamId, needDetails);
  const chiefQ = useChief(teamId, needDetails);
  const settingsQ = useRoutingSettings(teamId, needDetails);
  const sourcesQ = useModelSources(teamId, needDetails);
  const mac = useMacPermissionsStep(live);
  const connections = routingQ.data === undefined ? undefined : (routingQ.data.connections ?? []);
  const models = modelSides(
    coordinatorCanAnswer(chiefQ.data),
    modelSourceCount(providersQ.data?.providers, connections),
  );
  const settings = settingsQ.data;
  const failed =
    instanceQuery?.isError === true ||
    projectsQ.isError ||
    (projectsQ.data?.length === 0 &&
      (chiefQ.isError || providersQ.isError || routingQ.isError || settingsQ.isError));
  const progress: SetupProgress | undefined =
    failed || models === undefined || settings === undefined
      ? undefined
      : {
          models,
          confirmed: modelsConfirmed({ ...settings, rules: settings.rules ?? [] }),
          macPending: mac.pending === true,
        };
  return {
    mac,
    live,
    teamId,
    projects: live ? projectsQ.data?.length : undefined,
    progress,
    failed,
    connections: connections ?? [],
    providers: providersQ.data?.providers ?? [],
    machines: machinesQ.data ?? [],
    settings,
    options: toModelOptions(sourcesQ.data?.sources ?? []),
    claudeCodeFound: (sourcesQ.data?.sources ?? []).some(
      (source) => source.runtime === 'claude-code' && source.installed,
    ),
  };
}

type Setup = ReturnType<typeof useFirstRunSetup>;

function StepMark({ n, state, className }: { n: number; state: StepState; className?: string }) {
  const { t } = useI18n();
  if (state === 'done') {
    return (
      <span
        role="img"
        aria-label={t('已完成')}
        className={cn(
          'grid size-6 flex-none place-items-center rounded-full bg-content-secondary text-background',
          className,
        )}
      >
        <Check className="size-4" />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid size-6 flex-none place-items-center rounded-full bg-background font-mono text-ui',
        state === 'now'
          ? 'border border-primary text-foreground'
          : 'border border-dashed border-content-faint text-content-secondary',
        className,
      )}
    >
      {n}
    </span>
  );
}

type StepState = 'done' | 'now' | 'open';

function ModelsBody({
  setup,
  progress,
  removing,
  onRemoveProvider,
  onImported,
  onContinue,
}: {
  setup: Setup;
  progress: SetupProgress;
  removing: boolean;
  onRemoveProvider?: ((record: ProviderRecord) => void) | undefined;
  onImported: (recordIds: string[]) => void;
  onContinue?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const [addView, setAddView] = useState<AddProviderView>('closed');
  const [connectError, setConnectError] = useState<string | null>(null);
  const hasProvider = progress.models.coordinator;
  const subscriptionSaved = setup.connections.some(
    (connection) => connection.kind === 'subscription' && connection.available !== false,
  );
  return (
    <>
      {onContinue !== undefined && (
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <span className="text-ui text-content-secondary">
            {t('已接入模型来源，可继续添加或返回确认')}
          </span>
          <Button
            data-testid="first-run-continue-confirm"
            variant="secondary"
            size="sm"
            className="px-3 pointer-coarse:h-11"
            onClick={onContinue}
          >
            {t('继续确认设置')}
          </Button>
        </div>
      )}
      {hasProvider && setup.providers.length > 0 && (
        <SettingsCard className="mb-4">
          {setup.providers.map((record) => (
            <div key={record.id} className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="m-0 truncate text-ui font-medium text-foreground">{record.label}</p>
                <p className="m-0 truncate text-ui text-content-secondary">{record.providerId}</p>
              </div>
              {onRemoveProvider !== undefined && (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid={`first-run-remove-provider-${record.providerId}`}
                  disabled={removing}
                  onClick={() => onRemoveProvider(record)}
                >
                  {t('移除')}
                </Button>
              )}
            </div>
          ))}
        </SettingsCard>
      )}
      {!hasProvider && subscriptionSaved && !setup.claudeCodeFound && (
        <p className="m-0 mb-4 text-pretty break-keep text-ui text-content-secondary">
          {t(
            '订阅已保存，这台电脑安装 Claude\u00a0Code 后会自动使用。现在先添加一个服务商，Coordinator 即可开始工作。',
          )}
        </p>
      )}
      <AddProviderFlow
        inline
        testId="first-run-add-provider"
        teamId={setup.teamId}
        live={live}
        view={addView}
        onViewChange={setAddView}
        connectError={connectError}
        onConnectError={setConnectError}
        lead={
          <Suspense fallback={null}>
            <LocalProviderImportCard teamId={setup.teamId} live={live} onImported={onImported} />
          </Suspense>
        }
      />
    </>
  );
}

interface Pick {
  use: 'coordinator';
  provider: string;
  modelId: string;
  stored: boolean;
}

function pickOf(
  use: Pick['use'],
  rules: readonly RoutingRuleRecord[],
  fallback: { provider: string | null; modelId: string | null } | undefined,
): Pick | null {
  const rule = rules.find((r) => r.use === use);
  if (rule !== undefined) {
    return { use, provider: rule.provider, modelId: rule.modelId, stored: true };
  }
  if (fallback?.provider == null || fallback.modelId == null) return null;
  return { use, provider: fallback.provider, modelId: fallback.modelId, stored: false };
}

function coordinatorPickOf(setup: Setup): Pick | null {
  return pickOf('coordinator', setup.settings?.rules ?? [], setup.settings?.coordinatorDefault);
}

function modelName(pick: Pick, options: readonly ModelOption[]): string {
  const row =
    options.find((o) => o.provider === pick.provider && o.modelId === pick.modelId) ??
    options.find((o) => o.modelId === pick.modelId);
  return row?.modelName ?? pick.modelId;
}

function PickCheck({ check }: { check: ReturnType<ModelChecks['checks']['get']> }) {
  const { t } = useI18n();
  if (check === undefined || check.state === 'ok') return null;
  return (
    <span
      className="basis-full pl-32 text-pretty break-keep text-ui text-content-secondary max-sm:pl-0"
      title={check.state === 'failed' ? (check.reason ?? undefined) : undefined}
    >
      {check.state === 'checking' ? (
        <span className="inline-flex items-center gap-1.5">
          <RingSpinner className="size-4" />
          {t('正在发一句试试…')}
        </span>
      ) : (
        <>
          <span className="text-foreground">{t('不能用')}</span>
          {' · '}
          {failureCopy(check.failure, t)}
        </>
      )}
    </span>
  );
}

function recordFor(setup: Setup, pick: Pick): ProviderRecord | undefined {
  return setup.providers.find((record) => record.providerId === pick.provider);
}

function ConfirmBody({
  setup,
  checks,
  onBackToModels,
}: {
  setup: Setup;
  checks: ModelChecks;
  onBackToModels: () => void;
}) {
  const { t } = useI18n();
  const { patchRule } = useRoutingSettingsMutations(setup.teamId);
  const [checking, setChecking] = useState(false);
  const rejected = rejectedProviders(checks.checks);
  const options = setup.options.filter(
    (option) =>
      option.runtime !== 'pi' ||
      !hiddenFromPicker(checks.checks, rejected, option.provider, option.modelId),
  );
  const [changed, setChanged] = useState<ModelOption | null>(null);
  const suggested = coordinatorPickOf(setup);
  const pick: Pick | null =
    changed === null
      ? suggested
      : {
          use: 'coordinator',
          provider: changed.provider,
          modelId: changed.modelId,
          stored: false,
        };
  const pickModel = (option: ModelOption) => {
    const same =
      suggested != null &&
      suggested.provider === option.provider &&
      suggested.modelId === option.modelId;
    setChanged(same ? null : option);
  };
  const confirm = async () => {
    setChecking(true);
    try {
      if (pick != null) {
        const record = recordFor(setup, pick);
        if (record !== undefined) {
          const known = checks.checks.get(checkKey(pick.provider, pick.modelId));
          const check =
            known?.state === 'ok' ? known : await checks.checkModel(record, pick.modelId);
          if (check.state !== 'ok') return;
        }
      }
    } finally {
      setChecking(false);
    }
    try {
      if (pick != null && !pick.stored) {
        await patchRule.mutateAsync({
          use: pick.use,
          body: { provider: pick.provider, modelId: pick.modelId },
        });
      }
      setChanged(null);
    } catch (error) {
      toastError(t('保存失败，请重试。'), error);
    }
  };
  return (
    <>
      <h3 className="mx-0 mt-2 mb-1.5 text-ui font-normal text-content-secondary">{t('模型')}</h3>
      <ul className="m-0 list-none rounded-(--radius-card) bg-group px-4 py-0">
        <li
          data-testid="first-run-pick-coordinator"
          className="flex min-h-13 flex-wrap items-center gap-x-4 py-2"
        >
          <span className="w-28 flex-none font-title text-foreground">{t('Coordinator')}</span>
          {pick == null ? (
            <span className="text-ui text-destructive">{t('暂无可用的模型')}</span>
          ) : (
            <ModelLabel
              modelId={pick.modelId}
              modelName={modelName(pick, setup.options)}
              provider={pick.provider}
              className="text-foreground"
            />
          )}
          <span className="ml-auto">
            <ModelPicker
              use="coordinator"
              rule={pick ?? null}
              options={options}
              onPick={pickModel}
              trigger={{
                label: t('换一个'),
                className:
                  'h-6 gap-1 rounded-(--radius-tile) border-0 bg-transparent p-0 text-ui text-foreground underline decoration-content-secondary underline-offset-4 hover:decoration-current data-[size=default]:h-6 dark:bg-transparent dark:hover:bg-transparent pointer-coarse:-my-2.5 pointer-coarse:h-11 pointer-coarse:data-[size=default]:h-11',
              }}
            />
          </span>
          {pick != null && (
            <PickCheck check={checks.checks.get(checkKey(pick.provider, pick.modelId))} />
          )}
        </li>
      </ul>
      <p
        data-testid="first-run-task-model-note"
        className="m-0 mt-2 text-pretty text-ui text-content-secondary"
      >
        {t(
          '任务默认用 Coordinator 的模型。以后可以在设置里添加常用模型，让 Coordinator 按任务挑。',
        )}
      </p>
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Button
          variant="primary"
          data-testid="first-run-confirm"
          size="lg"
          className="px-4 pointer-coarse:h-11 max-lg:h-11 max-lg:w-full"
          disabled={pick == null || checking || patchRule.isPending}
          onClick={() => void confirm()}
        >
          {(checking || patchRule.isPending) && <RingSpinner data-icon="inline-start" />}
          {checking ? t('正在试模型…') : patchRule.isPending ? t('保存中…') : t('确认并开始对话')}
          {!checking && !patchRule.isPending && <ArrowRight aria-hidden data-icon="inline-end" />}
        </Button>
        <Button
          data-testid="first-run-back-models"
          variant="secondary"
          size="lg"
          className="px-4 pointer-coarse:h-11 max-lg:h-11 max-lg:w-full"
          disabled={checking || patchRule.isPending}
          onClick={onBackToModels}
        >
          {t('返回接入其他模型')}
        </Button>
      </div>
    </>
  );
}

function LanguageSwitch() {
  const { locale, setLocale, t } = useI18n();
  return (
    <SegmentedRadio
      label={t('语言')}
      value={locale}
      onChange={setLocale}
      className="pointer-coarse:h-8"
      optionHandle="pointer-coarse:h-7 pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-2 pointer-coarse:before:content-['']"
      options={LOCALES.map((code) => ({
        value: code,
        label: LOCALE_NAMES[code],
        testId: `first-run-locale-${code}`,
      }))}
    />
  );
}

function stateOf(step: SetupStepId, open: SetupStepId, steps: readonly SetupStepId[]): StepState {
  if (open === step) return 'now';
  return steps.indexOf(step) < steps.indexOf(open) ? 'done' : 'open';
}

function stepTitle(step: SetupStepId, t: TFunc): string {
  switch (step) {
    case 'models':
      return t('接入模型');
    case 'confirm':
      return t('确认设置');
    case 'mac':
      return t('授权这台 Mac');
  }
}

function MacBody({ mac }: { mac: MacPermissionsStep }) {
  const { t } = useI18n();
  const complete = macPermissionsComplete(mac.permissions);
  return (
    <div className="mt-5 flex flex-col gap-4 lg:mt-0">
      <p className="m-0 text-ui text-content-secondary">
        {t('屏幕录制让 Coordinator 看到屏幕，辅助功能让它读取并操作应用')}
      </p>
      <MacPermissionRows
        states={hostPermissionStates(mac.permissions)}
        action={(id, state) =>
          state === 'granted' ? null : (
            <MacPermissionOpenButton id={id} onClick={() => void mac.bridge?.guide()} />
          )
        }
      />
      <div className="flex min-h-10 flex-wrap items-center gap-3">
        {complete ? (
          <Button
            variant="primary"
            data-testid="first-run-mac-continue"
            size="lg"
            className="px-4 pointer-coarse:h-11 max-lg:h-11 max-lg:w-full"
            onClick={mac.finish}
          >
            {t('继续')}
            <ArrowRight aria-hidden data-icon="inline-end" />
          </Button>
        ) : (
          <Button
            data-testid="first-run-mac-skip"
            variant="ghost"
            className="-ml-2 pointer-coarse:h-11"
            onClick={mac.finish}
          >
            {t('稍后再说')}
          </Button>
        )}
        <span className="text-ui text-content-secondary">
          {t('授权后状态会自动更新，无需重启')}
        </span>
      </div>
    </div>
  );
}

function Rail({
  open,
  steps: stepIds,
  canOpenStep,
  onSelectStep,
}: {
  open: SetupStepId;
  steps: readonly SetupStepId[];
  canOpenStep: (step: SetupStepId) => boolean;
  onSelectStep: (step: SetupStepId) => void;
}) {
  const { t } = useI18n();
  const steps = stepIds.map((id, index) => ({ n: index + 1, id, title: stepTitle(id, t) }));
  return (
    <ol className="m-0 mt-10 list-none p-0 max-lg:hidden">
      {steps.map(({ n, id, title }) => {
        const state = stateOf(id, open, stepIds);
        const clickable = canOpenStep(id);
        const content = (
          <>
            <StepMark n={n} state={state} />
            <span
              className={cn(
                'text-body font-title',
                state === 'open' ? 'text-content-secondary' : 'text-foreground',
              )}
            >
              {title}
            </span>
          </>
        );
        return (
          <li
            key={id}
            data-testid={`first-run-step-${n}`}
            data-state={state}
            aria-current={state === 'now' ? 'step' : undefined}
            className={clickable ? 'flex items-center py-1' : 'flex items-center gap-4 py-2'}
          >
            {clickable ? (
              <Button
                variant="ghost"
                className="-mx-2 h-auto min-h-8 justify-start gap-4 rounded-(--radius-control) px-2 py-1 text-left font-normal"
                onClick={() => onSelectStep(id)}
              >
                {content}
              </Button>
            ) : (
              content
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Segments({
  open,
  steps,
  canOpenStep,
  onSelectStep,
}: {
  open: SetupStepId;
  steps: readonly SetupStepId[];
  canOpenStep: (step: SetupStepId) => boolean;
  onSelectStep: (step: SetupStepId) => void;
}) {
  const { t } = useI18n();
  return (
    <ol
      className="m-0 mt-6 grid list-none gap-2 p-0 lg:hidden"
      style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
    >
      {steps.map((id) => {
        const state = stateOf(id, open, steps);
        const label = stepTitle(id, t);
        const clickable = canOpenStep(id);
        const bar = cn(
          'block h-1 w-full rounded-full',
          state === 'done'
            ? 'bg-content-secondary'
            : state === 'now'
              ? 'bg-primary'
              : 'bg-content-faint',
        );
        return (
          <li
            key={id}
            aria-current={state === 'now' ? 'step' : undefined}
            className="flex items-center"
          >
            {clickable ? (
              <Button
                variant="ghost"
                aria-label={label}
                className="-my-2.5 h-6 w-full rounded-(--radius-tile) p-0 hover:bg-transparent pointer-coarse:-my-5 pointer-coarse:h-11"
                onClick={() => onSelectStep(id)}
              >
                <span className={bar} />
              </Button>
            ) : (
              <span className={bar}>
                <span className="sr-only">{label}</span>
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function FirstRunSetup({
  setup,
  onSkip,
}: {
  setup: Setup;
  onSkip?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const checks = useModelChecks(setup.teamId);
  const { deleteProvider } = useApiMutations(setup.teamId);
  const hostBridge = desktopHost();
  const [hostStatus, setHostStatus] = useState<DesktopHostStatus | null>(null);
  const [connectHostOpen, setConnectHostOpen] = useState(false);
  const [imported, setImported] = useState<readonly string[]>([]);
  const [returnBaseline, setReturnBaseline] = useState<readonly string[] | null>(null);
  useEffect(() => {
    if (hostBridge === null) return;
    let active = true;
    void hostBridge.status().then((next) => {
      if (active && next !== null) setHostStatus(next);
    });
    return () => {
      active = false;
    };
  }, [hostBridge]);
  const canConnectRemoteHost =
    hostBridge !== null && hostStatus !== null && hostStatus.activeId === 'local';
  const sourceKeys = modelSourceKeys(setup.providers, setup.connections);
  const addedAfterReturn =
    returnBaseline !== null && hasAddedModelSource(returnBaseline, sourceKeys);
  useEffect(() => {
    if (addedAfterReturn) setReturnBaseline(null);
  }, [addedAfterReturn]);
  const reviewed = setup.providers.filter((record) => imported.includes(record.id));
  const { checkProvider } = checks;
  useEffect(() => {
    for (const record of reviewed) void checkProvider(record);
  }, [reviewed, checkProvider]);
  const remove = async (records: readonly ProviderRecord[]): Promise<boolean> => {
    for (const record of records) {
      try {
        await deleteProvider.mutateAsync(record.id);
      } catch (error) {
        toastError(t('移除失败，请重试。'), error);
        return false;
      }
    }
    return true;
  };
  const progress = setup.progress;
  const macOnly = (setup.projects ?? 0) > 0;
  if (progress === undefined && !macOnly) return null;
  const reviewing = reviewed.length > 0;
  const returnToModels = returnBaseline !== null && !addedAfterReturn;
  const open: SetupStepId | null =
    progress === undefined || macOnly
      ? setup.mac.pending === true
        ? 'mac'
        : null
      : resolvedSetupStep(progress, { reviewing, returnToModels });
  if (open === null) return null;
  const steps: readonly SetupStepId[] = macOnly
    ? ['mac']
    : progress?.macPending === true
      ? ['models', 'confirm', 'mac']
      : ['models', 'confirm'];
  const canOpenStep = (step: SetupStepId) =>
    progress !== undefined && canSelectSetupStep(step, open, progress, reviewing);
  const selectStep = (step: SetupStepId) => {
    if (step === 'models') setReturnBaseline(sourceKeys);
    else setReturnBaseline(null);
  };
  return (
    <main
      data-testid="first-run-setup"
      className="relative flex h-full min-h-0 w-full min-w-0 flex-col overflow-y-auto bg-background text-foreground lg:flex-row lg:overflow-hidden lg:bg-canvas"
    >
      <div aria-hidden="true" className="first-run-drag absolute inset-x-0 top-0 h-10" />
      <div className="absolute top-12 right-8 z-1 max-lg:hidden">
        <LanguageSwitch />
      </div>
      <aside className="relative flex flex-none flex-col px-5 pt-[calc(env(safe-area-inset-top)+3rem)] lg:max-w-150 lg:basis-2/5 lg:overflow-hidden lg:px-18 lg:pt-12 lg:pb-10">
        <div className="relative flex h-8 items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <BrandGlyph className="size-5" />
            <span className="voice-title text-title leading-none">Cairn</span>
          </div>
          <div className="lg:hidden">
            <LanguageSwitch />
          </div>
        </div>
        <div className="relative flex flex-col lg:flex-1 lg:justify-center">
          <h1
            className="m-0 mt-8 voice-greeting text-greeting text-balance lg:mt-0 first-run-enter"
            style={{ '--enter-delay': '0ms' } as CSSProperties}
          >
            {t('欢迎使用 Cairn')}
          </h1>
          <div className="first-run-enter" style={{ '--enter-delay': '100ms' } as CSSProperties}>
            <Rail open={open} steps={steps} canOpenStep={canOpenStep} onSelectStep={selectStep} />
          </div>
          <div className="first-run-enter" style={{ '--enter-delay': '200ms' } as CSSProperties}>
            <Segments
              open={open}
              steps={steps}
              canOpenStep={canOpenStep}
              onSelectStep={selectStep}
            />
          </div>
          <div
            className="mt-6 self-end first-run-enter max-lg:hidden [@media(max-height:700px)]:hidden"
            style={{ '--enter-delay': '200ms' } as CSSProperties}
          >
            <InkSpiral drawn={(steps.indexOf(open) + 1) / (steps.length + 1)} size={150} />
          </div>
        </div>
        {!macOnly && (canConnectRemoteHost || onSkip !== undefined) && (
          <div className="mt-5 flex flex-wrap items-center gap-2 lg:mt-auto lg:pt-6">
            {canConnectRemoteHost && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="pointer-coarse:h-11"
                data-testid="first-run-connect-host"
                onClick={() => setConnectHostOpen(true)}
              >
                {t('连接已有 Cairn 主机')}
              </Button>
            )}
            {onSkip !== undefined && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-content-secondary pointer-coarse:h-11 hover:text-foreground"
                data-testid="first-run-skip"
                onClick={onSkip}
              >
                {t('暂时跳过')}
              </Button>
            )}
          </div>
        )}
      </aside>
      <div
        data-testid="first-run-sheet"
        className="flex flex-1 flex-col px-5 pt-8 pb-[calc(env(safe-area-inset-bottom)+2rem)] lg:my-(--sheet-inset) lg:mr-(--sheet-inset) lg:items-center lg:overflow-y-auto lg:rounded-(--radius-sheet) lg:bg-background lg:px-16 lg:pt-28 lg:pb-15 lg:shadow-(--sheet-edge)"
      >
        <section
          key={open}
          aria-label={stepTitle(open, t)}
          className="w-full first-run-enter lg:my-auto lg:max-w-130"
          style={{ '--enter-delay': '200ms' } as CSSProperties}
        >
          <h2 className="m-0 voice-response text-title lg:sr-only">{stepTitle(open, t)}</h2>
          {open === 'mac' ? (
            <MacBody mac={setup.mac} />
          ) : progress === undefined ? null : reviewing ? (
            <div className="mt-5 lg:mt-0">
              <ProviderCheckList
                records={reviewed}
                checks={checks}
                removing={deleteProvider.isPending}
                onRemove={(record) => void remove([record])}
                onUndo={() =>
                  void remove(reviewed).then((done) => {
                    if (done) setImported([]);
                  })
                }
                onNext={() => {
                  setImported([]);
                  setReturnBaseline(null);
                }}
              />
            </div>
          ) : open === 'models' ? (
            <div className="mt-5 lg:mt-0">
              <ModelsBody
                setup={setup}
                progress={progress}
                removing={deleteProvider.isPending}
                onRemoveProvider={(record) => void remove([record])}
                onImported={(recordIds) => {
                  setReturnBaseline(null);
                  setImported(recordIds);
                }}
                onContinue={canOpenStep('confirm') ? () => selectStep('confirm') : undefined}
              />
            </div>
          ) : (
            <ConfirmBody
              setup={setup}
              checks={checks}
              onBackToModels={() => selectStep('models')}
            />
          )}
        </section>
      </div>
      {hostBridge !== null && hostStatus !== null && (
        <HostChangeDialog
          open={connectHostOpen}
          status={hostStatus}
          bridge={hostBridge}
          onClose={() => setConnectHostOpen(false)}
          onStatus={setHostStatus}
        />
      )}
    </main>
  );
}
