import {
  DEFAULT_GIT_BRANCH,
  githubRepoInputToRef,
  type ProjectModelChoice,
  type ProjectRecord,
  type TeamRoutingSettings,
} from '@cairn/shared';
import { useFixtureArchiveEdits } from '@fixtures/project-archive-edits.js';
import { resolveScenario } from '@fixtures/scenario.js';
import { cn } from 'cn';
import {
  Archive,
  ArchiveRestore,
  BookText,
  ChevronDown,
  FolderSearch,
  Settings2,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { type To, useNavigate, useParams, useSearchParams } from 'react-router';
import { useModelCatalog } from '../api/conversation-model.js';
import { useApiMutations, useMachines, useModelSources, useProjects } from '../api/hooks.js';
import { toModelOptions } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettings } from '../api/routing-settings.js';
import { toastArchived } from '../board/archive-toast.js';
import { ProjectAvatar } from '../board/project-avatar.js';
import { ProjectIconPicker } from '../board/project-icon-picker.js';
import { ProjectInstructionsField } from '../board/project-instructions-field.js';
import { ProjectsFailed, ProjectsLoading } from '../board/project-not-found.js';
import { useMediaQuery } from '../board/use-narrow.js';
import { EmptyState } from '../components/empty-state.js';
import { FilterPicker, type PickOption } from '../components/filter-picker.js';
import { FORM_CONTROL_CLS } from '../components/form-layout.js';
import { ICON_BTN } from '../components/icon-tooltip.js';
import { InfoTip } from '../components/info-tip.js';
import { MachineIcon } from '../components/machine-label.js';
import { modelNameFor } from '../components/model-name.js';
import { NoticeBanner } from '../components/notice-banner.js';
import {
  SETTINGS_FIELD_ROW_CLS,
  SETTINGS_SECTION_TITLE_CLS,
  SETTINGS_SELECT_TRIGGER_CLS,
  SettingsCard,
  SettingsFieldSlot,
  SettingsRow,
} from '../components/settings-list.js';
import { AlertDialogActions, AlertDialogShell } from '../components/ui/alert-dialog-shell.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON } from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { MemoryPanel } from '../coordinator/memory-panel.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import { isImeComposing } from '../lib/ime.js';
import { RouteDialog } from '../overlay/route-dialog.js';
import { RuleRow } from '../resources/routing-settings-page.js';
import { SettingsNav, type SettingsNavGroup, SettingsTabStrip } from '../settings/settings-nav.js';
import type { ModelOption, ProjectContent } from '../types/records.js';
import { ProjectBaseBranchSelect } from './project-base-branch-select.js';
import { localProjectMachineId } from './project-machine.js';

const SECTIONS = [
  { id: 'general', label: '通用', Icon: Settings2 },
  { id: 'memory', label: '记忆', Icon: BookText },
] as const;

type SectionId = (typeof SECTIONS)[number]['id'];

const NAV_TABS_QUERY = '(max-width: 767px)';

const ROW_INPUT_CLS = `${FORM_CONTROL_CLS} w-72 min-w-0 max-sm:flex-1`;

const NARROW_ROWS_CLS =
  'max-sm:[&_.settings-row]:flex-wrap max-sm:[&_.settings-row]:py-3 max-sm:[&_.settings-row>span]:w-full max-sm:[&_.settings-row>span]:max-w-full';

const EMPTY_ROUTING: TeamRoutingSettings = { rules: [], policies: [] };

// The runner a local project's folder is on (s121, s160 #3), under the folder's path. Projects with no runner set yet
// or whose runner changed can pick one here.
function LocalProjectMachineRow({
  machineId,
  teamId,
  disabled = false,
  onPick,
}: {
  machineId: string | null;
  teamId: string | undefined;
  disabled?: boolean;
  onPick: (nextId: string) => void;
}) {
  const { t } = useI18n();
  const machinesQ = useMachines(teamId, true);
  if (machinesQ.data === undefined) return null;
  const hasCurrent = machineId !== null && machinesQ.data.some((row) => row.id === machineId);
  const options: PickOption[] = [
    ...(machineId !== null && !hasCurrent
      ? [
          {
            value: machineId,
            label: t('已不存在'),
            uncounted: true,
            disabled: true,
          },
        ]
      : []),
    ...machinesQ.data.map((row) => ({
      value: row.id,
      label: row.displayName,
      icon: <MachineIcon machine={row} className="size-4.5 flex-none" />,
    })),
  ];
  return (
    <SettingsRow
      label={t('所在执行机')}
      testId="project-local-machine"
      className={SETTINGS_FIELD_ROW_CLS}
    >
      <SettingsFieldSlot error={null}>
        <FilterPicker
          options={options}
          value={machineId}
          disabled={disabled || machinesQ.data.length === 0}
          onPick={(nextId) => {
            if (nextId !== '' && nextId !== machineId) onPick(nextId);
          }}
          label={t('所在执行机')}
          placeholder={t('选择执行机')}
          noun={t('执行机')}
          countLabel={(count) => t('{count} 台执行机', { count })}
          triggerTestId="project-local-machine-select"
          triggerClassName={SETTINGS_SELECT_TRIGGER_CLS}
          triggerContent={
            machineId === null ? (
              <span className="truncate text-content-secondary">{t('选择执行机')}</span>
            ) : undefined
          }
        />
      </SettingsFieldSlot>
    </SettingsRow>
  );
}

// A titled group, as Settings draws them: the group-title voice over its card; `info` is its InfoTip (T4).
function Section({
  title,
  info,
  children,
}: {
  title?: string;
  info?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      {title !== undefined && (
        <h3 className={cn(SETTINGS_SECTION_TITLE_CLS, 'flex items-center gap-1 px-1')}>
          {title}
          {info !== undefined && <InfoTip info={info} />}
        </h3>
      )}
      {children}
    </section>
  );
}

function coordinatorModelLabel(
  settings: TeamRoutingSettings,
  options: readonly ModelOption[],
): string | null {
  const rule = settings.rules.find((r) => r.use === 'coordinator');
  const model = rule ?? settings.coordinatorDefault ?? null;
  if (model?.modelId == null) return null;
  return modelNameFor({ modelId: model.modelId, provider: model.provider ?? null }, options);
}

function ProjectModels({
  project,
  live,
  teamId,
  disabled = false,
}: {
  project: Pick<ProjectRecord, 'id' | 'modelOverrides'> | undefined;
  live: boolean;
  teamId: string | undefined;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const routingQ = useRoutingSettings(teamId, live);
  const sourcesQ = useModelSources(teamId, live);
  const mutations = useApiMutations(teamId);
  const settings = live
    ? (routingQ.data ?? EMPTY_ROUTING)
    : (fixture.resources?.routingSettings ?? EMPTY_ROUTING);
  const options = toModelOptions(
    live ? (sourcesQ.data?.sources ?? []) : (fixture.resources?.providerSources ?? []),
  );
  const { favorites } = useModelCatalog();
  const save = (choice: ProjectModelChoice | null) => {
    if (project === undefined) return;
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.patchProject.mutate(
      { id: project.id, body: { modelOverrides: { coordinator: choice } } },
      { onError: (error) => toastError(t('保存失败，请重试。'), error) },
    );
  };
  return (
    <SettingsCard className={NARROW_ROWS_CLS}>
      <RuleRow
        use="coordinator"
        label="Coordinator"
        status={null}
        testId="project-model-coordinator"
        rule={project?.modelOverrides?.coordinator ?? null}
        options={options}
        pinned={favorites}
        disabled={disabled}
        followDefault={{
          label: t('跟随团队默认'),
          detail: coordinatorModelLabel(settings, options),
          onPick: () => save(null),
        }}
        onSave={save}
      />
    </SettingsCard>
  );
}

export function ProjectSettingsPage() {
  const { id } = useParams();
  return <ProjectSettingsPageContent key={id ?? ''} id={id} />;
}

function ProjectSettingsPageContent({ id }: { id: string | undefined }) {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { live, teamId } = useLiveData();
  const archiveEdits = useFixtureArchiveEdits();
  const fixture = resolveScenario(searchParams);
  const asked = searchParams.get('tab');
  const section: SectionId = asked === 'memory' ? 'memory' : 'general';
  const navTabs = useMediaQuery(NAV_TABS_QUERY);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [convRepo, setConvRepo] = useState('');
  const [convError, setConvError] = useState<string | null>(null);
  const [convConfirmRepo, setConvConfirmRepo] = useState<string | null>(null);
  const [repoDraft, setRepoDraft] = useState<string | null>(null);
  const [repoError, setRepoError] = useState<string | null>(null);
  const projectsQ = useProjects(teamId, live, { includeArchived: true });
  const mutations = useApiMutations(teamId);
  const wireProject = live ? (projectsQ.data ?? []).find((p) => p.id === id) : undefined;
  // The repo commits on blur or Enter like the name; a malformed value keeps the draft and says why.
  const saveRepo = () => {
    const current = (wireProject?.githubRepo ?? '').trim();
    const next = (repoDraft ?? '').trim();
    if (wireProject?.archivedAt != null || id === undefined || repoDraft === null) return;
    if (next === '' || next === current) {
      setRepoDraft(null);
      setRepoError(null);
      return;
    }
    if (mutations.patchProject.isPending) return;
    const repo = githubRepoInputToRef(next);
    if (repo === null) {
      setRepoError(t('GitHub 仓库格式应为 owner/repo。'));
      return;
    }
    mutations.patchProject.mutate(
      { id, body: { githubRepo: repo } },
      {
        onSuccess: () => {
          setRepoDraft(null);
          setRepoError(null);
          toastSuccess(t('已保存'));
        },
        onError: (error) => toastError(t('仓库保存失败，请重试。'), error),
      },
    );
  };
  const project: ProjectContent | undefined = live
    ? wireProject
      ? {
          name: wireProject.name,
          repoName: wireProject.repoName ?? wireProject.githubRepo ?? wireProject.localPath ?? '',
          hosted: wireProject.repoKind === 'hosted',
          defaultBranch: wireProject.baseBranch ?? '',
          description: wireProject.description ?? null,
          ...(wireProject.icon != null ? { icon: wireProject.icon } : {}),
          ...(wireProject.color != null ? { color: wireProject.color } : {}),
        }
      : undefined
    : id !== undefined && (fixture.projectNames === undefined || id in fixture.projectNames)
      ? fixture.project
      : undefined;
  const missing = live
    ? projectsQ.data !== undefined && wireProject === undefined
    : project === undefined;
  const fieldProject = live
    ? wireProject
    : id === undefined
      ? undefined
      : { id, description: project?.description ?? undefined };
  const memoryProject = live ? wireProject : { id: id ?? '', name: project?.name ?? '' };
  const repoKind = live ? wireProject?.repoKind : project?.hosted ? 'hosted' : project?.repoKind;
  const archived = live
    ? wireProject?.archivedAt != null
    : id !== undefined && archiveEdits.get(id) != null;
  const patch = (
    body: Parameters<typeof mutations.patchProject.mutate>[0]['body'],
    options?: { onSuccess?: () => void },
  ) => {
    if (id === undefined || archived) return;
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.patchProject.mutate(
      { id, body },
      {
        onSuccess: () => {
          toastSuccess(t('已保存'));
          options?.onSuccess?.();
        },
        onError: (error) => toastError(t('保存失败，请重试。'), error),
      },
    );
  };
  const saveName = () => {
    if (archived || nameDraft === null) return;
    const next = nameDraft.trim();
    if (next === '' || next === project?.name) {
      setNameDraft(null);
      return;
    }
    patch({ name: next }, { onSuccess: () => setNameDraft(null) });
  };
  const setArchived = (next: boolean) => {
    if (id === undefined) return;
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.setProjectArchived.mutate(
      { id, archived: next },
      {
        onSuccess: () => {
          if (next)
            toastArchived(t, project?.name ?? '', (handlers) =>
              mutations.setProjectArchived.mutate({ id, archived: false }, handlers),
            );
          else toastSuccess(t('已取消归档'));
        },
        onError: (error) =>
          toastError(next ? t('无法归档项目。') : t('取消归档失败，请重试。'), error),
      },
    );
  };
  if (missing) {
    return (
      <RouteDialog title={t('项目设置')} size="form">
        <EmptyState
          testId="project-settings-missing"
          icon={FolderSearch}
          title={t('找不到这个项目')}
          description={t('它可能已被删除、改名，或你不在它所属的团队。')}
          action={{ label: t('打开 Coordinator'), onClick: () => navigate('/app') }}
          className="py-6"
        />
      </RouteDialog>
    );
  }
  const groups: SettingsNavGroup[] = [
    { heading: null, items: SECTIONS.map((s) => ({ id: s.id, label: t(s.label), Icon: s.Icon })) },
  ];
  const hrefFor = (next: string): To => {
    const params = new URLSearchParams(searchParams);
    if (next === 'general') params.delete('tab');
    else params.set('tab', next);
    const search = params.toString();
    return { search: search === '' ? '' : `?${search}` };
  };
  const loading = live && wireProject === undefined;
  const general = (
    <div className={cn('flex flex-col gap-6', NARROW_ROWS_CLS)}>
      {archived && (
        <NoticeBanner
          tone="info"
          icon={Archive}
          title={t('这个项目已归档')}
          body={t('取消归档后才能修改或运行任务。')}
        />
      )}
      <SettingsCard>
        <SettingsRow label={t('名称和图标')}>
          <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
            <ProjectIconPicker
              icon={project?.icon}
              color={project?.color}
              disabled={id === undefined || archived}
              onChange={patch}
              triggerClassName={ICON_BTN}
              trigger={<ProjectAvatar name={project?.name} icon={project?.icon} />}
            />
            <Input
              aria-label={t('项目名称')}
              data-testid="project-name-input"
              className={ROW_INPUT_CLS}
              disabled={archived}
              value={nameDraft ?? project?.name ?? ''}
              onChange={(event) => setNameDraft(event.target.value)}
              onBlur={saveName}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  saveName();
                }
                if (event.key === 'Escape' && nameDraft !== null) {
                  event.stopPropagation();
                  setNameDraft(null);
                }
              }}
            />
          </div>
        </SettingsRow>
      </SettingsCard>
      <Section title={t('想做什么')}>
        {fieldProject !== undefined && (
          <ProjectInstructionsField
            key={fieldProject.id}
            field="description"
            project={fieldProject}
            teamId={teamId}
            testId="project-goal-input"
            disabled={archived}
            textareaClassName="min-h-14 w-full"
          />
        )}
      </Section>
      <Section title={t('模型')}>
        <ProjectModels project={wireProject} live={live} teamId={teamId} disabled={archived} />
      </Section>
      {repoKind === undefined && project !== undefined && (
        <SettingsCard>
          <SettingsRow label={t('仓库')} valueClassName="text-content-secondary">
            {t('没有仓库，可让 Coordinator 连接')}
          </SettingsRow>
        </SettingsCard>
      )}
      {repoKind !== undefined && (
        <Section title={t('仓库')}>
          <SettingsCard>
            {live && wireProject?.repoKind === 'github' ? (
              <SettingsRow label={t('仓库')} className={SETTINGS_FIELD_ROW_CLS}>
                <SettingsFieldSlot error={repoError}>
                  <Input
                    aria-label={t('GitHub 仓库（owner/repo）')}
                    className={`${ROW_INPUT_CLS} font-mono`}
                    placeholder="owner/repo"
                    disabled={archived}
                    value={repoDraft ?? wireProject.githubRepo ?? ''}
                    onChange={(event) => {
                      setRepoDraft(event.target.value);
                      setRepoError(null);
                    }}
                    onBlur={saveRepo}
                    onKeyDown={(event) => {
                      if (isImeComposing(event)) return;
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        saveRepo();
                      }
                      if (event.key === 'Escape' && repoDraft !== null) {
                        event.stopPropagation();
                        setRepoDraft(null);
                        setRepoError(null);
                      }
                    }}
                  />
                </SettingsFieldSlot>
              </SettingsRow>
            ) : (
              <SettingsRow label={t('仓库')} valueClassName="font-mono">
                {project?.repoName ?? ''}
              </SettingsRow>
            )}
            {live && wireProject?.repoKind === 'local' && (
              <LocalProjectMachineRow
                machineId={localProjectMachineId(wireProject)}
                teamId={teamId}
                disabled={mutations.patchProject.isPending || archived}
                onPick={(nextId) => patch({ localMachineId: nextId })}
              />
            )}
            <SettingsRow
              label={t('目标分支')}
              {...(live && wireProject?.repoKind !== undefined
                ? { className: SETTINGS_FIELD_ROW_CLS }
                : {})}
            >
              {live && wireProject?.repoKind !== undefined ? (
                <ProjectBaseBranchSelect project={wireProject} disabled={archived} />
              ) : (
                <span
                  className={`prj-set-branch inline-flex w-32 items-center justify-between font-mono ${SETTINGS_SELECT_TRIGGER_CLS}`}
                >
                  {project?.defaultBranch ?? DEFAULT_GIT_BRANCH}
                  <ChevronDown className="size-4 text-content-secondary" />
                </span>
              )}
            </SettingsRow>
            {live && wireProject?.repoKind === 'local' && (
              <SettingsRow
                label={t('转换为 GitHub 形态')}
                className={SETTINGS_FIELD_ROW_CLS}
                info={t(
                  '转换后以 GitHub 仓为唯一真值源，任务改从 GitHub 克隆执行，不再使用本机文件夹；有构建正在运行时不能转换。',
                )}
              >
                <SettingsFieldSlot error={convError}>
                  <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
                    <Input
                      aria-label={t('GitHub 仓库（owner/repo）')}
                      className={`${ROW_INPUT_CLS} font-mono`}
                      placeholder="owner/repo"
                      disabled={archived}
                      value={convRepo}
                      onChange={(event) => {
                        setConvRepo(event.target.value);
                        setConvError(null);
                      }}
                    />
                    <Button
                      className={DIALOG_BUTTON}
                      disabled={
                        archived || mutations.patchProject.isPending || convRepo.trim() === ''
                      }
                      onClick={() => {
                        if (id === undefined) return;
                        const repo = githubRepoInputToRef(convRepo.trim());
                        if (repo === null) {
                          setConvError(t('GitHub 仓库格式应为 owner/repo。'));
                          return;
                        }
                        setConvConfirmRepo(repo);
                      }}
                    >
                      {mutations.patchProject.isPending && <RingSpinner data-icon="inline-start" />}
                      {t('转换')}
                    </Button>
                    <AlertDialogShell
                      open={convConfirmRepo !== null}
                      busy={mutations.patchProject.isPending}
                      title={t('确定转换为 GitHub 仓库？')}
                      ariaLabel={t('转换为 GitHub 仓库')}
                      onClose={() => {
                        if (!mutations.patchProject.isPending) setConvConfirmRepo(null);
                      }}
                      footer={
                        <AlertDialogActions
                          cancelLabel={t('取消')}
                          confirmLabel={t('确认转换')}
                          busy={mutations.patchProject.isPending}
                          onCancel={() => {
                            if (!mutations.patchProject.isPending) setConvConfirmRepo(null);
                          }}
                          onConfirm={() => {
                            if (id === undefined || convConfirmRepo === null) return;
                            const repo = convConfirmRepo;
                            setConvConfirmRepo(null);
                            mutations.patchProject.mutate(
                              {
                                id,
                                body: {
                                  repoKind: 'github',
                                  githubRepo: repo,
                                },
                              },
                              {
                                onSuccess: () => {
                                  setConvRepo('');
                                  setConvError(null);
                                  toastSuccess(t('已转换为 GitHub 仓库'));
                                },
                                onError: (error) => toastError(t('转换失败，请重试。'), error),
                              },
                            );
                          }}
                        />
                      }
                    >
                      <p className="m-0 text-ui text-content-secondary">
                        {t('转换后将改为从 GitHub 仓库（{repo}）克隆执行，不再使用本机文件夹。', {
                          repo: convConfirmRepo ?? '',
                        })}
                      </p>
                    </AlertDialogShell>
                  </div>
                </SettingsFieldSlot>
              </SettingsRow>
            )}
          </SettingsCard>
        </Section>
      )}
      {live && (wireProject?.repoKind === 'github' || wireProject?.repoKind === 'local') && (
        <Section
          title={t('合并方式')}
          info={t('点击任务的「合并」时，这段文字原样发给该任务；留空时按默认方式合并。')}
        >
          <ProjectInstructionsField
            key={`ship-${wireProject.id}`}
            field="shipInstruction"
            project={wireProject}
            teamId={teamId}
            testId="project-ship-instruction"
            disabled={archived}
          />
        </Section>
      )}
      <SettingsCard>
        <SettingsRow label={archived ? t('取消归档') : t('归档项目')}>
          <Button
            variant="secondary"
            data-testid="project-archive"
            disabled={mutations.setProjectArchived.isPending}
            onClick={() => setArchived(!archived)}
          >
            {archived ? (
              <ArchiveRestore data-icon="inline-start" />
            ) : (
              <Archive data-icon="inline-start" />
            )}
            {archived ? t('取消归档') : t('归档')}
          </Button>
        </SettingsRow>
      </SettingsCard>
    </div>
  );
  const body = loading ? (
    projectsQ.isError ? (
      <ProjectsFailed retrying={projectsQ.isFetching} onRetry={() => void projectsQ.refetch()} />
    ) : (
      <div className="flex min-h-28">
        <ProjectsLoading />
      </div>
    )
  ) : section === 'memory' ? (
    <MemoryPanel live={live} teamId={teamId} project={memoryProject ?? null} />
  ) : (
    <div className="pb-4">{general}</div>
  );
  const sectionLabel = t(SECTIONS.find((s) => s.id === section)?.label ?? '通用');
  return (
    <RouteDialog
      title={t('项目设置')}
      size="window"
      crumb={sectionLabel}
      nav={
        navTabs ? undefined : (
          <SettingsNav groups={groups} current={section} hrefFor={hrefFor} search={null} />
        )
      }
    >
      {navTabs && (
        <div className="flex-none pt-2">
          <SettingsTabStrip groups={groups} current={section} hrefFor={hrefFor} />
        </div>
      )}
      <div
        data-testid="project-settings-body"
        className={cn(
          'min-h-0 min-w-0 flex-auto px-4 pt-3',
          section === 'memory' && !loading && 'flex flex-col',
        )}
      >
        {body}
      </div>
    </RouteDialog>
  );
}
